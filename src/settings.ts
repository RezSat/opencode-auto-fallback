import type { PersistedState, Settings } from "./types"

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  allowPaidFallback: false,
  maxSwitchesPerRequest: 3,
  providerExclusions: [],
  minContext: 32_000,
  returnToPreferredAfterRecovery: false,
  trustFreeTierProviders: [],
  probeZeroCostModels: true,
  probeIntervalMs: 5 * 60_000,
  probeTTLms: 30 * 60_000,
  probeMaxPerProvider: 5,
  probeTimeoutMs: 8_000,
  refreshIntervalMs: 10 * 60_000,
  cooldown: {
    modelMs: 5 * 60_000,
    providerMs: 15 * 60_000,
    authMs: 6 * 60 * 60_000,
  },
  weights: {
    health: 0.32,
    capability: 0.28,
    context: 0.18,
    speed: 0.1,
    preference: 0.12,
  },
  preferences: {
    providers: [],
    modelPatterns: [],
    avoidPatterns: [],
  },
}

export function emptyState(): PersistedState {
  return {
    version: 1,
    settings: structuredClone(DEFAULT_SETTINGS),
    cooldowns: {},
    failures: {},
    probes: {},
    lastFallback: {},
    preferred: {},
    manualSelection: {},
  }
}

function finite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function strings(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback
  return value.filter((item): item is string => typeof item === "string" && item.length > 0)
}

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

export function hydrateState(input: unknown, options: Record<string, unknown>): PersistedState {
  const saved = (input && typeof input === "object" ? input : {}) as Partial<PersistedState>
  const savedSettings = (saved.settings ?? {}) as Partial<Settings>
  const opts = options ?? {}

  const settings: Settings = {
    enabled: boolean(opts.enabled ?? savedSettings.enabled, DEFAULT_SETTINGS.enabled),
    allowPaidFallback: boolean(
      opts.allowPaidFallback ?? savedSettings.allowPaidFallback,
      DEFAULT_SETTINGS.allowPaidFallback,
    ),
    maxSwitchesPerRequest: finite(
      opts.maxSwitchesPerRequest ?? savedSettings.maxSwitchesPerRequest,
      DEFAULT_SETTINGS.maxSwitchesPerRequest,
      1,
      10,
    ),
    providerExclusions: strings(
      opts.providerExclusions ?? savedSettings.providerExclusions,
      DEFAULT_SETTINGS.providerExclusions,
    ),
    minContext: finite(opts.minContext ?? savedSettings.minContext, DEFAULT_SETTINGS.minContext, 1_000, 2_000_000),
    returnToPreferredAfterRecovery: boolean(
      opts.returnToPreferredAfterRecovery ?? savedSettings.returnToPreferredAfterRecovery,
      DEFAULT_SETTINGS.returnToPreferredAfterRecovery,
    ),
    trustFreeTierProviders: strings(
      opts.trustFreeTierProviders ?? savedSettings.trustFreeTierProviders,
      DEFAULT_SETTINGS.trustFreeTierProviders,
    ),
    probeZeroCostModels: boolean(
      opts.probeZeroCostModels ?? savedSettings.probeZeroCostModels,
      DEFAULT_SETTINGS.probeZeroCostModels,
    ),
    probeIntervalMs: finite(
      opts.probeIntervalMs ?? savedSettings.probeIntervalMs,
      DEFAULT_SETTINGS.probeIntervalMs,
      30_000,
      24 * 60 * 60_000,
    ),
    probeTTLms: finite(
      opts.probeTTLms ?? savedSettings.probeTTLms,
      DEFAULT_SETTINGS.probeTTLms,
      60_000,
      24 * 60 * 60_000,
    ),
    probeMaxPerProvider: Math.round(
      finite(
        opts.probeMaxPerProvider ?? savedSettings.probeMaxPerProvider,
        DEFAULT_SETTINGS.probeMaxPerProvider,
        0,
        25,
      ),
    ),
    probeTimeoutMs: finite(
      opts.probeTimeoutMs ?? savedSettings.probeTimeoutMs,
      DEFAULT_SETTINGS.probeTimeoutMs,
      1_000,
      60_000,
    ),
    refreshIntervalMs: finite(
      opts.refreshIntervalMs ?? savedSettings.refreshIntervalMs,
      DEFAULT_SETTINGS.refreshIntervalMs,
      60_000,
      24 * 60 * 60_000,
    ),
    cooldown: {
      modelMs: finite(
        (opts.cooldown as Partial<Settings["cooldown"]> | undefined)?.modelMs ?? savedSettings.cooldown?.modelMs,
        DEFAULT_SETTINGS.cooldown.modelMs,
        1_000,
        24 * 60 * 60_000,
      ),
      providerMs: finite(
        (opts.cooldown as Partial<Settings["cooldown"]> | undefined)?.providerMs ?? savedSettings.cooldown?.providerMs,
        DEFAULT_SETTINGS.cooldown.providerMs,
        1_000,
        24 * 60 * 60_000,
      ),
      authMs: finite(
        (opts.cooldown as Partial<Settings["cooldown"]> | undefined)?.authMs ?? savedSettings.cooldown?.authMs,
        DEFAULT_SETTINGS.cooldown.authMs,
        60_000,
        7 * 24 * 60 * 60_000,
      ),
    },
    weights: { ...DEFAULT_SETTINGS.weights, ...(savedSettings.weights ?? {}), ...((opts.weights as object) ?? {}) },
    preferences: {
      providers: strings(
        (opts.preferences as Partial<Settings["preferences"]> | undefined)?.providers ?? savedSettings.preferences?.providers,
        DEFAULT_SETTINGS.preferences.providers,
      ),
      modelPatterns: strings(
        (opts.preferences as Partial<Settings["preferences"]> | undefined)?.modelPatterns ??
          savedSettings.preferences?.modelPatterns,
        DEFAULT_SETTINGS.preferences.modelPatterns,
      ),
      avoidPatterns: strings(
        (opts.preferences as Partial<Settings["preferences"]> | undefined)?.avoidPatterns ??
          savedSettings.preferences?.avoidPatterns,
        DEFAULT_SETTINGS.preferences.avoidPatterns,
      ),
    },
  }

  const totalWeight = Object.values(settings.weights).reduce((sum, value) => sum + (Number(value) || 0), 0)
  if (totalWeight <= 0) settings.weights = { ...DEFAULT_SETTINGS.weights }

  return {
    version: 1,
    settings,
    cooldowns: saved.cooldowns && typeof saved.cooldowns === "object" ? saved.cooldowns : {},
    failures: saved.failures && typeof saved.failures === "object" ? saved.failures : {},
    discovery: saved.discovery,
    probes: saved.probes && typeof saved.probes === "object" ? saved.probes : {},
    lastFallback: saved.lastFallback && typeof saved.lastFallback === "object" ? saved.lastFallback : {},
    preferred: saved.preferred && typeof saved.preferred === "object" ? saved.preferred : {},
    manualSelection: saved.manualSelection && typeof saved.manualSelection === "object" ? saved.manualSelection : {},
  }
}
