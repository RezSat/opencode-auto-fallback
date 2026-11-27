import { scoreCandidate } from "./scoring"
import type { Candidate, DiscoveryCache, ProbeResult, ProbeTarget, Settings } from "./types"

type ProviderSummary = {
  id: string
  integrationID?: string
  activation?: string
  settings?: Record<string, unknown>
}

type ModelSummary = {
  id?: string
  modelID?: string
  providerID: string
  name?: string
  family?: string
  status?: string
  enabled?: boolean
  type?: string
  capabilities?: { tools?: boolean }
  limit?: { context?: number; output?: number }
  cost?: Array<{
    input?: number
    output?: number
    cache?: { read?: number; write?: number }
  }>
  time?: { released?: number; created?: number }
}

type CredentialValue =
  | { type: "key"; key: string }
  | { type: "oauth"; access: string }
  | { type: "external" }

type ListOutput<T> = readonly T[] | { readonly data?: readonly T[] }

export type DiscoveryContext = {
  provider: { list(): Promise<ListOutput<ProviderSummary>> }
  model: { list(): Promise<ListOutput<ModelSummary>> }
  integration: {
    connection: {
      active(integrationID: string): Promise<unknown | undefined>
      resolve(connection: unknown): Promise<CredentialValue | undefined>
    }
  }
}

const CATALOG_VERIFIED = new Set(["opencode", "opencode-go"])

function unwrap<T>(output: ListOutput<T>): readonly T[] {
  if ("data" in output) return (output as { readonly data?: readonly T[] }).data ?? []
  return output as readonly T[]
}

function isExplicitFree(label: string): boolean {
  return /(?:^|[\s/:_-])(free)(?:[\s/:_-]|$)/i.test(label) || /\(free\)/i.test(label) || /:free$/i.test(label)
}

function isZeroCost(model: ModelSummary): boolean {
  const costs = model.cost ?? []
  if (costs.length === 0) return false
  return costs.every(
    (tier) =>
      numberOrZero(tier.input) === 0 &&
      numberOrZero(tier.output) === 0 &&
      numberOrZero(tier.cache?.read) === 0 &&
      numberOrZero(tier.cache?.write) === 0,
  )
}

function numberOrZero(value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : value
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : 0
}

function freshProbe(key: string, probes: Record<string, ProbeResult>, settings: Settings, now = Date.now()): boolean {
  const result = probes[key]
  return result?.ok === true && now - result.at <= settings.probeTTLms
}

function probeDue(key: string, probes: Record<string, ProbeResult>, settings: Settings, now = Date.now()): boolean {
  const result = probes[key]
  if (!result) return true
  if (result.ok) return now - result.at > settings.probeTTLms
  return now >= (result.retryAt ?? result.at + settings.probeTTLms)
}

function baseURL(provider: ProviderSummary): string | undefined {
  const value = provider.settings?.baseURL
  if (typeof value !== "string" || value.length === 0) return undefined
  return value.replace(/\/+$/, "")
}

function authorization(credential: CredentialValue | undefined): string | undefined {
  if (!credential) return undefined
  if (credential.type === "key") return `Bearer ${credential.key}`
  if (credential.type === "oauth") return `Bearer ${credential.access}`
  return undefined
}

async function openRouterFreeModels(provider: ProviderSummary, ctx: DiscoveryContext): Promise<Set<string>> {
  const active = await ctx.integration.connection.active(provider.integrationID ?? "openrouter")
  if (!active) return new Set()
  const credential = await ctx.integration.connection.resolve(active)
  const token = authorization(credential)
  if (!token) return new Set()

  const endpoint = `${baseURL(provider) ?? "https://openrouter.ai/api/v1"}/models`
  const response = await fetch(endpoint, {
    headers: { authorization: token, "content-type": "application/json" },
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) throw new Error(`catalog status ${response.status}`)
  const payload = (await response.json()) as {
    data?: Array<{ id?: string; pricing?: Record<string, unknown> }>
  }
  const free = new Set<string>()
  for (const entry of payload.data ?? []) {
    if (!entry.id || !entry.id.endsWith(":free")) continue
    const pricing = entry.pricing ?? {}
    const values = Object.values(pricing).filter((value) => value !== undefined && value !== null)
    const allZero =
      values.length > 0 &&
      values.every((value) => {
        if (typeof value === "number") return value === 0
        if (typeof value === "string" && value.trim() !== "") return Number(value) === 0
        return false
      })
    if (allZero) free.add(entry.id)
  }
  return free
}

function makeCandidate(
  model: ModelSummary,
  free: boolean,
  verification: Candidate["verification"],
  settings: Settings,
): Candidate | undefined {
  const id = model.id ?? model.modelID
  if (!id) return undefined
  const tools = model.capabilities?.tools === true
  const context = model.limit?.context ?? 0
  if (!tools || context < settings.minContext) return undefined
  if (model.enabled === false || model.type === "image" || model.type === "video" || model.type === "decision") return undefined
  if (model.status && /deprecated|disabled|retired|inactive/i.test(model.status)) return undefined
  if (!free && !settings.allowPaidFallback) return undefined

  const candidate: Candidate = {
    key: `${model.providerID}/${id}`,
    providerID: model.providerID,
    id,
    name: model.name ?? id,
    family: model.family,
    status: model.status,
    context,
    output: model.limit?.output ?? 0,
    tools,
    cost: model.cost ?? [],
    free,
    verification,
    released: model.time?.released ?? model.time?.created,
    baseScore: 0,
  }
  candidate.baseScore = scoreCandidate(candidate, undefined, settings)
  return candidate
}

export async function discoverCandidates(
  ctx: DiscoveryContext,
  settings: Settings,
  probes: Record<string, ProbeResult> = {},
): Promise<DiscoveryCache> {
  const [providerOutput, modelOutput] = await Promise.all([ctx.provider.list(), ctx.model.list()])
  const providers = unwrap(providerOutput)
  const models = unwrap(modelOutput)
  const items: Candidate[] = []
  const probeTargets: ProbeTarget[] = []
  const verifiedProviders: string[] = []
  const excludedProviders: Record<string, string> = {}
  const now = Date.now()

  for (const provider of providers) {
    const id = provider.id
    if (settings.providerExclusions.includes(id)) {
      excludedProviders[id] = "excluded by configuration"
      continue
    }
    if (provider.activation === "disabled" || provider.activation === "unavailable") {
      excludedProviders[id] = `provider ${provider.activation}`
      continue
    }

    let active: unknown
    try {
      active = await ctx.integration.connection.active(provider.integrationID ?? id)
    } catch {
      active = undefined
    }
    if (!active) {
      excludedProviders[id] = "no active connection"
      continue
    }

    let liveFree = new Set<string>()
    let verification: Candidate["verification"] | undefined
    if (id === "openrouter") {
      try {
        liveFree = await openRouterFreeModels(provider, ctx)
        verification = "openrouter-live"
      } catch (error) {
        excludedProviders[id] = `catalog verification failed: ${error instanceof Error ? error.message : "unknown error"}`
        continue
      }
    } else if (CATALOG_VERIFIED.has(id)) {
      verification = "catalog-explicit"
    } else if (settings.trustFreeTierProviders.includes(id)) {
      verification = "trusted-plan"
    } else if (settings.allowPaidFallback) {
      verification = "paid-opt-in"
    } else {
      // Unverified providers stay out of rotation until a zero-cost probe succeeds.
      verification = undefined
    }

    const providerModels = models.filter((model) => model.providerID === id)
    let added = 0
    let queued = 0
    for (const model of providerModels) {
      const modelID = model.id ?? model.modelID ?? ""
      const key = `${id}/${modelID}`
      const label = `${model.id ?? ""} ${model.name ?? ""}`
      const explicit = isExplicitFree(label)
      const zero = isZeroCost(model)
      let candidate: Candidate | undefined
      if (verification === undefined) {
        if (zero && !freshProbe(key, probes, settings, now) && probeDue(key, probes, settings, now)) {
          const probeCandidate = makeCandidate(model, true, "probe-confirmed", settings)
          if (probeCandidate) {
            probeTargets.push({ key, providerID: id, id: probeCandidate.id, score: probeCandidate.baseScore })
            queued += 1
          }
        }
        if (zero && freshProbe(key, probes, settings, now)) {
          candidate = makeCandidate(model, true, "probe-confirmed", settings)
        }
      } else if (verification === "openrouter-live") {
        if (explicit && zero && liveFree.has(modelID)) {
          candidate = makeCandidate(model, true, verification, settings)
        } else if (settings.allowPaidFallback && !zero) {
          candidate = makeCandidate(model, false, "paid-opt-in", settings)
        }
      } else if (verification === "paid-opt-in") {
        candidate = makeCandidate(model, false, verification, settings)
      } else if (explicit && zero) {
        candidate = makeCandidate(model, true, verification, settings)
      } else if (settings.allowPaidFallback && !zero) {
        candidate = makeCandidate(model, false, "paid-opt-in", settings)
      }
      if (candidate) {
        items.push(candidate)
        added += 1
      }
    }
    if (added > 0) verifiedProviders.push(id)
    else if (queued > 0) excludedProviders[id] = "billing status unverified; zero-cost probes pending"
    else excludedProviders[id] = "no eligible free models"
  }

  items.sort((a, b) => b.baseScore - a.baseScore)
  probeTargets.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return { fetchedAt: now, items, probeTargets, verifiedProviders, excludedProviders }
}
