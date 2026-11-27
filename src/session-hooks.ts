export type HookRegistration = { dispose(): Promise<void> }
export type SessionHook =
  | "context"
  | "retry"
  | "experimental.model.resolve"

export type SessionHooks = {
  hook(name: "context", handler: (event: unknown) => unknown): Promise<HookRegistration>
  hook(name: "retry", handler: (event: unknown) => unknown): Promise<HookRegistration>
  hook(name: "experimental.model.resolve", handler: (event: unknown) => unknown): Promise<HookRegistration>
} & {
  hook(name: SessionHook, handler: (event: never) => unknown): Promise<HookRegistration>
}
