import { Plugin } from "@opencode/plugin"
import { FallbackEngine } from "./engine"
import { hydrateState } from "./settings"
import type { EngineContext } from "./engine"

export default Plugin.define({
  id: "autofallback",
  async setup(ctx) {
    const saved = await ctx.storage.get("state")
    const state = hydrateState(saved, ctx.options)
    const engine = new FallbackEngine(ctx as unknown as EngineContext, state)
    await engine.start()
    return () => engine.stop()
  },
})
