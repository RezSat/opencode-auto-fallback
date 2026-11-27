import { classifyFailure } from "./errors"
import { discoverCandidates, type DiscoveryContext } from "./discovery"
import { scoreCandidate } from "./scoring"
import type { Candidate, ClassifiedFailure, Cooldown, ModelRef, PersistedState } from "./types"
import type { SessionHooks } from "./session-hooks"
import { modelKey } from "./types"

type RetryEvent = {
  readonly sessionID: string
  readonly agent?: string
  readonly model: ModelRef
  readonly error: { type?: string; message?: string; status?: number; retryAfterMs?: number; response?: { body?: string } }
  readonly attempt: number
  decision: { retry: boolean; delay?: number }
}

type ContextEvent = {
  readonly sessionID: string
  readonly model: ModelRef
  readonly agent?: string
}

export type EngineContext = DiscoveryContext & {
  session: {
    get(input: { sessionID: string }): Promise<{ model?: ModelRef; agent?: string } | undefined>
    switchModel(input: { sessionID: string; model: ModelRef }): Promise<unknown>
    synthetic(input: { sessionID: string; text: string; resume?: boolean }): Promise<unknown>
    hook: SessionHooks["hook"]
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
  event: {
    subscribe(options: { types: string[]; signal: AbortSignal }): AsyncIterable<{ type: string; data?: Record<string, unknown> }>
  }
  command: {
    transform: (callback: (editor: { add: (definition: CommandDefinition) => void }) => void) => Promise<Registration>
  }
  experimental?: {
    generate?: {
      text?: (
        input: { model: ModelRef; prompt: string },
        options?: { signal?: AbortSignal },
      ) => Promise<{ text?: string }>
    }
  }
}

type CommandDefinition = {
  name: string
  description?: string
  execute: (input: { sessionID: string; prompt: { text?: string } }) => Promise<void>
}

type Registration = { dispose: () => Promise<void> }

type AttemptRecord = {
  switches: number
  lastAttempt: number
  lastSwitchAttempt: number
  used: Set<string>
}

const STORAGE_KEY = "state"

export class FallbackEngine {
  private readonly ctx: EngineContext
  private readonly abort = new AbortController()
  private state: PersistedState
  private writeChain: Promise<void> = Promise.resolve()
  private attempts = new Map<string, AttemptRecord>()
  private primarySessions = new Set<string>()
  private activeModel = new Map<string, ModelRef>()
  private pendingSwitch = new Map<string, string>()
  private notices = new Set<string>()
  private timers: ReturnType<typeof setInterval>[] = []

  constructor(ctx: EngineContext, state: PersistedState) {
    this.ctx = ctx
    this.state = state
  }

  get settings() {
    return this.state.settings
  }

  get candidates(): readonly Candidate[] {
    return this.state.discovery?.items ?? []
  }

  async start(): Promise<void> {
    await this.refresh()
    await this.ctx.command.transform((editor) => {
      editor.add({
        name: "fallback",
        description: "Control automatic free-model fallback",
        execute: async (input) => this.command(input.sessionID, input.prompt.text ?? ""),
      })
    })

    await this.ctx.session.hook("context", (raw) => {
      const event = raw as ContextEvent
      this.primarySessions.add(event.sessionID)
      this.activeModel.set(event.sessionID, { providerID: event.model.providerID, id: event.model.id })
      this.consumePendingSwitch(event.sessionID, event.model)
    })

    await this.ctx.session.hook("retry", (raw) => this.onRetry(raw as RetryEvent))

    this.timers.push(
      setInterval(() => {
        void this.refresh().catch(() => undefined)
      }, this.state.settings.refreshIntervalMs),
    )
    this.timers.push(
      setInterval(() => {
        void this.runProbes().catch(() => undefined)
      }, this.state.settings.probeIntervalMs),
    )

    void this.consumeEvents()
  }

  stop(): void {
    this.abort.abort()
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
  }

  private async consumeEvents(): Promise<void> {
    try {
      const types = [
        "session.model.selected",
        "session.idle",
        "session.execution.succeeded",
        "session.execution.failed",
        "provider.updated",
        "model.updated",
        "credential.updated",
        "config.updated",
      ]
      for await (const event of this.ctx.event.subscribe({ types, signal: this.abort.signal })) {
        if (this.abort.signal.aborted) return
        this.handleEvent(event.type, event.data ?? {})
      }
    } catch {
      // Event stream closure during unload is expected.
    }
  }

  handleEvent(type: string, data: Record<string, unknown>): void {
    if (type === "session.model.selected") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      const model = data.model as ModelRef | undefined
      if (sessionID && model) this.onModelSelected(sessionID, model)
    } else if (
      type === "session.idle" ||
      type === "session.execution.succeeded" ||
      type === "session.execution.failed"
    ) {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (sessionID) this.resetRequest(sessionID)
      if (type === "session.execution.succeeded") {
        const model = this.activeModel.get(sessionID ?? "")
        if (model) this.markSuccess(model)
      }
    } else if (
      type === "provider.updated" ||
      type === "model.updated" ||
      type === "credential.updated" ||
      type === "config.updated"
    ) {
      void this.refresh().catch(() => undefined)
    }
  }

  private onModelSelected(sessionID: string, model: ModelRef): void {
    const key = `${sessionID}:${modelKey(model)}`
    if (this.pendingSwitch.get(sessionID) === modelKey(model)) {
      this.pendingSwitch.delete(sessionID)
      return
    }
    this.state.manualSelection[sessionID] = { providerID: model.providerID, id: model.id }
    this.state.preferred[sessionID] = { providerID: model.providerID, id: model.id }
    this.resetRequest(sessionID)
    void this.persist()
  }

  private consumePendingSwitch(sessionID: string, model: ModelRef): void {
    const key = modelKey(model)
    if (this.pendingSwitch.get(sessionID) === key) {
      this.pendingSwitch.delete(sessionID)
      this.markSuccess(model)
    }
  }

  private resetRequest(sessionID: string): void {
    this.attempts.delete(sessionID)
    this.primarySessions.delete(sessionID)
    if (this.state.settings.returnToPreferredAfterRecovery) {
      const preferred = this.state.preferred[sessionID]
      const active = this.activeModel.get(sessionID)
      if (preferred && active && modelKey(preferred) !== modelKey(active) && !this.isCooling(preferred)) {
        this.pendingSwitch.set(sessionID, modelKey(preferred))
        void this.ctx.session.switchModel({ sessionID, model: preferred }).catch(() => undefined)
      }
    }
  }

  private markSuccess(model: ModelRef): void {
    const key = modelKey(model)
    const stats = this.state.failures[key] ?? { successes: 0, failures: 0 }
    stats.successes += 1
    stats.lastSuccessAt = Date.now()
    this.state.failures[key] = stats
  }

  private markFailure(model: ModelRef, failure: ClassifiedFailure): void {
    const key = modelKey(model)
    const stats = this.state.failures[key] ?? { successes: 0, failures: 0 }
    stats.failures += 1
    stats.lastFailureAt = Date.now()
    stats.lastReason = failure.reason
    this.state.failures[key] = stats

    const until = Date.now() + failure.cooldownMs
    if (failure.accountWide || failure.kind === "auth") {
      const cooldown: Cooldown = { until, reason: failure.reason, scope: "provider" }
      this.state.cooldowns[`provider:${model.providerID}`] = cooldown
    } else if (failure.kind === "quota" || failure.kind === "rate-limit" || failure.kind === "model-unavailable") {
      const cooldown: Cooldown = { until, reason: failure.reason, scope: "model" }
      this.state.cooldowns[`model:${key}`] = cooldown
    }
  }

  private isCooling(model: ModelRef, now = Date.now()): boolean {
    const provider = this.state.cooldowns[`provider:${model.providerID}`]
    const self = this.state.cooldowns[`model:${modelKey(model)}`]
    return (provider?.until ?? 0) > now || (self?.until ?? 0) > now
  }

  private isCoolingProvider(providerID: string, now = Date.now()): boolean {
    return (this.state.cooldowns[`provider:${providerID}`]?.until ?? 0) > now
  }

  private selectCandidate(current: ModelRef, failure: ClassifiedFailure, used: Set<string>): Candidate | undefined {
    const now = Date.now()
    const eligible = this.candidates.filter((candidate) => {
      if (candidate.key === modelKey(current) || used.has(candidate.key)) return false
      if (!candidate.free && !this.settings.allowPaidFallback) return false
      if (this.isCooling(candidate, now)) return false
      if (this.isCoolingProvider(candidate.providerID, now)) return false
      if (failure.kind === "auth" && candidate.providerID === current.providerID) return false
      return true
    })
    if (eligible.length === 0) return undefined

    return [...eligible].sort((a, b) => {
      const scoreA = scoreCandidate(a, this.state.failures[a.key], this.settings, now) + (a.providerID !== current.providerID ? 0.06 : 0)
      const scoreB = scoreCandidate(b, this.state.failures[b.key], this.settings, now) + (b.providerID !== current.providerID ? 0.06 : 0)
      if (scoreB !== scoreA) return scoreB - scoreA
      if (a.free !== b.free) return a.free ? -1 : 1
      return a.key.localeCompare(b.key)
    })[0]
  }

  async onRetry(event: RetryEvent): Promise<void> {
    if (!this.settings.enabled) return
    if (!this.primarySessions.has(event.sessionID)) return

    const failure = classifyFailure(event.error, this.settings)
    if (!failure.fallbackEligible) return

    this.markFailure(event.model, failure)
    void this.persist()

    // Auth and account-wide quota failures cool the whole provider; other providers remain eligible.
    const rec = this.attempts.get(event.sessionID) ?? { switches: 0, lastAttempt: event.attempt, lastSwitchAttempt: 0, used: new Set<string>() }
    this.attempts.set(event.sessionID, rec)
    rec.lastAttempt = event.attempt

    if (rec.switches >= this.settings.maxSwitchesPerRequest || event.attempt > this.settings.maxSwitchesPerRequest + 1) {
      event.decision = { retry: false }
      await this.notify(
        event.sessionID,
        `Automatic fallback stopped after ${rec.switches} switch${rec.switches === 1 ? "" : "es"} for this request. Increase maxSwitchesPerRequest to allow more.`,
        "limit",
      )
      return
    }
    if (rec.lastSwitchAttempt === event.attempt) {
      event.decision = { retry: false }
      return
    }

    rec.used.add(modelKey(event.model))
    const candidate = this.selectCandidate(event.model, failure, rec.used)
    if (!candidate) {
      event.decision = { retry: false }
      await this.notify(
        event.sessionID,
        "No verified free fallback is available right now. All eligible candidates are cooling down, excluded, or unsupported. Paid fallback is disabled.",
        "no-candidate",
      )
      return
    }

    const target: ModelRef = { providerID: candidate.providerID, id: candidate.id }
    if (!this.state.preferred[event.sessionID] || modelKey(this.state.preferred[event.sessionID]!) !== modelKey(event.model)) {
      if (!this.state.lastFallback[event.sessionID]) this.state.preferred[event.sessionID] = { providerID: event.model.providerID, id: event.model.id }
    }
    this.state.lastFallback[event.sessionID] = target
    rec.used.add(candidate.key)
    rec.switches += 1
    rec.lastSwitchAttempt = event.attempt
    this.pendingSwitch.set(event.sessionID, candidate.key)
    void this.persist()

    try {
      await this.ctx.session.switchModel({ sessionID: event.sessionID, model: target })
    } catch (error) {
      this.pendingSwitch.delete(event.sessionID)
      rec.switches -= 1
      event.decision = { retry: false }
      await this.notify(
        event.sessionID,
        `Automatic fallback could not switch to ${candidate.key}: ${error instanceof Error ? error.message : "unknown error"}`,
        "switch-error",
      )
      return
    }

    event.decision = { retry: true, delay: Math.min(failure.retryAfterMs ?? 250, 2_000) }
  }

  async refresh(force = false): Promise<void> {
    if (force || !this.state.discovery || Date.now() - this.state.discovery.fetchedAt > this.settings.refreshIntervalMs) {
      const discovery = await discoverCandidates(this.ctx, this.settings, this.state.probes)
      this.state.discovery = discovery
      await this.persist()
    }
  }

  async runProbes(): Promise<void> {
    if (!this.settings.probeZeroCostModels || this.attempts.size > 0) return
    const generateText = this.ctx.experimental?.generate?.text
    if (!generateText) return

    await this.refresh()
    const now = Date.now()
    const perProvider = new Map<string, number>()
    const targets = (this.state.discovery?.probeTargets ?? [])
      .filter((target) => {
        const result = this.state.probes[target.key]
        if (result?.ok && now - result.at <= this.settings.probeTTLms) return false
        if (result && !result.ok && now < (result.retryAt ?? result.at + this.settings.probeTTLms)) return false
        const used = perProvider.get(target.providerID) ?? 0
        if (used >= this.settings.probeMaxPerProvider) return false
        perProvider.set(target.providerID, used + 1)
        return true
      })
      .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    if (targets.length === 0) return

    let changed = false
    let promoted = false
    for (const target of targets) {
      const model: ModelRef = { providerID: target.providerID, id: target.id }
      const started = Date.now()
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), this.settings.probeTimeoutMs)
      try {
        const output = await generateText(
          { model, prompt: "Reply with exactly: ok" },
          { signal: controller.signal },
        )
        if (!output.text?.trim()) throw new Error("empty probe response")
        this.state.probes[target.key] = { ok: true, at: Date.now(), latencyMs: Date.now() - started }
        promoted = true
      } catch (error) {
        const failure = classifyFailure(error as Parameters<typeof classifyFailure>[0], this.settings)
        this.state.probes[target.key] = {
          ok: false,
          at: Date.now(),
          reason: failure.reason,
          retryAt: Date.now() + Math.max(failure.cooldownMs, this.settings.probeTTLms),
        }
        this.markFailure(model, failure)
      } finally {
        clearTimeout(timeout)
        changed = true
      }
    }

    if (promoted) await this.refresh(true)
    else if (changed) await this.persist()
  }

  async reset(): Promise<void> {
    this.state.cooldowns = {}
    this.state.failures = {}
    this.state.probes = {}
    this.state.discovery = undefined
    this.attempts.clear()
    await this.persist()
  }

  private async persist(): Promise<void> {
    this.writeChain = this.writeChain
      .then(() => this.ctx.storage.set(STORAGE_KEY, this.state))
      .catch(() => undefined)
    await this.writeChain
  }

  private async notify(sessionID: string, message: string, kind: string): Promise<void> {
    const key = `${sessionID}:${kind}:${message.slice(0, 80)}`
    if (this.notices.has(key)) return
    this.notices.add(key)
    try {
      await this.ctx.session.synthetic({
        sessionID,
        text: `**OpenCode Auto Fallback**\n\n${message}`,
        resume: false,
      })
    } catch {
      // Notices are best effort; the status command remains available.
    }
  }

  async status(sessionID: string): Promise<string> {
    let selected: ModelRef | undefined
    try {
      const session = await this.ctx.session.get({ sessionID })
      if (session?.model) selected = { providerID: session.model.providerID, id: session.model.id }
    } catch {
      selected = undefined
    }
    const fallback = this.state.lastFallback[sessionID]
    const now = Date.now()
    const cooldowns = Object.entries(this.state.cooldowns)
      .filter(([, value]) => value.until > now)
      .sort((a, b) => a[1].until - b[1].until)
      .map(([key, value]) => `${key} (${Math.ceil((value.until - now) / 60_000)}m)`)
    const providers = [...new Set(this.candidates.filter((candidate) => candidate.free).map((candidate) => candidate.providerID))]
    const top = this.candidates.slice(0, 8).map((candidate) => `${candidate.key} [${Math.round(candidate.baseScore * 100)}]`)
    const excluded = this.state.discovery?.excludedProviders ?? {}
    const probeResults = Object.values(this.state.probes)
    const probeConfirmed = probeResults.filter((result) => result.ok && now - result.at <= this.settings.probeTTLms).length
    const probeCooling = probeResults.filter(
      (result) => !result.ok && now < (result.retryAt ?? result.at + this.settings.probeTTLms),
    ).length
    const lines = [
      `- Status: ${this.settings.enabled ? "enabled" : "disabled"}`,
      `- Selected: ${selected ? modelKey(selected) : this.candidates.length ? "unknown" : "none"}`,
      `- Fallback: ${fallback ? modelKey(fallback) : "none"}`,
      `- Eligible free candidates: ${this.candidates.filter((candidate) => candidate.free).length} across ${providers.length} provider${providers.length === 1 ? "" : "s"}`,
      `- Paid fallback: ${this.settings.allowPaidFallback ? "enabled" : "disabled"}`,
      `- Max switches/request: ${this.settings.maxSwitchesPerRequest}; minimum context: ${this.settings.minContext}`,
      `- Cooldowns: ${cooldowns.length ? cooldowns.join(", ") : "none"}`,
      `- Zero-cost probes: ${this.settings.probeZeroCostModels ? `${probeConfirmed} confirmed, ${probeCooling} cooling, ${this.state.discovery?.probeTargets?.length ?? 0} queued` : "disabled"}`,
      `- Last discovery: ${this.state.discovery ? new Date(this.state.discovery.fetchedAt).toISOString() : "never"}`,
      `- Excluded: ${Object.keys(excluded).length ? Object.entries(excluded).map(([id, reason]) => `${id} (${reason})`).join("; ") : "none"}`,
      `- Top candidates: ${top.length ? top.join(", ") : "none"}`,
    ]
    return lines.join("\n")
  }

  async command(sessionID: string, raw: string): Promise<void> {
    const parts = raw.trim().split(/\s+/).filter(Boolean)
    if (parts[0]?.toLowerCase() === "fallback") parts.shift()
    const action = (parts[0] ?? "status").toLowerCase()
    switch (action) {
      case "on":
        this.settings.enabled = true
        await this.persist()
        await this.notify(sessionID, "Automatic fallback enabled.", "on")
        break
      case "off":
        this.settings.enabled = false
        await this.persist()
        await this.notify(sessionID, "Automatic fallback disabled.", "off")
        break
      case "refresh":
        this.state.discovery = undefined
        await this.refresh()
        await this.notify(sessionID, "Model candidate cache refreshed.", "refresh")
        break
      case "probe":
        await this.runProbes()
        await this.notify(sessionID, "Zero-cost availability probe completed.", "probe")
        break
      case "reset":
        await this.reset()
        await this.notify(sessionID, "Cooldown and failure history cleared.", "reset")
        break
      case "status":
        await this.notify(sessionID, await this.status(sessionID), "status")
        break
      default:
        await this.notify(sessionID, "Usage: /fallback on | off | status | refresh | probe | reset", "help")
    }
  }
}
