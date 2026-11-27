import { FallbackEngine, type EngineContext } from "../src/engine"
import { emptyState, hydrateState } from "../src/settings"
import type { ModelRef, PersistedState } from "../src/types"

export type MockModel = {
  id: string
  providerID: string
  name: string
  context?: number
  tools?: boolean
  free?: boolean
  status?: string
}

export type MockProvider = {
  id: string
  integrationID?: string
  activation?: string
  connected?: boolean
}

type SwitchCall = { sessionID: string; model: ModelRef }

export type Harness = {
  engine: FallbackEngine
  state: PersistedState
  switches: SwitchCall[]
  notices: string[]
  generateCalls: Array<{ model: ModelRef; prompt: string }>
  setGenerateHandler: (handler: (input: { model: ModelRef; prompt: string }) => Promise<{ text?: string }>) => void
  hooks: Record<string, (event: any) => any>
  context: EngineContext
  setCatalog: (providers: MockProvider[], models: MockModel[]) => void
  setConnection: (integrationID: string, connected: boolean) => void
  fireEvent: (type: string, data: Record<string, unknown>) => Promise<void>
}

const defaultProviders: MockProvider[] = [
  { id: "primary", integrationID: "primary", activation: "enabled", connected: true },
  { id: "opencode", integrationID: "opencode", activation: "enabled", connected: true },
  { id: "opencode-go", integrationID: "opencode-go", activation: "enabled", connected: true },
  { id: "unverified", integrationID: "unverified", activation: "enabled", connected: true },
]

const defaultModels: MockModel[] = [
  { id: "pro", providerID: "primary", name: "Primary Pro", context: 200_000, tools: true, free: false },
  { id: "flash-free", providerID: "opencode", name: "Flash Free", context: 1_000_000, tools: true, free: true },
  { id: "small-free", providerID: "opencode-go", name: "Small Free", context: 64_000, tools: true, free: true },
  { id: "mystery-free", providerID: "unverified", name: "Mystery Free", context: 128_000, tools: true, free: true },
]

export async function createHarness(options: {
  providers?: MockProvider[]
  models?: MockModel[]
  state?: PersistedState
  options?: Record<string, unknown>
  eventHandler?: (type: string, data: Record<string, unknown>) => void
} = {}): Promise<Harness> {
  let providers = options.providers ?? defaultProviders
  let models = options.models ?? defaultModels
  const connections = new Map<string, boolean>()
  for (const p of providers) connections.set(p.integrationID ?? p.id, p.connected ?? true)

  const switches: SwitchCall[] = []
  const notices: string[] = []
  const generateCalls: Array<{ model: ModelRef; prompt: string }> = []
  let generateHandler: (input: { model: ModelRef; prompt: string }) => Promise<{ text?: string }> = async (input) => {
    generateCalls.push(input)
    return { text: "ok" }
  }
  const hooks: Record<string, (event: any) => any> = {}

  const toModel = (m: MockModel) => ({
    id: m.id,
    providerID: m.providerID,
    name: m.name,
    status: m.status ?? "active",
    capabilities: { tools: m.tools ?? true },
    limit: { context: m.context ?? 128_000, output: 8_192 },
    cost: [
      {
        input: m.free ? 0 : 0.00001,
        output: m.free ? 0 : 0.00002,
        cache: { read: 0, write: 0 },
      },
    ],
  })

  const ctx = {
    provider: {
      list: async () => ({ data: providers.map((p) => ({ ...p, activation: p.activation ?? "enabled" })) }),
    },
    model: {
      list: async () => ({ data: models.map(toModel) }),
    },
    integration: {
      connection: {
        active: async (integrationID: string) =>
          connections.get(integrationID) ? { integrationID, id: `conn-${integrationID}` } : undefined,
        resolve: async () => ({ type: "key", key: "test-key" } as const),
      },
    },
    session: {
      get: async () => ({ model: { providerID: "primary", id: "pro" } }),
      switchModel: async (input: SwitchCall) => {
        switches.push(input)
      },
      synthetic: async (input: { text: string }) => {
        notices.push(input.text)
      },
      hook: async (name: string, handler: (event: any) => any) => {
        hooks[name] = handler
        return { dispose: async () => undefined }
      },
    },
    storage: {
      get: async () => undefined,
      set: async () => undefined,
    },
    event: {
      subscribe: (opts: { signal: AbortSignal }) => {
        const iterable = {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => opts.signal.addEventListener("abort", () => undefined))
          },
        }
        return iterable
      },
    },
    command: {
      transform: async () => ({ dispose: async () => undefined }),
    },
    experimental: {
      generate: {
        text: async (input: { model: ModelRef; prompt: string }) => generateHandler(input),
      },
    },
  } as unknown as EngineContext

  const saved = options.state ?? emptyState()
  const state = hydrateState(saved, options.options ?? {})
  const engine = new FallbackEngine(ctx, state)
  await engine.start()
  // Hooks are registered before timers; stop only the background work for deterministic tests.
  engine.stop()

  return {
    engine,
    state,
    switches,
    notices,
    generateCalls,
    setGenerateHandler: (handler) => {
      generateHandler = handler
    },
    hooks,
    context: ctx,
    setCatalog: (nextProviders, nextModels) => {
      providers = nextProviders
      models = nextModels
    },
    setConnection: (integrationID, connected) => connections.set(integrationID, connected),
    fireEvent: async (type, data) => engine.handleEvent(type, data),
  }
}

export function retryEvent(
  sessionID = "session-1",
  model: ModelRef = { providerID: "primary", id: "pro" },
  error: { status?: number; message: string; type?: string } = { status: 429, message: "rate limit exceeded" },
  attempt = 2,
) {
  return {
    sessionID,
    agent: "build",
    model,
    error,
    attempt,
    decision: { retry: true, delay: 0 },
  }
}

export function markPrimary(h: Harness, sessionID = "session-1", model: ModelRef = { providerID: "primary", id: "pro" }) {
  h.hooks.context?.({ sessionID, agent: "build", model, system: [], messages: [], options: {}, tools: {} })
}
