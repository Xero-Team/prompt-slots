import { createHash } from "node:crypto"

/**
 * Cache tiers for a named prompt section, ordered from most cacheable to least.
 *
 * The tier is a property of the section, not of the request. It decides which
 * render context the section may see and whether its rendered text is memoized.
 * This replaces the old convention ("stable sections should not read dynamic
 * variables") with something the assembler enforces by construction.
 *
 *  - `immutable`: identical across sessions. Rendered with a frozen context,
 *    so its text is constant regardless of cwd/model/session/time. Memoized by
 *    file content + feature flags only. This is the true "global cache" tier.
 *  - `stable`: constant for one session but session-specific (cwd, model,
 *    flags, agent). Memoized per influence signature; changes to that
 *    signature (file edit, flag flip, model switch, new session) recompute it.
 *  - `volatile`: recomputed every turn with the full per-request snapshot. It
 *    starts a cache-break risk, so it requires an explicit `reason`.
 *
 * `scope` still decides placement: `stable` joins the system prefix, `dynamic`
 * lands at the end of the message history and therefore implies `volatile`.
 */
export type CacheTier = "immutable" | "stable" | "volatile"

export const CACHE_TIERS: readonly CacheTier[] = ["immutable", "stable", "volatile"]

export function isCacheTier(value: unknown): value is CacheTier {
  return typeof value === "string" && (CACHE_TIERS as readonly string[]).includes(value)
}

/** Resolves a section's cache tier. A dynamic scope is always volatile. */
export function cacheTier(section: { scope?: "stable" | "dynamic"; cache?: CacheTier }): CacheTier {
  if (section.scope === "dynamic") return "volatile"
  return section.cache ?? "stable"
}

/**
 * Validates one section's tier declaration. Returns a human-readable problem,
 * or undefined when the declaration is coherent. A `cache` field on a dynamic
 * section is a contradiction; a volatile prefix section must explain itself.
 * `defaultTier` is the config-level fallback used when the section omits
 * `cache`, so a default of `volatile` still requires a reason.
 */
export function validateTier(
  section: { id: string; scope?: "stable" | "dynamic"; cache?: CacheTier; reason?: string },
  defaultTier: CacheTier = "stable",
): string | undefined {
  // `scope` arrives from untrusted JSON. An unknown value must be rejected here
  // rather than coerced to `stable`, because the audit and the status snapshot
  // carry it as a typed union.
  const scope: unknown = section.scope
  if (scope !== undefined && scope !== "stable" && scope !== "dynamic") {
    const shown = typeof scope === "string" ? scope : JSON.stringify(scope)
    return `section ${section.id}: unknown scope ${shown}`
  }
  if (section.scope === "dynamic") {
    if (section.cache !== undefined && section.cache !== "volatile") {
      return `section ${section.id}: scope dynamic implies cache volatile, got ${section.cache}`
    }
    return undefined
  }
  if (section.cache !== undefined && !isCacheTier(section.cache)) {
    return `section ${section.id}: unknown cache tier ${String(section.cache)}`
  }
  const tier = section.cache ?? defaultTier
  if (tier === "volatile" && !(section.reason ?? "").trim()) {
    return `section ${section.id}: volatile cache requires a reason`
  }
  return undefined
}

/**
 * Variable expressions in a template body, ignoring Handlebars comments.
 * An immutable section is rendered with a frozen context, so reading a
 * variable is not a cache hazard but a sign the section is misclassified;
 * the assembler warns when this list is non-empty.
 */
export function variableExpressions(source: string): string[] {
  const withoutComments = source.replace(/\{\{~?!--[\s\S]*?--~?\}\}/g, "").replace(/\{\{~![\s\S]*?~?\}\}/g, "")
  const found = withoutComments.match(/\{\{[^}]*\}\}|\{%[^%]*%\}/g) ?? []
  // Handlebars block helpers, partials and `{{else}}` are control flow, not
  // interpolations. `~` is whitespace control, so `{{~#if a}}` is the same
  // statement as `{{#if a}}`.
  return found.filter((expression) => !/^\{\{~?(?:[#/!>^]|else\b)/.test(expression))
}

/** Stable, content-addressed digest of anything that can change rendered text. */
export function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value) ?? "undefined")
    .digest("hex")
    .slice(0, 16)
}

/**
 * Influence signature for a section's rendered text. A change here invalidates
 * the memoized result. `now.*` is deliberately excluded: stable sections must
 * not read wall-clock values, and memoization freezes the first render anyway.
 */
export function influenceSignature(input: {
  readonly id: string
  readonly filePath: string
  readonly fileHash: string
  /** Digest of every partial under the roots; a partial edit changes the text too. */
  readonly partials?: string
  readonly flags: Readonly<Record<string, boolean>>
  readonly tier: CacheTier
  readonly version: string
  readonly locale: string
  /** Effective time zone; frozen for immutable sections, so excluded there. */
  readonly timezone?: string
  readonly model?: { id: string; provider: string; variant: string }
  readonly session?: { id: string; agent: string }
  readonly env?: { cwd: string; workspaceRoot: string; isGitRepo: boolean }
}): string {
  // Immutable text must be session-independent, so session/model/env/timezone
  // are not part of its signature. Stable text is keyed by all of them.
  const scoped =
    input.tier === "immutable"
      ? {}
      : { model: input.model, session: input.session, env: input.env, timezone: input.timezone }
  return digest({
    id: input.id,
    filePath: input.filePath,
    fileHash: input.fileHash,
    partials: input.partials,
    flags: input.flags,
    tier: input.tier,
    version: input.version,
    locale: input.locale,
    ...scoped,
  })
}

/**
 * A content-addressed memo for rendered section text. Keyed by influence
 * signature, so a file edit, flag flip, model switch, or new session produces
 * fresh text without an explicit cache clear. Volatile sections are never
 * stored here. The entry count is bounded so a long-running service that edits
 * templates repeatedly cannot grow the map without limit.
 */
const MAX_MEMO_ENTRIES = 256

/** Optional durable backing for the `immutable` tier. */
export type SectionCacheHooks = {
  /** Entries preloaded from storage, keyed by influence signature. */
  initial?: Iterable<readonly [string, string]>
  /** Persists one immutable entry after a fresh render. */
  persist?: (key: string, value: string) => void
  /** Drops one persisted entry after it is evicted from memory. */
  forget?: (key: string) => void
}

type MemoEntry = { value: string | undefined; durable: boolean }

export class SectionCache {
  private readonly entries = new Map<string, MemoEntry>()
  private readonly persist?: (key: string, value: string) => void
  private readonly forget?: (key: string) => void

  constructor(hooks: SectionCacheHooks = {}) {
    this.persist = hooks.persist
    this.forget = hooks.forget
    for (const [key, value] of hooks.initial ?? []) {
      this.entries.set(key, { value, durable: true })
    }
  }

  get size(): number {
    return this.entries.size
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  get(key: string): string | undefined {
    return this.entries.get(key)?.value
  }

  /**
   * Stores rendered text. `durable` is only set for the immutable tier: that
   * text is session-independent by construction, so it stays valid across
   * restarts. Stable text is session-keyed and stays in memory only.
   */
  set(key: string, value: string | undefined, durable = false): void {
    const previous = this.entries.get(key)
    if (!previous && this.entries.size >= MAX_MEMO_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) {
        const entry = this.entries.get(oldest)
        this.entries.delete(oldest)
        if (entry?.durable) this.forget?.(oldest)
      }
    }

    const keep = durable && value !== undefined
    this.entries.set(key, { value, durable: keep || (previous?.durable ?? false) })
    if (keep) this.persist?.(key, value)
  }

  /** Drops in-memory text. Durable entries are kept; storage still holds them. */
  clear(): void {
    for (const [key, entry] of this.entries) {
      if (!entry.durable) this.entries.delete(key)
    }
  }
}

/** Per-section audit record emitted by the assembler. */
export type SectionAudit = {
  id: string
  tier: CacheTier
  scope: "stable" | "dynamic"
  chars: number
  /** Rough token estimate: ~4 characters per token. */
  tokens: number
  hash: string
  /** True when the text came from the memo instead of a fresh render. */
  cached: boolean
  reason?: string
}

export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

export function sectionAudit(
  id: string,
  tier: CacheTier,
  scope: "stable" | "dynamic",
  text: string,
  cached: boolean,
  reason?: string,
): SectionAudit {
  const chars = text.length
  return {
    id,
    tier,
    scope,
    chars,
    tokens: estimateTokens(chars),
    hash: digest(text),
    cached,
    ...(reason !== undefined ? { reason } : {}),
  }
}
