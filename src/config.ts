import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { cacheTier, isCacheTier, validateTier, type CacheTier } from "./cache"
import { CONFIG_FILE, absolute } from "./files"
import { parseSlotName } from "./slots"
import { warn } from "./log"

export type SectionScope = "stable" | "dynamic"

/**
 * Request predicates for a section. Every declared field must hold; an omitted
 * field never blocks. Patterns support a trailing or leading `*` wildcard.
 *
 *   - `tools`  each pattern must match an available tool name
 *   - `paths`  at least one pattern must match a file touched by a recent tool call
 *   - `model`  matches `provider/id` or the bare model id
 *   - `agent`  matches the running agent
 */
export type SectionMatch = {
  tools?: string[]
  paths?: string[]
  model?: string
  agent?: string
}

/**
 * A per-model file override. Variants are tried in order against the request's
 * `provider/id`; the first whose `models` match and whose `exclude` do not wins.
 * A section with no matching variant falls back to its `file`.
 */
export type SectionVariant = {
  models: string[]
  exclude?: string[]
  file: string
}

/**
 * One named, gated piece of the assembled prompt. `id` is stable so a section
 * can be disabled by name; `scope` decides where the text lands (system prefix
 * vs. message tail); `cache` decides how aggressively it may be memoized.
 * `when` names flags that must all be enabled (a `!` prefix inverts one);
 * `match` adds request-level predicates; `variants` swaps the file per model.
 * `priority` decides who leaves first when `budget` is exceeded.
 */
export type SectionSpec = {
  id: string
  file: string
  when?: string[]
  match?: SectionMatch
  scope?: SectionScope
  /** Cache tier; defaults to `stable`. A dynamic scope implies `volatile`. */
  cache?: CacheTier
  /** Required when `cache: "volatile"`: why the section must recompute each turn. */
  reason?: string
  /** Per-model file overrides, first match wins. Immutable sections cannot use them. */
  variants?: SectionVariant[]
  /**
   * Importance when `budget` forces a choice: lower is dropped first. Omitted
   * means `0`, and sections sharing a priority are dropped last-in-config
   * first, so the tail of the list is the cheapest thing to lose. Immutable
   * sections never take part: their text is the cache anchor.
   */
  priority?: number
}

/** A validation problem found in a layered config; reported once, not fatal. */
export type ConfigProblem = { path: string; message: string }

export type Options = {
  /** "replace" swaps the native system instructions for the assembled stable sections; "append" only adds them. */
  mode?: "replace" | "append"
  /** IANA time zone used for the rendered clock. Overridden by OPENCODE_PROMPT_TIMEZONE. */
  timezone?: string
  /** BCP 47 locale used for weekday and clock formatting. */
  locale?: string
  /** Named gates for sections and templates, merged across config layers. */
  flags?: Record<string, boolean>
  /** Ordered, gated prompt sections assembled into the stable and dynamic tiers. */
  sections?: SectionSpec[]
  /** Only keep these native instruction source keys in `replace` mode. */
  keepInstructionKeys?: string[]
  /** Drop these native instruction source keys in addition to the built-in pair. */
  dropInstructionKeys?: string[]
  /** Slot names and section ids to skip, supporting `tool.*` prefixes. */
  disabled?: string[]
  /** Explicit file per slot, resolved against the session directory. */
  slots?: Record<string, string>
  /** Default cache tier applied to prefix sections that do not declare one. */
  cache?: CacheTier
  /** Master switch for cache-break diagnostics. */
  cacheDiagnostics?: boolean
  /**
   * Fail closed on section faults instead of skipping them: a missing file, a
   * render error, or an incoherent tier rejects the model request with a
   * readable `StrictSectionError` rather than silently dropping the section.
   */
  strict?: boolean
  /**
   * Estimated-token ceiling for the system prefix. When the rendered prefix
   * exceeds it, `stable`/`volatile` sections are dropped whole, lowest
   * `priority` first, until the prefix fits. Immutable sections are never
   * dropped, and dynamic sections do not count: they land in the message tail
   * and cannot invalidate the cached prefix. Unset or `0` means no limit.
   */
  budget?: number
}

export const DEFAULT_OPTIONS: Options = {
  mode: "replace",
  locale: "en-US",
  cacheDiagnostics: true,
}

const ENV_NAMES = {
  mode: "MODE",
  timezone: "TIMEZONE",
  locale: "LOCALE",
  flags: "FLAGS",
  cache: "CACHE",
  diagnostics: "CACHE_DIAGNOSTICS",
  strict: "STRICT",
  budget: "BUDGET",
  config: "CONFIG",
} as const

const ENV_PREFIX = "OPENCODE_PROMPT_"

const fileCache = new Map<string, { mtimeMs: number; value: Options }>()

/**
 * How many config files keep a parsed copy. A host serves sessions from many
 * workspaces, and the cache only saves a `stat` plus a `JSON.parse`: dropping
 * the oldest entry is always safe.
 */
const MAX_CACHED_CONFIG_FILES = 64

/** Merges two option layers. `flags` merge by key, `sections` merge by id; everything else is a plain override. */
export function mergeOptions(base: Options, extra: Options): Options {
  // A layer that is not an object contributes nothing: spreading a string or an
  // array would inject numeric keys instead of options. Plugin options and JSON
  // files both arrive typed as objects but are untrusted at runtime.
  if (!isPlainObject(extra)) return { ...base }
  const merged: Options = { ...base, ...extra }
  mergeFlags(merged, base, extra)
  mergeSections(merged, base, extra)
  return merged
}

/**
 * Layers arrive from JSON files and plugin options, so a malformed value must
 * not break the merge: the layer that is not an object is kept as-is and
 * `validateOptions` names it.
 */
function mergeFlags(merged: Options, base: Options, extra: Options): void {
  if (!isPlainObject(base.flags) && !isPlainObject(extra.flags)) return
  merged.flags = {
    ...(isPlainObject(base.flags) ? base.flags : {}),
    ...(isPlainObject(extra.flags) ? extra.flags : {}),
  }
}

function mergeSections(merged: Options, base: Options, extra: Options): void {
  // A layer that does not declare sections leaves the previous layer alone;
  // in particular it must not reset a malformed value that validation reports.
  if (extra.sections === undefined) return
  if (!Array.isArray(extra.sections)) {
    // A malformed layer wins as-is; validation reports it instead of merging.
    merged.sections = extra.sections
    return
  }

  const out = [...(Array.isArray(base.sections) ? base.sections : [])]
  for (const section of Array.isArray(extra.sections) ? extra.sections : []) {
    const at =
      isPlainObject(section) && typeof section.id === "string"
        ? out.findIndex((entry) => isPlainObject(entry) && entry.id === section.id)
        : -1
    if (at >= 0) out[at] = section
    else out.push(section)
  }
  merged.sections = out
}

/** The flag table seen by templates (`features.*`) and section gates (`when`). */
export function effectiveFlags(options: Options): Record<string, boolean> {
  if (!isPlainObject(options.flags)) return {}
  const out: Record<string, boolean> = {}
  for (const [name, value] of Object.entries(options.flags)) {
    if (typeof value === "boolean") out[name] = value
  }
  return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A list of non-empty strings. An empty list is valid: it declares nothing. */
function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0)
}

export function envValue(name: string): string | undefined {
  const value = process.env[`${ENV_PREFIX}${name}`]
  return value !== undefined && value.length > 0 ? value : undefined
}

function readJson(path: string): Options | undefined {
  try {
    const mtimeMs = statSync(path).mtimeMs
    const cached = fileCache.get(path)
    if (cached && cached.mtimeMs === mtimeMs) return cached.value

    const value = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      warn(`${path} is not a JSON object; ignoring it`)
      return undefined
    }
    if (fileCache.size >= MAX_CACHED_CONFIG_FILES && !fileCache.has(path)) {
      const oldest = fileCache.keys().next().value
      if (oldest !== undefined) fileCache.delete(oldest)
    }
    fileCache.set(path, { mtimeMs, value })
    return value
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOENT") warn(`could not read ${path}`, error)
    return undefined
  }
}

function fromEnv(): Options {
  const out: Options = {}
  const mode = envValue(ENV_NAMES.mode)
  if (mode === "append" || mode === "replace") out.mode = mode

  for (const key of ["timezone", "locale"] as const) {
    const value = envValue(ENV_NAMES[key])
    if (value !== undefined) out[key] = value
  }

  const flags = envValue(ENV_NAMES.flags)
  if (flags !== undefined) {
    const parsed: Record<string, boolean> = {}
    for (const entry of flags.split(",")) {
      const trimmed = entry.trim()
      if (trimmed.length === 0) continue
      const off = trimmed.startsWith("!")
      const name = off ? trimmed.slice(1) : trimmed
      if (name.length === 0) continue
      parsed[name] = !off
    }
    out.flags = parsed
  }

  const cache = envValue(ENV_NAMES.cache)
  if (cache !== undefined) {
    if (isCacheTier(cache)) out.cache = cache
    else warn(`OPENCODE_PROMPT_CACHE: unknown tier "${cache}"; ignoring`)
  }

  const diagnostics = envValue(ENV_NAMES.diagnostics)
  if (diagnostics !== undefined) {
    if (diagnostics === "0" || diagnostics.toLowerCase() === "false") out.cacheDiagnostics = false
    else if (diagnostics === "1" || diagnostics.toLowerCase() === "true") out.cacheDiagnostics = true
    else warn(`OPENCODE_PROMPT_CACHE_DIAGNOSTICS: expected 0/1, got "${diagnostics}"; ignoring`)
  }

  const strict = envValue(ENV_NAMES.strict)
  if (strict !== undefined) {
    if (strict === "0" || strict.toLowerCase() === "false") out.strict = false
    else if (strict === "1" || strict.toLowerCase() === "true") out.strict = true
    else warn(`OPENCODE_PROMPT_STRICT: expected 0/1, got "${strict}"; ignoring`)
  }

  const budget = envValue(ENV_NAMES.budget)
  if (budget !== undefined) {
    const parsed = Number(budget)
    if (Number.isFinite(parsed) && parsed > 0) out.budget = Math.round(parsed)
    else warn(`OPENCODE_PROMPT_BUDGET: expected a positive token count, got "${budget}"; ignoring`)
  }
  return out
}

/**
 * Structural validation of the fully merged options. Problems are returned,
 * not thrown: a single malformed section must not take down every request.
 * The caller decides how to report them (dedup through `log.report`).
 *
 * Everything here arrives from JSON files, environment variables, and plugin
 * options, so the checks are runtime checks against `unknown`; the `Options`
 * type only describes the shape after validation.
 */
export function validateOptions(options: Options): ConfigProblem[] {
  const problems: ConfigProblem[] = []
  if (options.mode !== undefined && options.mode !== "replace" && options.mode !== "append") {
    problems.push({ path: "mode", message: `unknown mode ${String(options.mode)}` })
  }
  if (options.cache !== undefined && !isCacheTier(options.cache)) {
    problems.push({ path: "cache", message: `unknown default cache tier ${String(options.cache)}` })
  }
  if (options.budget !== undefined && !isTokenCount(options.budget)) {
    problems.push({
      path: "budget",
      message: `budget must be a non-negative token count, got ${String(options.budget)}`,
    })
  }
  for (const field of ["timezone", "locale"] as const) {
    const value: unknown = options[field]
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
      problems.push({ path: field, message: `${field} must be a non-empty string` })
    }
  }
  for (const field of ["cacheDiagnostics", "strict"] as const) {
    const value: unknown = options[field]
    if (value !== undefined && typeof value !== "boolean") {
      problems.push({ path: field, message: `${field} must be true or false` })
    }
  }

  problems.push(...validateFlags(options.flags))
  const lists = {
    disabled: options.disabled,
    keepInstructionKeys: options.keepInstructionKeys,
    dropInstructionKeys: options.dropInstructionKeys,
  }
  for (const [path, value] of Object.entries(lists)) {
    if (value !== undefined && !isStringList(value)) {
      problems.push({ path, message: `${path} must be an array of non-empty strings` })
    }
  }
  problems.push(...validateSlots(options.slots))

  if (options.sections !== undefined && !Array.isArray(options.sections)) {
    problems.push({ path: "sections", message: "sections must be an array" })
    return problems
  }

  const defaultTier = isCacheTier(options.cache) ? options.cache : "stable"
  const seen = new Set<string>()
  for (const section of options.sections ?? []) {
    if (!isPlainObject(section) || typeof section.id !== "string" || section.id.length === 0) {
      problems.push({ path: "sections", message: "every section needs a non-empty id and file" })
      continue
    }
    if (typeof section.file !== "string" || section.file.trim().length === 0) {
      problems.push({ path: "sections", message: "every section needs a non-empty id and file" })
      continue
    }
    if (seen.has(section.id)) {
      problems.push({ path: `sections.${section.id}`, message: "duplicate id" })
    }
    seen.add(section.id)

    if (section.priority !== undefined && !Number.isFinite(section.priority)) {
      problems.push({
        path: `sections.${section.id}.priority`,
        message: `priority must be a finite number, got ${String(section.priority)}`,
      })
    }
    if (section.when !== undefined && !isStringList(section.when)) {
      problems.push({
        path: `sections.${section.id}.when`,
        message: "when must be an array of non-empty flag names",
      })
    }
    if (section.reason !== undefined && (typeof section.reason !== "string" || !section.reason.trim())) {
      problems.push({ path: `sections.${section.id}.reason`, message: "reason must be a non-empty string" })
    }
    problems.push(...validateMatch(section.id, section.match))
    problems.push(...validateVariants(section, defaultTier))
    const tierProblem = validateTier(section, defaultTier)
    if (tierProblem) problems.push({ path: `sections.${section.id}`, message: tierProblem })
  }
  return problems
}

function validateFlags(value: unknown): ConfigProblem[] {
  if (value === undefined) return []
  if (!isPlainObject(value)) return [{ path: "flags", message: "flags must be an object of booleans" }]
  return Object.entries(value)
    .filter(([, flag]) => typeof flag !== "boolean")
    .map(([name]) => ({ path: `flags.${name}`, message: "flag value must be true or false" }))
}

function validateSlots(value: unknown): ConfigProblem[] {
  if (value === undefined) return []
  if (!isPlainObject(value)) return [{ path: "slots", message: "slots must be an object of slot name to path" }]
  const problems: ConfigProblem[] = []
  for (const [name, path] of Object.entries(value)) {
    // A key the grammar does not recognize binds nothing: `resolveSlot` needs
    // `parseSlotName` to succeed, so a typo would silently never inject.
    if (parseSlotName(name) === undefined) {
      problems.push({ path: `slots.${name}`, message: "not a slot name" })
    }
    if (typeof path !== "string" || path.trim().length === 0) {
      problems.push({ path: `slots.${name}`, message: "slot override must be a non-empty path" })
    }
  }
  return problems
}

/** True for a usable token count: a non-negative finite number. `0` disables the limit. */
export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** Runtime validation of `sections[].variants`, which also arrives from untrusted JSON. */
function validateVariants(section: SectionSpec, defaultTier: CacheTier): ConfigProblem[] {
  const variants = section.variants
  if (variants === undefined) return []
  if (!Array.isArray(variants) || variants.length === 0) {
    return [{ path: `sections.${section.id}.variants`, message: "variants must be a non-empty array" }]
  }
  // The effective tier counts, so a section inheriting `cache: "immutable"` from
  // the top-level default is rejected too: its text would vary per model while
  // it is persisted across sessions.
  if (cacheTier({ ...section, cache: section.cache ?? defaultTier }) === "immutable") {
    return [
      {
        path: `sections.${section.id}.variants`,
        message: "immutable section cannot declare variants: its text would change per model",
      },
    ]
  }

  const out: ConfigProblem[] = []
  variants.forEach((variant, index) => {
    const path = `sections.${section.id}.variants.${index}`
    if (!variant || typeof variant !== "object" || Array.isArray(variant)) {
      out.push({ path, message: "variant must be an object" })
      return
    }
    if (typeof variant.file !== "string" || variant.file.trim().length === 0) {
      out.push({ path, message: "variant needs a non-empty file" })
    }
    if (!isPatternList(variant.models)) {
      out.push({ path, message: "variant needs a non-empty models array of patterns" })
    }
    if (variant.exclude !== undefined && !isPatternList(variant.exclude)) {
      out.push({ path, message: "exclude must be an array of patterns" })
    }
  })
  return out
}

function isPatternList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  )
}

/** Runtime validation of `sections[].match`, which arrives from untrusted JSON. */
const MATCH_FIELDS = new Set(["tools", "paths", "model", "agent"])

function validateMatch(id: string, value: unknown): ConfigProblem[] {
  if (value === undefined) return []
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return [{ path: `sections.${id}.match`, message: "match must be an object" }]
  }

  const out: ConfigProblem[] = []
  const match = value as Record<string, unknown>

  for (const field of Object.keys(match)) {
    if (!MATCH_FIELDS.has(field)) {
      out.push({ path: `sections.${id}.match.${field}`, message: `unknown predicate ${field}` })
    }
  }

  for (const field of ["tools", "paths"] as const) {
    const entry = match[field]
    if (entry === undefined) continue
    const valid = Array.isArray(entry) && entry.every((item) => typeof item === "string" && item.trim().length > 0)
    if (!valid) {
      out.push({ path: `sections.${id}.match.${field}`, message: `${field} must be an array of patterns` })
    }
  }

  for (const field of ["model", "agent"] as const) {
    const entry = match[field]
    if (entry !== undefined && (typeof entry !== "string" || entry.trim().length === 0)) {
      out.push({ path: `sections.${id}.match.${field}`, message: `${field} must be a non-empty pattern` })
    }
  }

  return out
}

export function configPaths(roots: readonly string[]): string[] {
  // Lowest priority first: global data directory, then progressively more
  // specific roots as returned by searchRoots().
  const paths = roots.map((root) => join(root, CONFIG_FILE)).reverse()
  const override = envValue(ENV_NAMES.config)
  if (override) paths.push(absolute(override, process.cwd()))
  return paths
}

/**
 * Layered settings: global config file, project config files, environment
 * variables. Plugin `options` are merged on top by the caller.
 */
export function readOptions(roots: readonly string[]): Options {
  let merged: Options = { ...DEFAULT_OPTIONS }
  for (const path of configPaths(roots)) {
    const value = readJson(path)
    if (value) merged = mergeOptions(merged, value)
  }
  return mergeOptions(merged, fromEnv())
}
