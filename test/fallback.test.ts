import { describe, expect, test } from "bun:test"
import { createHarness, markPrimary, retryEvent } from "./harness"
import { classifyFailure } from "../src/errors"
import { hydrateState } from "../src/settings"
import { DEFAULT_SETTINGS } from "../src/settings"
import type { PersistedState } from "../src/types"

describe("auto fallback", () => {
  test("1. normal success produces no switch and records health", async () => {
    const h = await createHarness()
    markPrimary(h)
    expect(h.switches).toEqual([])
    expect(h.state.failures["primary/pro"]).toBeUndefined()
  })

  test("2. 429 falls back to the best verified free model", async () => {
    const h = await createHarness()
    markPrimary(h)
    const event = retryEvent()
    await h.engine.onRetry(event as any)

    expect(event.decision.retry).toBe(true)
    expect(h.switches).toHaveLength(1)
    expect(h.switches[0]!.sessionID).toBe("session-1")
    expect(h.switches[0]!.model.providerID).toBe("opencode")
    expect(h.state.lastFallback["session-1"]).toEqual({ providerID: "opencode", id: "flash-free" })
  })

  test("3. exhausted quota message also triggers fallback", async () => {
    const h = await createHarness()
    markPrimary(h)
    const event = retryEvent("session-1", { providerID: "primary", id: "pro" }, {
      message: "daily quota exhausted for this model",
    })
    await h.engine.onRetry(event as any)

    expect(event.decision.retry).toBe(true)
    expect(h.switches).toHaveLength(1)
    expect(h.state.failures["primary/pro"]!.failures).toBe(1)
  })

  test("4. provider-wide quota cools the provider and uses another provider", async () => {
    const h = await createHarness()
    markPrimary(h)
    const event = retryEvent("session-1", { providerID: "primary", id: "pro" }, {
      status: 429,
      message: "your organization has exceeded its monthly quota across all models",
    })
    await h.engine.onRetry(event as any)

    expect(event.decision.retry).toBe(true)
    expect(h.switches).toHaveLength(1)
    expect(h.switches[0]!.model.providerID).not.toBe("primary")
    expect(h.state.cooldowns["provider:primary"]).toBeDefined()
  })

  test("5. when all free models fail, fallback stops without a paid switch", async () => {
    const h = await createHarness()
    markPrimary(h)
    const first = retryEvent("session-1", { providerID: "primary", id: "pro" }, { status: 429, message: "rate limit" }, 2)
    await h.engine.onRetry(first as any)
    const second = retryEvent("session-1", { providerID: "opencode", id: "flash-free" }, { status: 429, message: "rate limit" }, 3)
    await h.engine.onRetry(second as any)
    const third = retryEvent("session-1", { providerID: "opencode-go", id: "small-free" }, { status: 429, message: "rate limit" }, 4)
    await h.engine.onRetry(third as any)

    expect(third.decision.retry).toBe(false)
    expect(h.switches).toHaveLength(2)
    expect(h.switches.every((s) => s.model.providerID !== "unverified")).toBe(true)
    expect(h.notices.join("\n")).toContain("No verified free fallback")
  })

  test("6. authentication failure cools the provider and uses another provider", async () => {
    const h = await createHarness()
    markPrimary(h)
    const event = retryEvent("session-1", { providerID: "primary", id: "pro" }, {
      status: 401,
      message: "invalid api key",
    })
    await h.engine.onRetry(event as any)

    expect(event.decision.retry).toBe(true)
    expect(h.switches).toHaveLength(1)
    expect(h.switches[0]!.model.providerID).not.toBe("primary")
    expect(h.state.cooldowns["provider:primary"]!.scope).toBe("provider")
  })

  test("7. manual model selection becomes the preferred model", async () => {
    const h = await createHarness()
    markPrimary(h)
    await h.fireEvent("session.model.selected", {
      sessionID: "session-1",
      model: { providerID: "opencode", id: "flash-free" },
    })

    expect(h.state.preferred["session-1"]).toEqual({ providerID: "opencode", id: "flash-free" })
    expect(h.state.manualSelection["session-1"]).toEqual({ providerID: "opencode", id: "flash-free" })
  })

  test("8. switch cap prevents infinite fallback loops", async () => {
    const h = await createHarness({ options: { maxSwitchesPerRequest: 2 } })
    markPrimary(h)
    for (let attempt = 2; attempt <= 8; attempt++) {
      const model = h.switches.at(-1)?.model ?? { providerID: "primary", id: "pro" }
      const event = retryEvent("session-1", model, { status: 429, message: "rate limit" }, attempt)
      await h.engine.onRetry(event as any)
      if (event.decision.retry === false) break
    }

    expect(h.switches.length).toBeLessThanOrEqual(2)
    expect(h.notices.join("\n")).toContain("stopped after 2 switches")
  })

  test("9. fallback stays in the same session", async () => {
    const h = await createHarness()
    markPrimary(h, "same-session")
    const event = retryEvent("same-session", { providerID: "primary", id: "pro" }, { status: 429, message: "rate limit" })
    await h.engine.onRetry(event as any)

    expect(h.switches).toHaveLength(1)
    expect(h.switches[0]!.sessionID).toBe("same-session")
    expect(h.state.lastFallback["same-session"]).toBeDefined()
  })

  test("10. persisted state survives a restart", async () => {
    const original = await createHarness()
    markPrimary(original)
    const event = retryEvent()
    await original.engine.onRetry(event as any)

    const serialized = JSON.parse(JSON.stringify(original.state)) as PersistedState
    const restored = hydrateState(serialized, {})

    expect(restored.lastFallback["session-1"]).toEqual(original.state.lastFallback["session-1"])
    expect(restored.preferred["session-1"]).toEqual(original.state.preferred["session-1"])
    expect(restored.discovery?.items.length).toBe(original.state.discovery?.items.length)
  })

  test("11. refreshed catalog picks up newly connected models", async () => {
    const h = await createHarness({ providers: [{ id: "primary", integrationID: "primary", connected: true }], models: [] })
    expect(h.engine.candidates).toHaveLength(0)

    h.setCatalog(
      [
        { id: "primary", integrationID: "primary", connected: true },
        { id: "opencode", integrationID: "opencode", connected: true },
      ],
      [{ id: "new-free", providerID: "opencode", name: "New Free", free: true, context: 200_000, tools: true }],
    )
    h.setConnection("opencode", true)
    h.state.discovery = { ...h.state.discovery!, fetchedAt: 0 }
    await h.engine.refresh()

    expect(h.engine.candidates.some((c) => c.key === "opencode/new-free")).toBe(true)
  })

  test("12. no verified free models means no fallback and no paid spend", async () => {
    const h = await createHarness({
      providers: [
        { id: "primary", integrationID: "primary", connected: true },
        { id: "unverified", integrationID: "unverified", connected: true },
      ],
      models: [
        { id: "pro", providerID: "primary", name: "Pro", free: false },
        { id: "mystery-free", providerID: "unverified", name: "Free", free: true },
      ],
    })
    markPrimary(h)
    const event = retryEvent()
    await h.engine.onRetry(event as any)

    expect(event.decision.retry).toBe(false)
    expect(h.switches).toEqual([])
    expect(h.engine.candidates).toHaveLength(0)
  })

  test("13. zero-cost unverified models are probed without touching the session", async () => {
    const h = await createHarness()
    expect(h.state.discovery?.probeTargets.map((target) => target.key)).toContain("unverified/mystery-free")

    await h.engine.runProbes()

    expect(h.generateCalls).toEqual([
      { model: { providerID: "unverified", id: "mystery-free" }, prompt: "Reply with exactly: ok" },
    ])
    expect(h.state.probes["unverified/mystery-free"]!.ok).toBe(true)
    expect(
      h.engine.candidates.some(
        (candidate) => candidate.key === "unverified/mystery-free" && candidate.verification === "probe-confirmed",
      ),
    ).toBe(true)
    expect(h.switches).toEqual([])
    expect(h.notices).toEqual([])
  })

  test("14. failed probe cools the model and does not promote it", async () => {
    const h = await createHarness()
    h.setGenerateHandler(async () => {
      throw new Error("429 quota exceeded")
    })

    await h.engine.runProbes()

    expect(h.state.probes["unverified/mystery-free"]!.ok).toBe(false)
    expect(h.state.cooldowns["model:unverified/mystery-free"]).toBeDefined()
    expect(h.engine.candidates.some((candidate) => candidate.key === "unverified/mystery-free")).toBe(false)
  })

  test("15. probes are capped and skip paid catalog entries", async () => {
    const h = await createHarness({
      providers: [{ id: "unverified", integrationID: "unverified", connected: true }],
      models: [
        { id: "free-a", providerID: "unverified", name: "Free A", context: 100_000, tools: true, free: true },
        { id: "free-b", providerID: "unverified", name: "Free B", context: 100_000, tools: true, free: true },
        { id: "free-c", providerID: "unverified", name: "Free C", context: 100_000, tools: true, free: true },
        { id: "paid", providerID: "unverified", name: "Paid", context: 100_000, tools: true, free: false },
      ],
      options: { probeMaxPerProvider: 2 },
    })

    await h.engine.runProbes()

    expect(h.generateCalls).toHaveLength(2)
    expect(h.generateCalls.every((call) => call.model.id.startsWith("free-"))).toBe(true)
  })

  test("16. fresh probe results are not repeated", async () => {
    const h = await createHarness()
    await h.engine.runProbes()
    const firstCount = h.generateCalls.length

    await h.engine.runProbes()

    expect(firstCount).toBeGreaterThan(0)
    expect(h.generateCalls).toHaveLength(firstCount)
  })

  test("paid fallback is opt-in only", async () => {
    const h = await createHarness({ options: { allowPaidFallback: true } })
    markPrimary(h)
    expect(h.state.settings.allowPaidFallback).toBe(true)
    expect(DEFAULT_SETTINGS.allowPaidFallback).toBe(false)
  })

  test("commands toggle state", async () => {
    const h = await createHarness()
    await h.engine.command("session-1", "fallback off")
    expect(h.state.settings.enabled).toBe(false)
    await h.engine.command("session-1", "fallback on")
    expect(h.state.settings.enabled).toBe(true)
  })

  test("commands expose status, refresh, and reset", async () => {
    const h = await createHarness()
    h.state.discovery!.fetchedAt = 0
    delete (h.state.discovery as { probeTargets?: unknown }).probeTargets
    h.state.cooldowns["provider:primary"] = { until: Date.now() + 60_000, reason: "quota", scope: "provider" }
    h.state.failures["primary/pro"] = { successes: 0, failures: 1, lastReason: "quota" }
    h.state.probes["free/model"] = { ok: true, at: Date.now(), latencyMs: 10 }

    await h.engine.command("session-1", "fallback status")
    expect(h.notices.at(-1)).toContain("**OpenCode Auto Fallback**")
    expect(h.notices.at(-1)).toContain("Paid fallback: disabled")
    expect(h.notices.at(-1)).toContain("0 queued")

    await h.engine.command("session-1", "fallback refresh")
    expect(h.state.discovery!.fetchedAt).toBeGreaterThan(0)

    await h.engine.command("session-1", "fallback reset")
    expect(h.state.cooldowns).toEqual({})
    expect(h.state.failures).toEqual({})
    expect(h.state.probes).toEqual({})
    expect(h.state.discovery).toBeUndefined()
  })

  test("failure classification covers provider-specific quota wording", () => {
    const settings = hydrateState(undefined, {}).settings
    expect(classifyFailure({ message: "429 too many requests" }, settings).kind).toBe("quota")
    expect(classifyFailure({ message: "billing hard limit reached" }, settings).accountWide).toBe(true)
    expect(classifyFailure({ message: "model not found" }, settings).kind).toBe("model-unavailable")
    expect(classifyFailure({ message: "context length exceeded" }, settings).fallbackEligible).toBe(false)
  })
})
