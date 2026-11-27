import type { Candidate, FailureStats, Settings } from "./types"

const STRONG = [
  /opus/i,
  /sonnet/i,
  /gpt-?6/i,
  /gpt-?5/i,
  /gemini.?3/i,
  /gemini.?2\.5.?pro/i,
  /claude/i,
  /qwen3?-(coder|max)/i,
  /deepseek/i,
  /kimi.?k2/i,
  /r1/i,
  /o3/i,
  /glm.?5/i,
  /mimo/i,
]
const MID = [/flash/i, /sonnet/i, /v4/i, /4\.6/i, /mini/i, /coder/i, /instruct/i, /chat/i]
const WEAK = [/\b0\.5b\b/i, /\b1b\b/i, /\b1\.5b\b/i, /\b3b\b/i, /\btiny\b/i, /\bmicro\b/i, /\bnano\b/i]
const FAST = [/flash/i, /fast/i, /turbo/i, /haiku/i, /mini/i, /small/i, /instant/i]
const SLOW = [/opus/i, /thinking/i, /reasoning/i, /max/i, /pro\b/i, /preview/i]

function scoreText(candidate: Candidate): number {
  const label = `${candidate.name} ${candidate.id} ${candidate.family ?? ""}`
  let score = 0.5
  if (STRONG.some((pattern) => pattern.test(label))) score += 0.3
  if (MID.some((pattern) => pattern.test(label))) score += 0.12
  if (WEAK.some((pattern) => pattern.test(label))) score -= 0.32
  return Math.max(0, Math.min(1, score))
}

function scoreSpeed(candidate: Candidate): number {
  const label = `${candidate.name} ${candidate.id}`
  let score = 0.5
  if (FAST.some((pattern) => pattern.test(label))) score += 0.28
  if (SLOW.some((pattern) => pattern.test(label))) score -= 0.18
  const ageDays = candidate.released ? (Date.now() - candidate.released) / 86_400_000 : 180
  if (ageDays >= 0 && ageDays < 90) score += 0.12
  return Math.max(0, Math.min(1, score))
}

function healthScore(stats: FailureStats | undefined): number {
  if (!stats) return 0.72
  const successes = stats.successes + 1.5
  const failures = stats.failures + 1.5
  const rate = successes / (successes + failures)
  const recentPenalty = stats.lastFailureAt && Date.now() - stats.lastFailureAt < 30 * 60_000 ? 0.12 : 0
  return Math.max(0, Math.min(1, rate - recentPenalty))
}

function preferenceScore(candidate: Candidate, settings: Settings): number {
  let score = 0.5
  const providerIndex = settings.preferences.providers.indexOf(candidate.providerID)
  if (providerIndex >= 0) score += Math.max(0.05, 0.3 - providerIndex * 0.06)
  const label = `${candidate.name} ${candidate.id}`
  if (settings.preferences.modelPatterns.some((pattern) => matches(pattern, label))) score += 0.25
  if (settings.preferences.avoidPatterns.some((pattern) => matches(pattern, label))) score -= 0.4
  return Math.max(0, Math.min(1, score))
}

function matches(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern, "i").test(value)
  } catch {
    return value.toLowerCase().includes(pattern.toLowerCase())
  }
}

function contextScore(candidate: Candidate, minContext: number): number {
  return Math.max(0, Math.min(1, Math.log2(Math.max(1, candidate.context) / Math.max(1, minContext)) / 4 + 0.45))
}

export function scoreCandidate(
  candidate: Candidate,
  stats: FailureStats | undefined,
  settings: Settings,
  now = Date.now(),
): number {
  const weights = settings.weights
  const weightSum = Object.values(weights).reduce((sum, value) => sum + (Number(value) || 0), 0) || 1
  const capability = scoreText(candidate)
  const context = contextScore(candidate, settings.minContext)
  const speed = scoreSpeed(candidate)
  const health = healthScore(stats)
  const preference = preferenceScore(candidate, settings)
  const raw =
    ((weights.health || 0) * health +
      (weights.capability || 0) * capability +
      (weights.context || 0) * context +
      (weights.speed || 0) * speed +
      (weights.preference || 0) * preference) /
    weightSum
  const stale = candidate.released && now - candidate.released > 365 * 86_400_000 ? 0.02 : 0
  return Math.max(0, Math.min(1, raw + (candidate.free ? 0.06 : 0) - stale))
}
