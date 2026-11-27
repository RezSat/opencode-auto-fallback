export type ModelRef = {
  providerID: string
  id: string
  variant?: string
}

export type CostTier = {
  input?: number
  output?: number
  cache?: { read?: number; write?: number }
}

export type Candidate = {
  key: string
  providerID: string
  id: string
  name: string
  family?: string
  status?: string
  context: number
  output: number
  tools: boolean
  cost: CostTier[]
  free: boolean
  verification: "openrouter-live" | "catalog-explicit" | "trusted-plan" | "probe-confirmed" | "paid-opt-in"
  released?: number
  baseScore: number
}

export type ProbeTarget = {
  key: string
  providerID: string
  id: string
  score: number
}

export type ProbeResult = {
  ok: boolean
  at: number
  latencyMs?: number
  reason?: string
  retryAt?: number
}

export type DiscoveryCache = {
  fetchedAt: number
  items: Candidate[]
  probeTargets: ProbeTarget[]
  verifiedProviders: string[]
  excludedProviders: Record<string, string>
}

export type FailureStats = {
  successes: number
  failures: number
  lastSuccessAt?: number
  lastFailureAt?: number
  lastReason?: string
}

export type Cooldown = {
  until: number
  reason: string
  scope: "model" | "provider"
}

export type Settings = {
  enabled: boolean
  allowPaidFallback: boolean
  maxSwitchesPerRequest: number
  providerExclusions: string[]
  minContext: number
  returnToPreferredAfterRecovery: boolean
  trustFreeTierProviders: string[]
  probeZeroCostModels: boolean
  probeIntervalMs: number
  probeTTLms: number
  probeMaxPerProvider: number
  probeTimeoutMs: number
  refreshIntervalMs: number
  cooldown: {
    modelMs: number
    providerMs: number
    authMs: number
  }
  weights: {
    health: number
    capability: number
    context: number
    speed: number
    preference: number
  }
  preferences: {
    providers: string[]
    modelPatterns: string[]
    avoidPatterns: string[]
  }
}

export type PersistedState = {
  version: 1
  settings: Settings
  cooldowns: Record<string, Cooldown>
  failures: Record<string, FailureStats>
  discovery?: DiscoveryCache
  probes: Record<string, ProbeResult>
  lastFallback: Record<string, ModelRef>
  preferred: Record<string, ModelRef>
  manualSelection: Record<string, ModelRef>
}

export type FailureKind =
  | "quota"
  | "rate-limit"
  | "auth"
  | "model-unavailable"
  | "provider-outage"
  | "context-overflow"
  | "invalid-request"
  | "cancelled"
  | "policy"
  | "unknown"

export type ClassifiedFailure = {
  kind: FailureKind
  accountWide: boolean
  retryAfterMs?: number
  cooldownMs: number
  reason: string
  fallbackEligible: boolean
}

export const modelKey = (ref: ModelRef): string => `${ref.providerID}/${ref.id}`
