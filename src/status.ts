import type { SectionAudit } from "./cache"
import type { Pricing, UsageInfo } from "./providers"

/**
 * Snapshot of what the last assembled request actually contained.
 *
 * The plugin records one of these per session on every context request. The
 * RPC part exposes it to the TUI (a different process); the footer only ever
 * reads this shape, never the assembler's internals.
 */
export type StatusSection = {
  id: string
  tier: string
  scope: string
  chars: number
  tokens: number
  hash: string
  cached: boolean
}

export type StatusCache = {
  read: number
  prompt: number
  hitRatio: number
}

/** USD per million tokens, from the model's pricing tier. */
export type StatusPricing = Pricing

/**
 * Estimated cost of the step whose usage this request carried, in USD.
 *
 * The counters are disjoint, so each one is priced on its own. `output` covers
 * both `output` and `reasoning`: providers bill reasoning tokens at the output
 * rate, and keeping them apart here would understate the total.
 */
export type StatusCost = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

/** The active token ceiling for the system prefix and what the kept prefix weighs. */
export type StatusBudget = {
  limit: number
  used: number
}

export type StatusBreak = {
  frame: number
  tokenDrop: number
  reason: string
}

/** One configured section that did not contribute to the last request. */
export type StatusSkip = {
  id: string
  reason: string
  detail?: string
}

/** Cache retained across the last measured compaction. */
export type StatusCompaction = {
  before: number
  after: number
  retained: number
}

export type SessionStatus = {
  sessionID: string
  directory: string
  mode: string
  sections: StatusSection[]
  /** Sections that were configured but did not contribute, with the reason. */
  skipped?: StatusSkip[]
  /** Estimated tokens of every enabled section. */
  tokens: number
  /** Instruction entries currently published by this plugin. */
  entries: number
  cache?: StatusCache
  cost?: StatusCost
  budget?: StatusBudget
  break?: StatusBreak
  compaction?: StatusCompaction
}

export type StatusInput = {
  sessionID: string
  directory: string
  mode: string
  audits: readonly SectionAudit[]
  skipped?: readonly StatusSkip[]
  entries: number
  usage?: UsageInfo
  /** The carrying model's rates; absent when the model has no published price. */
  pricing?: StatusPricing
  budget?: StatusBudget
  diagnosis?: StatusBreak
  compaction?: StatusCompaction
}

function cacheOf(usage: UsageInfo | undefined): StatusCache | undefined {
  if (!usage) return undefined
  const prompt = usage.input + usage.cache.read
  return {
    read: usage.cache.read,
    prompt,
    // read / (read + input) stays in [0, 1]; read / input can exceed 1.
    hitRatio: prompt > 0 ? Math.round((usage.cache.read / prompt) * 10_000) / 10_000 : 0,
  }
}

/** Six decimals keeps a sub-cent estimate readable without losing small models. */
function usd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function costOf(usage: UsageInfo | undefined, pricing: StatusPricing | undefined): StatusCost | undefined {
  if (!usage || !pricing) return undefined
  const per = (tokens: number, rate: number): number => (tokens / 1_000_000) * rate
  // Reasoning tokens are billed at the output rate by the providers that emit them.
  const input = per(usage.input, pricing.input)
  const output = per(usage.output + usage.reasoning, pricing.output)
  const cacheRead = per(usage.cache.read, pricing.cacheRead)
  const cacheWrite = per(usage.cache.write, pricing.cacheWrite)
  return {
    input: usd(input),
    output: usd(output),
    cacheRead: usd(cacheRead),
    cacheWrite: usd(cacheWrite),
    total: usd(input + output + cacheRead + cacheWrite),
  }
}

export function buildStatus(input: StatusInput): SessionStatus {
  const sections = input.audits.map((audit) => ({
    id: audit.id,
    tier: audit.tier,
    scope: audit.scope,
    chars: audit.chars,
    tokens: audit.tokens,
    hash: audit.hash,
    cached: audit.cached,
  }))
  const cache = cacheOf(input.usage)
  const cost = costOf(input.usage, input.pricing)
  const skipped = (input.skipped ?? []).map((entry) => ({
    id: entry.id,
    reason: entry.reason,
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  }))

  return {
    sessionID: input.sessionID,
    directory: input.directory,
    mode: input.mode,
    sections,
    ...(skipped.length > 0 ? { skipped } : {}),
    tokens: sections.reduce((sum, section) => sum + section.tokens, 0),
    entries: input.entries,
    ...(cache !== undefined ? { cache } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(input.budget !== undefined ? { budget: input.budget } : {}),
    ...(input.diagnosis !== undefined
      ? {
          break: {
            frame: input.diagnosis.frame,
            tokenDrop: input.diagnosis.tokenDrop,
            reason: input.diagnosis.reason,
          },
        }
      : {}),
    ...(input.compaction !== undefined ? { compaction: input.compaction } : {}),
  }
}

/** Status with no recorded request yet, used when the TUI asks too early. */
export function emptyStatus(sessionID: string, directory: string, mode: string): SessionStatus {
  return { sessionID, directory, mode, sections: [], tokens: 0, entries: 0 }
}
