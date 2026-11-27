import type { ClassifiedFailure, Settings } from "./types"

type RawError = {
  type?: string
  message?: string
  status?: number
  retryAfterMs?: number
  response?: { body?: string }
}

function text(raw: RawError): string {
  return `${raw.type ?? ""} ${raw.message ?? ""} ${raw.response?.body ?? ""}`.toLowerCase()
}

function sanitizeReason(raw: RawError): string {
  const value = `${raw.message ?? raw.type ?? "provider failure"}`
    .replace(/sk-[A-Za-z0-9_-]{10,}/gi, "sk-<redacted>")
    .replace(/bearer\s+[A-Za-z0-9._-]{10,}/gi, "bearer <redacted>")
    .replace(/\s+/g, " ")
    .trim()
  return value.slice(0, 180)
}

const PATTERNS = {
  cancelled: /\b(cancel(led|ed)?|abort(ed)?|interrupted|user stopped|stopped by user)\b/i,
  policy: /\b(content policy|safety (filter|system)|moderation|policy violation|blocked by (policy|safety))\b/i,
  context: /\b(context (length|window|limit)|maximum context|too many tokens|token count exceeds|input is too long|request too long|exceeds the (model|context) limit)\b/i,
  auth: /\b(unauthori[sz]ed|forbidden|invalid api key|authentication (failed|error)|api key (invalid|missing|expired)|token expired|credentials? (invalid|missing|expired)|permission denied|please sign in|not authenticated)\b/i,
  model: /\b(model .{0,40}(not found|unavailable|retired|deprecated|disabled|does not exist)|unknown model|no longer (available|supported)|model .{0,20}removed)\b/i,
  quota: /\b(rate limit|rate-limit|quota|usage limit|exceeded|exhausted|out of (credit|quota|tokens)|insufficient (credit|balance|quota)|free tier|daily limit|hourly limit|monthly limit|request limit|token limit|resource exhausted|billing hard limit|payment required|credit balance|usage cap|limit reached|too many requests)\b/i,
  invalid: /\b(invalid (request|prompt|arguments?)|bad request|malformed|unsupported (parameter|model|feature)|schema validation)\b/i,
  outage: /\b(timeout|timed out|connection (reset|refused|failed)|network|service unavailable|bad gateway|overloaded|temporarily unavailable|internal server error|upstream error)\b/i,
}

const ACCOUNT_WIDE = /\b(account|organization|workspace|billing|subscription|plan|all models|entire account|credit balance|payment required)\b/i
const MODEL_SCOPED = /\b(per model|model rate|this model|model .{0,30}(limit|quota))\b/i

export function classifyFailure(raw: RawError, settings: Settings): ClassifiedFailure {
  const body = text(raw)
  const status = raw.status
  const retryAfterMs =
    typeof raw.retryAfterMs === "number" && Number.isFinite(raw.retryAfterMs) && raw.retryAfterMs >= 0
      ? Math.min(raw.retryAfterMs, 60 * 60_000)
      : undefined
  const reason = sanitizeReason(raw)

  let kind: ClassifiedFailure["kind"] = "unknown"
  if (PATTERNS.cancelled.test(body)) kind = "cancelled"
  else if (PATTERNS.policy.test(body)) kind = "policy"
  else if (PATTERNS.context.test(body)) kind = "context-overflow"
  else if (status === 401 || status === 403 || PATTERNS.auth.test(body)) kind = "auth"
  else if (PATTERNS.model.test(body)) kind = "model-unavailable"
  else if (status === 429 || status === 402 || PATTERNS.quota.test(body)) kind = "quota"
  else if (status === 400 || status === 422 || PATTERNS.invalid.test(body)) kind = "invalid-request"
  else if ((status ?? 0) >= 500 || PATTERNS.outage.test(body)) kind = "provider-outage"

  const fallbackEligible =
    kind === "quota" ||
    kind === "auth" ||
    kind === "model-unavailable" ||
    kind === "provider-outage"
  const accountWide =
    kind === "auth" || status === 402 || (kind === "quota" && ACCOUNT_WIDE.test(body) && !MODEL_SCOPED.test(body))
  const cooldownMs =
    retryAfterMs ??
    (kind === "auth"
      ? settings.cooldown.authMs
      : accountWide
        ? settings.cooldown.providerMs
        : kind === "model-unavailable"
          ? Math.max(settings.cooldown.modelMs, 30 * 60_000)
          : kind === "provider-outage"
            ? Math.min(settings.cooldown.providerMs, 60_000)
            : settings.cooldown.modelMs)

  return {
    kind,
    accountWide,
    retryAfterMs,
    cooldownMs: Math.max(1_000, cooldownMs),
    reason,
    fallbackEligible,
  }
}
