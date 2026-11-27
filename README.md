# opencode-auto-fallback

**Stop searching for your next available AI model.**

OpenCode switches your session to a verified free model automatically when the
current one runs out of usage — so a quota error ends the detour, not your work.

## The problem

You have several AI providers connected to OpenCode. Mid-task, one model hits its
usage limit. Now you:

1. Open the model picker.
2. Scan every provider for something still available.
3. Pick a model and hope it isn't also exhausted.
4. Repeat when it is.

None of that is the work you wanted to do.

## The solution

`opencode-auto-fallback` watches for the failures that mean "this model is done
for now" — quotas, rate limits, auth failures, retired models, provider outages —
and switches the **same session** to another eligible free model, then lets the
retry continue. Your history, permissions, and working directory stay intact.

Fallback is conservative by default: it only uses models whose free status it can
verify, and it never spends money unless you explicitly opt in.

## Key features

- **Automatic model switching** on quota, rate-limit, auth, model-unavailable,
  and provider-outage failures.
- **Multi-provider fallback** — an account-wide failure cools the whole provider
  and moves you to a different one.
- **Free-model discovery** across your connected providers, refreshed on startup,
  on a timer, and whenever providers or credentials change.
- **Conservative verification** — OpenRouter's live catalog, explicit `free`
  catalog entries, and opt-in trusted providers only.
- **Zero-cost availability probes** that confirm unverified free models in the
  background without touching your session.
- **Cooldown tracking** per model and per provider, persisted across restarts.
- **Configurable preferences** for providers, model patterns, and exclusions.
- **Paid fallback is off by default** and only ever enabled by you.

## How it works

```mermaid
flowchart TD
    A[Model returns an error] --> B{Eligible failure?}
    B -- No --> Z[Stop; surface the error]
    B -- Yes --> C[Classify + cool failing model/provider]
    C --> D{A verified free candidate<br/>available?}
    D -- No --> Y[Stop retry; post a notice]
    D -- Yes --> E[Score candidates:<br/>health, capability, context, speed, preference]
    E --> F[switchModel on the same session]
    F --> G[Retry the request on the new model]
    G --> A
```

In plain English: the `retry` hook classifies the provider error. A quota or
rate-limit cools the failing model; an account-wide quota or auth failure cools
the whole provider. The best remaining verified free model is chosen by a weighted
score, `session.switchModel` is called on the same session, and the retry is
allowed to proceed. Loop protection caps switches per request and keeps cooldowns
in persisted state.

## Quick installation

Install the plugin from GitHub with OpenCode's native plugin manager:

```sh
opencode plugin add github:RezSat/opencode-auto-fallback#main
```

That's it. On the next start (and on a background update check), OpenCode installs
the package and **loads it automatically** — no source changes, no manual
registration. Fallback is active on startup with safe defaults.

To pin a version instead of tracking `main`, use a tag or commit:

```sh
opencode plugin add github:RezSat/opencode-auto-fallback#v1.0.0
```

Installation, loading, and enabling are three different things:

- **Install** — `opencode plugin add` fetches the package.
- **Load** — OpenCode loads it automatically at startup.
- **Enable** — fallback runs by default; use `/fallback off` or the `enabled`
  option to turn it off.

## Usage

A normal session is unchanged until a model fails. When it does, you'll see a
notice and the request continues on another model:

```text
> (working, then the provider returns 429 rate limit)

  OpenCode Auto Fallback
  Switched to opencode/gemini-2.5-flash-free and retried.
```

### Commands

| Command             | What it does                                                        |
| ------------------- | ------------------------------------------------------------------- |
| `/fallback status`  | Show settings, eligible candidates, probe results, and cooldowns.   |
| `/fallback on`      | Enable automatic fallback.                                          |
| `/fallback off`     | Disable automatic fallback.                                         |
| `/fallback refresh` | Rediscover model candidates now.                                    |
| `/fallback probe`   | Run the zero-cost availability probe now.                           |
| `/fallback reset`   | Clear cooldowns, probe results, and failure history.                |

`/fallback status` is the reliable source of truth; notices are best effort.

## Supported providers

Discovery reads whatever providers and models OpenCode exposes, then applies
conservative free-status rules:

- **OpenRouter** — the live `/api/v1/models` catalog must list the exact model ID
  with `:free` and zero pricing in every field.
- **OpenCode / OpenCode Go** — the model must explicitly say `free` and the
  catalog cost must be zero.
- **Other providers** — excluded by default, because OpenCode does not expose
  their per-account billing state. Add a provider to `trustFreeTierProviders` only
  when you know the plan is free, or let a zero-cost background probe confirm a
  specific model.

An authenticated provider does not guarantee available free quota. That is exactly
why verification and cooldowns exist.

## Configuration

Pass options when registering the plugin in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "github:RezSat/opencode-auto-fallback#main",
      "options": {
        "enabled": true,
        "allowPaidFallback": false,
        "maxSwitchesPerRequest": 3,
        "minContext": 32000,
        "providerExclusions": [],
        "trustFreeTierProviders": [],
        "preferences": {
          "providers": ["openrouter"],
          "modelPatterns": ["flash"],
          "avoidPatterns": ["tiny"]
        }
      }
    }
  ]
}
```

Defaults and notable settings:

| Option                       | Default | Meaning                                                   |
| ---------------------------- | ------- | --------------------------------------------------------- |
| `enabled`                    | `true`  | Master switch for fallback.                               |
| `allowPaidFallback`          | `false` | Allow paid models. Off by default — no surprise spend.    |
| `maxSwitchesPerRequest`      | `3`     | Cap on switches per request (loop protection).            |
| `minContext`                 | `32000` | Minimum context window for a candidate.                   |
| `providerExclusions`         | `[]`    | Provider IDs to skip entirely.                            |
| `trustFreeTierProviders`     | `[]`    | Providers whose free tier you trust without a probe.      |
| `probeZeroCostModels`        | `true`  | Background-probe unverified zero-cost models.             |
| `returnToPreferredAfterRecovery` | `false` | Switch back to your preferred model after recovery.   |
| `preferences`                | empty   | Provider order plus model include/avoid regex patterns.   |

Cooldowns (`cooldown.modelMs`, `cooldown.providerMs`, `cooldown.authMs`) and probe
timings are also configurable; see `src/settings.ts` for the full set and bounds.
Options override values set by `/fallback` commands, and settings persist across
restarts.

## Privacy and safety

- **Context is sent to other providers.** Fallback switches providers, so the
  ongoing request is sent to a different company's API under your own credentials.
  If that matters for your data, restrict fallback with `providerExclusions` or
  `preferences.providers`.
- **Credentials stay in OpenCode.** The plugin reads connections through OpenCode's
  integration API and never stores keys. Error reasons are sanitized to redact
  `sk-...` tokens and bearer values before being shown.
- **Network calls are limited to the plugin's job:** reading the OpenRouter model
  catalog for verification and running zero-cost availability probes through
  OpenCode. No telemetry or analytics.
- **Paid safeguards are real but not absolute.** Paid fallback is off by default
  and free status is verified conservatively, but the plugin cannot guarantee a
  provider will never bill you. Review `allowPaidFallback` and your provider plans.

## Compatibility and troubleshooting

- **OpenCode:** tested against 2.3.2 (the version this plugin targets). The
  `@opencode/plugin` dependency is pinned to `2.3.2`.
- **Verify installation:** `opencode plugin list` should show the plugin, and
  `/fallback status` should respond in a session.
- **Nothing happens on failure?** Run `/fallback status`. If there are no eligible
  free candidates, connect a qualifying provider or adjust `trustFreeTierProviders`.
- **Too many switches?** Lower `maxSwitchesPerRequest`, or tighten `preferences`.
- **Disable / uninstall:**
  - Temporarily: `/fallback off`.
  - Permanently: `opencode plugin remove opencode-auto-fallback`.

See [docs/tradeoffs.md](docs/tradeoffs.md) and the source comments for the full
set of tradeoffs: built-in attempt limits still apply, a probe confirms
availability (not a free plan), and free status can be conservative.

## Contributing

Issues, bug reports, and pull requests are welcome. See
[CONTRIBUTING.md](CONTRIBUTING.md) for how to report a problem and run the tests.

## License and acknowledgments

[MIT](LICENSE). Built for [OpenCode](https://opencode.ai) and its
[plugin system](https://opencode.ai/docs/plugins/).