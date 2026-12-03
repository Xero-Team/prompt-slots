import { createHash } from "node:crypto"
import { warn } from "./log"
import type { ModelRef, ToolDefinition, UsageInfo } from "./providers"

/**
 * Prompt-cache break detection, scoped to what a plugin can observe.
 *
 * The plugin records one prefix snapshot per context request: the assembled
 * system text, tool descriptions, model, per-section hashes, and the usage
 * carried by that request. That usage describes the *previous* completed step,
 * so the frames are aligned one step behind the prefix:
 *
 *   frame i     prefix P(i)     usage U(i-1)   (produced by P(i-1))
 *   frame i-1   prefix P(i-1)   usage U(i-2)   (produced by P(i-2))
 *
 * A drop between U(i-2) and U(i-1) therefore belongs to the prefix change
 * P(i-2) → P(i-1), which is the pair (frame i-2, frame i-1). Attributing the
 * drop to (frame i-1, frame i) instead names the *next* change, so this module
 * compares the earlier pair.
 *
 * The plugin cannot see the provider's server-side `cache_control` blocks. It
 * never mutates the request; it only emits diagnostics and returns a structured
 * diagnosis for tests.
 *
 * Compaction legitimately shrinks the cached prefix. Instead of deleting the
 * baseline, `notifyCompaction` remembers the pre-compaction cache read and the
 * next stable step reports how much survived, so a real retention loss is
 * visible rather than silently reset.
 */

export type PrefixFrame = {
  /** The joined immutable + stable system text forming this request's prefix. */
  systemText: string
  /** Tool definitions this request carries, keyed by name. */
  tools: Readonly<Record<string, ToolDefinition>>
  /** Per-section audit hashes, so a change can be named. */
  sectionHashes: Readonly<Record<string, string>>
  model: ModelRef | undefined
  /** Usage of the previous completed step, as carried by this request. */
  usage: UsageInfo | undefined
}

export type BreakAttribution = {
  systemChanged: boolean
  toolsChanged: boolean
  modelChanged: boolean
  changedSections: string[]
  previousModel: string
  newModel: string
}

export type BreakDiagnosis = {
  sessionID: string
  /** Frame whose prefix change is blamed (the request that read less cache). */
  frame: number
  prevCacheRead: number
  cacheRead: number
  tokenDrop: number
  /** Tokens written to the cache on the blamed request. */
  cacheWrite: number
  reason: string
  attribution: BreakAttribution
}

/** How much cache survived a compaction, measured on the first stable step. */
export type CompactionReport = {
  sessionID: string
  before: number
  after: number
  /** `after / before`, clamped to [0, 1]. */
  retained: number
}

/** One request's prefix snapshot and the cache counters it carried. */
type Snapshot = {
  index: number
  hash: string
  toolsHash: string
  model: string
  sections: Readonly<Record<string, string>>
  cacheRead: number | null
  cacheWrite: number | null
}

type CompactionState = {
  /** Cache read observed just before compaction, or null when unknown. */
  before: number | null
  /** Records to skip before measuring: the compaction call's own step comes first. */
  skip: number
}

type SessionState = {
  counter: number
  history: Snapshot[]
  last?: BreakDiagnosis
  compaction?: CompactionState
  lastCompaction?: CompactionReport
}

const MAX_TRACKED_SESSIONS = 10
/** Frames kept per session: the blamed pair plus the two frames before it. */
const MAX_HISTORY = 4
/** Absolute drop (tokens) below which a miss is treated as normal variance. */
export const MIN_CACHE_MISS_TOKENS = 2_000
/** Relative drop (fraction of the previous cache read) required to warn. */
export const CACHE_DROP_RATIO = 0.05

/**
 * Deep copy with object keys sorted, so a schema the host rebuilds with a
 * different property order hashes the same.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

function hash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)) ?? "undefined")
    .digest("hex")
    .slice(0, 16)
}

function modelKey(model: ModelRef | undefined): string {
  if (!model) return "unknown"
  return `${model.providerID}/${model.id}${model.variant ? `:${model.variant}` : ""}`
}

/**
 * The prefix a request actually sends, as one string. It must include every
 * system part — native instruction sources and, in `append` mode, the host's
 * own parts — because changing any of them breaks the provider cache and the
 * diagnosis should say so instead of blaming the server.
 */
export function systemText(parts: ReadonlyArray<{ readonly text: string }>): string {
  return parts.map((part) => part.text).join("\n\n")
}

/**
 * The whole tool definition is part of the request prefix, so the fingerprint
 * covers the input schema too: changing a parameter description breaks the
 * cache just like changing the tool description does.
 */
function toolsKey(tools: Readonly<Record<string, ToolDefinition>>): string {
  return Object.keys(tools)
    .sort()
    .map((name) => `${name}:${hash(tools[name] ?? {})}`)
    .join("|")
}

/** Ids whose text differs, including sections added or removed between frames. */
function changedSections(
  previous: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): string[] {
  const ids = new Set([...Object.keys(previous), ...Object.keys(current)])
  return [...ids].filter((id) => previous[id] !== current[id])
}

function explain(attribution: BreakAttribution): string {
  const parts: string[] = []
  if (attribution.systemChanged) parts.push("system prompt changed")
  if (attribution.toolsChanged) parts.push("tool descriptions changed")
  if (attribution.modelChanged) {
    parts.push(`model changed (${attribution.previousModel} → ${attribution.newModel})`)
  }
  if (attribution.changedSections.length > 0) {
    parts.push(`sections changed: ${attribution.changedSections.join(", ")}`)
  }
  if (parts.length === 0) return "likely server-side or TTL expiry (prompt unchanged)"
  return parts.join(", ")
}

export class CacheBreakDetector {
  private readonly sessions = new Map<string, SessionState>()

  /** Clears all tracked sessions. Used by tests and plugin teardown. */
  reset(): void {
    this.sessions.clear()
  }

  /**
   * Marks a compaction. The cached prefix legitimately shrinks, so the frame
   * history is dropped; the next stable step reports how much cache survived
   * instead of comparing against a pre-compaction baseline.
   */
  notifyCompaction(sessionID: string): void {
    const state = this.sessions.get(sessionID)
    if (!state) return
    const before = state.history[state.history.length - 1]?.cacheRead ?? null
    state.history = []
    state.compaction = { before, skip: 1 }
  }

  /** Most recent diagnosis for a session, if a break was detected. */
  last(sessionID: string): BreakDiagnosis | undefined {
    return this.sessions.get(sessionID)?.last
  }

  /** Most recent post-compaction retention report, if one was measured. */
  lastCompaction(sessionID: string): CompactionReport | undefined {
    return this.sessions.get(sessionID)?.lastCompaction
  }

  private evict(): void {
    while (this.sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
  }

  /**
   * Records one context request and judges the drop against the usage one step
   * earlier, attributing it to the prefix pair that produced it.
   */
  record(sessionID: string, frame: PrefixFrame): BreakDiagnosis | undefined {
    let state = this.sessions.get(sessionID)
    if (!state) {
      this.evict()
      state = { counter: 0, history: [] }
      this.sessions.set(sessionID, state)
    }

    state.counter += 1
    const current: Snapshot = {
      index: state.counter,
      hash: hash(frame.systemText),
      toolsHash: toolsKey(frame.tools),
      model: modelKey(frame.model),
      sections: { ...frame.sectionHashes },
      cacheRead: frame.usage?.cache.read ?? null,
      cacheWrite: frame.usage?.cache.write ?? null,
    }
    state.history.push(current)
    if (state.history.length > MAX_HISTORY) state.history.shift()

    this.measureCompaction(sessionID, state, current)

    // The blamed pair is (i-2, i-1); three frames are the minimum to see it.
    if (state.history.length < 3) return undefined
    // Usage carried by frame i-1 is U(i-2) and by frame i is U(i-1), so the
    // drop between them belongs to the prefix change P(i-2) → P(i-1).
    const blamed = state.history[state.history.length - 2]
    const before = state.history[state.history.length - 3]
    const carrying = state.history[state.history.length - 1]
    if (!blamed || !before || !carrying) return undefined
    if (blamed.cacheRead === null || carrying.cacheRead === null) return undefined

    const tokenDrop = blamed.cacheRead - carrying.cacheRead
    if (carrying.cacheRead >= blamed.cacheRead * (1 - CACHE_DROP_RATIO)) return undefined
    if (tokenDrop < MIN_CACHE_MISS_TOKENS) return undefined

    const attribution: BreakAttribution = {
      systemChanged: before.hash !== blamed.hash,
      toolsChanged: before.toolsHash !== blamed.toolsHash,
      modelChanged: before.model !== blamed.model,
      changedSections: changedSections(before.sections, blamed.sections),
      previousModel: before.model,
      newModel: blamed.model,
    }

    const diagnosis: BreakDiagnosis = {
      sessionID,
      frame: blamed.index,
      prevCacheRead: blamed.cacheRead,
      cacheRead: carrying.cacheRead,
      tokenDrop,
      cacheWrite: blamed.cacheWrite ?? 0,
      reason: explain(attribution),
      attribution,
    }
    state.last = diagnosis
    warn(
      `prompt cache break [session=${sessionID}, frame #${diagnosis.frame}, ` +
        `cache read ${blamed.cacheRead} → ${carrying.cacheRead}, -${tokenDrop}]: ${diagnosis.reason}`,
    )
    return diagnosis
  }

  /**
   * Reports how much cache survived a compaction. The compaction call itself
   * ends one step after `notifyCompaction`, so the first record after it is
   * skipped and the next stable step is compared against the pre-compaction read.
   */
  private measureCompaction(sessionID: string, state: SessionState, current: Snapshot): void {
    const pending = state.compaction
    if (!pending) return
    if (pending.skip > 0) {
      pending.skip -= 1
      return
    }
    state.compaction = undefined
    if (pending.before === null || current.cacheRead === null) return

    const raw = pending.before > 0 ? current.cacheRead / pending.before : 0
    const report: CompactionReport = {
      sessionID,
      before: pending.before,
      after: current.cacheRead,
      retained: Math.round(Math.min(1, Math.max(0, raw)) * 10_000) / 10_000,
    }
    state.lastCompaction = report
    warn(
      `prompt cache after compaction [session=${sessionID}]: ` +
        `${pending.before} → ${current.cacheRead} (${Math.round(report.retained * 100)}% retained)`,
    )
  }
}
