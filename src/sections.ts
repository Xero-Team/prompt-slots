import { isAbsolute, join } from "node:path"
import {
  cacheTier,
  influenceSignature,
  isCacheTier,
  sectionAudit,
  validateTier,
  variableExpressions,
  type CacheTier,
  type SectionAudit,
  type SectionCache,
} from "./cache"
import {
  effectiveFlags,
  isTokenCount,
  type Options,
  type SectionScope,
  type SectionSpec,
  type SectionVariant,
} from "./config"
import { absolute, contentDigest, isFile, partialDigest } from "./files"
import { matchPass, modelMatches, type RequestMatch } from "./match"
import { isDisabled } from "./slots"

/**
 * Named, gated prompt sections.
 *
 * A section is one piece of the assembled prompt with a stable `id`. The id is
 * what makes a section addressable: `disabled` can turn one off by name, and a
 * more specific config layer can override it without replacing the whole list.
 *
 * `when` lists gates from the `flags` table. All of them must be enabled; a
 * `!` prefix inverts one. Declaring no `when` means the section is always on.
 *
 * `scope` decides placement: `stable` joins the cached system prefix, `dynamic`
 * lands at the very end of the message history (tail). `cache` decides the
 * memoization tier: `immutable` (session-independent), `stable` (session-keyed),
 * or `volatile` (recomputed every turn, requires a reason). The assembler always
 * emits immutable, then stable, then dynamic, no matter how the list is ordered.
 */

/** One prefix section with its rendered text, for per-segment SystemParts. */
export type SectionSegment = {
  id: string
  text: string
  tier: CacheTier
  hash: string
}

/** A rendered prefix section before the budget decides whether it survives. */
type PrefixRecord = {
  audit: SectionAudit
  text: string
  /** `sections[].priority`; lower is dropped first. */
  priority: number
}

/**
 * Why a configured section did not contribute to this request. The first four
 * are intentional (the config asked for them); the rest are faults.
 */
export type SkipReason =
  "disabled" | "when" | "match" | "budget" | "invalid-tier" | "file-missing" | "render-error" | "empty"

/** True for reasons that mean the config is broken, not that a gate closed. */
export function isFault(reason: SkipReason): boolean {
  return reason !== "disabled" && reason !== "when" && reason !== "match" && reason !== "budget"
}

export type SectionSkip = {
  id: string
  reason: SkipReason
  /** Extra context for faults: the resolved file, the tier problem, the error message. */
  detail?: string
}

/**
 * Thrown by `assembleSections` under `strict: true` for a fault that would
 * otherwise be skipped. The caller rethrows it out of the request hook so the
 * model call fails with a readable cause instead of silently losing a section.
 */
export class StrictSectionError extends Error {
  constructor(
    readonly sectionID: string,
    readonly reason: SkipReason,
    detail: string,
  ) {
    super(`section ${sectionID}: ${detail}`)
    this.name = "StrictSectionError"
  }
}

/** The active token ceiling and what the kept prefix actually weighs. */
export type BudgetReport = {
  limit: number
  used: number
}

export type Assembled = {
  /** Joined immutable + stable text for the system prefix, or undefined. */
  stable?: string
  /** Joined volatile text for the message tail, or undefined. */
  dynamic?: string
  /** Per-section audit: chars, estimated tokens, content hash, cache tier, hit. */
  audits: SectionAudit[]
  /** Sections that were configured but did not contribute, with the reason. */
  skipped: SectionSkip[]
  /** Joined immutable text alone, when at least one immutable section rendered. */
  immutable?: string
  /** Prefix sections in emission order, each carrying its own text. */
  segments: SectionSegment[]
  /** Present only when `budget` is set; `used` is measured after any drop. */
  budget?: BudgetReport
}

/** True when every gate in `when` is satisfied by the flag table. */
export function gatesPass(when: unknown, flags: Record<string, boolean>): boolean {
  if (when === undefined) return true
  // A gate list that cannot be read is not a satisfied condition: fail closed
  // and let `validateOptions` name the malformed section.
  if (!Array.isArray(when)) return false
  if (when.length === 0) return true
  return when.every((gate: unknown) => {
    if (typeof gate !== "string") return false
    const off = gate.startsWith("!")
    const name = off ? gate.slice(1) : gate
    if (name.length === 0) return false
    const value = flags[name] ?? false
    return off ? !value : value
  })
}

/** Resolves a section's file path, most specific root first, then relative to the session directory. */
export function sectionPath(spec: SectionSpec, roots: readonly string[], base: string): string | undefined {
  // `isAbsolute` also catches a Windows drive or UNC path; `~` is expanded by
  // `absolute`. Both skip the roots and resolve against the session directory.
  if (isAbsolute(spec.file) || spec.file.startsWith("~")) {
    const path = absolute(spec.file, base)
    return isFile(path) ? path : undefined
  }
  for (const root of roots) {
    const candidate = join(root, "sections", spec.file)
    if (isFile(candidate)) return candidate
  }
  const fallback = absolute(spec.file, base)
  return isFile(fallback) ? fallback : undefined
}

/** Describes how one section must be rendered. Passed to the caller's `render`. */
export type RenderRequest = {
  path: string
  id: string
  tier: CacheTier
  scope: SectionScope
  /** True when the context must be frozen (immutable tier). */
  frozen: boolean
}

export type AssembleInput = {
  options: Options
  roots: readonly string[]
  base: string
  /** Content-addressed memo shared across requests of the plugin instance. */
  memo: SectionCache
  /** Renders one section. The caller builds the correct (frozen or live) context. */
  render: (request: RenderRequest) => Promise<string | undefined>
  /** Reads a template's source, for immutable misclassification warnings. */
  readSource: (path: string) => string | undefined
  report: (scope: string, error: unknown) => void
  /** Request values for `sections[].match`; absent in previews without a request. */
  match?: RequestMatch
  /** Influence values that change a stable section's rendered text. */
  influence: {
    version: string
    locale: string
    timezone?: string
    flags?: Record<string, boolean>
    model?: { id: string; provider: string; variant: string }
    session?: { id: string; agent: string }
    env?: { cwd: string; workspaceRoot: string; isGitRepo: boolean }
  }
}

/**
 * The file a section renders for this request, honoring `variants`. The first
 * variant whose `models` match and whose `exclude` do not wins; no match falls
 * back to the section's own `file`. Without a request model, the fallback is used.
 * A malformed variant is skipped: `validateOptions` reports it.
 */
export function sectionFile(spec: SectionSpec, model: string | undefined): string {
  const variants = Array.isArray(spec.variants) ? spec.variants : []
  if (variants.length === 0 || model === undefined) return spec.file
  for (const variant of variants) {
    if (!isVariant(variant)) continue
    if (!variant.models.some((pattern) => modelMatches(pattern, model))) continue
    if (Array.isArray(variant.exclude) && variant.exclude.some((pattern) => modelMatches(pattern, model))) continue
    return variant.file
  }
  return spec.file
}

function isVariant(value: unknown): value is SectionVariant {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const variant = value as SectionVariant
  const exclude = variant.exclude
  return (
    typeof variant.file === "string" &&
    variant.file.trim().length > 0 &&
    Array.isArray(variant.models) &&
    variant.models.every((pattern) => typeof pattern === "string") &&
    // A malformed `exclude` would otherwise reach `globMatch` and throw at
    // request time, turning a config typo into a failed model call.
    (exclude === undefined || (Array.isArray(exclude) && exclude.every((pattern) => typeof pattern === "string")))
  )
}

/**
 * True for a section this assembler can render at all: an object with a
 * non-empty string id and file. Every other shape problem is named by
 * `validateOptions`; here a malformed entry is only skipped.
 */
function isSectionSpec(value: unknown): value is SectionSpec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const spec = value as SectionSpec
  return typeof spec.id === "string" && spec.id.length > 0 && typeof spec.file === "string" && spec.file.length > 0
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `sections[].priority` from untrusted JSON; anything but a finite number is the default. */
function priorityOf(spec: SectionSpec): number {
  const value: unknown = spec.priority
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/**
 * Decides which prefix sections must go to fit the token budget.
 *
 * Immutable sections are exempt: their text is shared across sessions, it is
 * the anchor the persistent cache is measured against, and dropping it would
 * cost far more than the tokens it saves. Everyone else is ordered by
 * `priority` ascending and, for equal priorities, by position descending, so a
 * list is pruned by trimming its tail. The decision is a pure function of the
 * rendered sizes, so the same request drops the same sections every turn and
 * the prefix does not oscillate between turns.
 *
 * `used` is reported after the drops, so a caller can show how close the kept
 * prefix sits to the ceiling. A section larger than the whole budget is dropped
 * on its own, and a budget that cannot be met even with every candidate gone
 * simply leaves the immutable anchor in place.
 *
 * `limit` arrives from untrusted JSON. Anything that is not a usable token count
 * disables the budget instead of dropping sections: `used <= {}` is always
 * false, which would otherwise empty the prefix on a config typo.
 */
function applyBudget(
  records: readonly PrefixRecord[],
  limit: unknown,
): { dropped: number[]; used: number; limit: number } | undefined {
  if (!isTokenCount(limit) || limit <= 0) return undefined

  let used = records.reduce((sum, record) => sum + record.audit.tokens, 0)
  if (used <= limit) return { dropped: [], used, limit }

  const candidates = records
    .map((record, index) => ({
      index,
      priority: record.priority,
      tokens: record.audit.tokens,
      tier: record.audit.tier,
    }))
    .filter((candidate) => candidate.tier !== "immutable")
    .sort((a, b) => a.priority - b.priority || b.index - a.index)

  const dropped: number[] = []
  for (const candidate of candidates) {
    if (used <= limit) break
    dropped.push(candidate.index)
    used -= candidate.tokens
  }

  return { dropped: dropped.sort((a, b) => a - b), used, limit }
}

/**
 * Renders the enabled, non-disabled sections and joins them into placement
 * tiers. Every section that does not contribute is recorded in `skipped` with
 * the reason, so a preview can explain an absent section instead of guessing.
 *
 * Immutable and stable sections are memoized by influence signature; volatile
 * sections are always recomputed. Immutable sections additionally must not read
 * variables — a misclassified section is warned about once per file.
 *
 * Faults (`invalid-tier`, `file-missing`, `render-error`) are reported and
 * skipped by default. With `strict: true` they reject the request instead.
 */
export async function assembleSections(input: AssembleInput): Promise<Assembled> {
  const { options, roots, base, memo, render, readSource, report, influence } = input
  const specs = Array.isArray(options.sections) ? options.sections : []
  if (specs.length === 0) return { audits: [], segments: [], skipped: [] }

  const flags = effectiveFlags(options)
  const disabled = options.disabled ?? []
  // A malformed default tier must not leak into the audit as a non-tier string.
  // `validateOptions` names it; the assembler falls back to `stable`.
  const defaultTier = isCacheTier(options.cache) ? options.cache : "stable"
  const request = input.match ?? { tools: [], paths: [] }
  // A partial is a separate file, so it is part of every signature: otherwise
  // editing `partials/x.hbs` leaves memoized text stale.
  const partials = partialDigest(roots)
  const prefix: PrefixRecord[] = []
  const dynamic: string[] = []
  const audits: SectionAudit[] = []
  const skipped: SectionSkip[] = []
  const warnedFiles = new Set<string>()

  const skip = (id: string, reason: SkipReason, detail?: string): void => {
    skipped.push({ id, reason, ...(detail !== undefined ? { detail } : {}) })
  }

  /** Records a fault, reports it once, and fails closed under `strict`. */
  const fault = (id: string, reason: SkipReason, detail: string, cause?: unknown): void => {
    skip(id, reason, detail)
    report(`section ${id}`, cause ?? new Error(detail))
    if (options.strict) throw new StrictSectionError(id, reason, detail)
  }

  for (const spec of specs) {
    // Malformed entries are named by `validateOptions`; here they are only
    // skipped, so one bad section cannot take down the whole request.
    if (!isSectionSpec(spec)) continue
    if (isDisabled(spec.id, disabled)) {
      skip(spec.id, "disabled")
      continue
    }
    if (!gatesPass(spec.when, flags)) {
      skip(spec.id, "when")
      continue
    }
    if (!matchPass(spec.match, request)) {
      skip(spec.id, "match")
      continue
    }

    const problem = validateTier(spec, defaultTier)
    if (problem) {
      fault(spec.id, "invalid-tier", problem)
      continue
    }

    const scope: SectionScope = spec.scope ?? "stable"
    const tier = cacheTier({ ...spec, cache: spec.cache ?? defaultTier })
    const file = sectionFile(spec, request.model)
    const path = sectionPath({ ...spec, file }, roots, base)
    if (!path) {
      fault(spec.id, "file-missing", `file not found: ${file}`)
      continue
    }

    // Immutable text must be session-independent. A variable expression means
    // the section is misclassified; warn once and still render it frozen.
    if (tier === "immutable" && !warnedFiles.has(path)) {
      const source = readSource(path)
      if (source !== undefined && variableExpressions(source).length > 0) {
        warnedFiles.add(path)
        report(
          `section ${spec.id}`,
          new Error("immutable section reads template variables; its text is frozen, use cache: stable instead"),
        )
      }
    }

    const signature = influenceSignature({
      id: spec.id,
      filePath: path,
      fileHash: contentDigest(path) ?? "missing",
      partials,
      flags,
      tier,
      version: influence.version,
      locale: influence.locale,
      timezone: influence.timezone,
      ...(tier === "immutable" ? {} : { model: influence.model, session: influence.session, env: influence.env }),
    })

    let text: string | undefined
    let cached = false
    if (tier !== "volatile" && memo.has(signature)) {
      text = memo.get(signature)
      cached = true
    } else {
      try {
        text = await render({ path, id: spec.id, tier, scope, frozen: tier === "immutable" })
        if (tier !== "volatile") memo.set(signature, text, tier === "immutable")
      } catch (error) {
        fault(spec.id, "render-error", messageOf(error), error)
        continue
      }
    }

    if (text === undefined) {
      skip(spec.id, "empty")
      continue
    }
    const audit = sectionAudit(
      spec.id,
      tier,
      scope,
      text,
      cached,
      typeof spec.reason === "string" ? spec.reason : undefined,
    )
    audits.push(audit)
    if (scope === "dynamic") dynamic.push(text)
    else prefix.push({ audit, text, priority: priorityOf(spec) })
  }

  const budget = applyBudget(prefix, options.budget)
  const dropped = new Set(budget?.dropped ?? [])
  const keptPrefix = prefix.filter((_, index) => !dropped.has(index))
  const droppedAudits = new Set(prefix.filter((_, index) => dropped.has(index)).map((entry) => entry.audit))

  for (const index of budget?.dropped ?? []) {
    const record = prefix[index]
    if (!record) continue
    skip(record.audit.id, "budget", `over budget ${budget?.limit ?? 0} tokens`)
  }

  const segments: SectionSegment[] = keptPrefix.map((entry) => ({
    id: entry.audit.id,
    text: entry.text,
    tier: entry.audit.tier,
    hash: entry.audit.hash,
  }))

  const joined = (parts: string[]): string | undefined => (parts.length > 0 ? parts.join("\n\n").trim() : undefined)
  const immutableTexts = keptPrefix.filter((entry) => entry.audit.tier === "immutable").map((entry) => entry.text)
  const stableTexts = keptPrefix.filter((entry) => entry.audit.tier !== "immutable").map((entry) => entry.text)

  return {
    stable: joined([...immutableTexts, ...stableTexts]),
    dynamic: joined(dynamic),
    immutable: joined(immutableTexts),
    segments,
    audits: audits.filter((audit) => !droppedAudits.has(audit)),
    skipped,
    ...(budget !== undefined ? { budget: { limit: budget.limit, used: budget.used } } : {}),
  }
}
