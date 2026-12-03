/**
 * Slot grammar.
 *
 * A slot is one place a file's rendered text can be injected. The file name is
 * the slot name plus an extension:
 *
 *   prompt.md                 -> slot "prompt"
 *   tool.read.description.md  -> slot "tool.read.description"
 *
 * Static slots are listed in STATIC_SLOTS. Pattern slots target a registered
 * object by name and are validated per group.
 *
 * The main system prompt is NOT a slot: it is assembled from the named
 * `sections` in the config. The static slots here cover the remaining,
 * independent injection points (user prompt, transient requests).
 */

/** Session hook that carries the slot's event. */
export type HookName = "prompt" | "context" | "compaction" | "generate" | "title"

export type StaticSlot =
  | "prompt"
  | "compaction.system"
  | "compaction.tail"
  | "generate.system"
  | "generate.tail"
  | "title.system"
  | "title.tail"

export type StaticSpec = {
  hook: HookName
  /** Which part of the request the text lands in. */
  target: "system" | "messages" | "prompt"
  /** One-line summary used by the preview command and the README. */
  summary: string
}

export const STATIC_SLOTS: Record<StaticSlot, StaticSpec> = {
  prompt: {
    hook: "prompt",
    target: "prompt",
    summary: "Appended to the user prompt when it is admitted.",
  },
  "compaction.system": {
    hook: "compaction",
    target: "system",
    summary: "System instructions of a compaction request.",
  },
  "compaction.tail": {
    hook: "compaction",
    target: "messages",
    summary: "System message at the end of the transcript being summarized.",
  },
  "generate.system": {
    hook: "generate",
    target: "system",
    summary: "System instructions of a transient generate request.",
  },
  "generate.tail": {
    hook: "generate",
    target: "messages",
    summary: "System message at the end of a transient generate request.",
  },
  "title.system": {
    hook: "title",
    target: "system",
    summary: "System instructions of a title-generation request.",
  },
  "title.tail": {
    hook: "title",
    target: "messages",
    summary: "System message at the end of a title-generation request.",
  },
}

export type PatternGroup = "tool" | "agent" | "skill"

export type PatternField = "description" | "result" | "content" | "parameter"

/** How a tool description or parameter override combines with the host value. */
export type ToolMode = "replace" | "append" | "prepend"

export const PATTERN_FIELDS: Record<PatternGroup, PatternField[]> = {
  tool: ["description", "result"],
  agent: ["description"],
  skill: ["content"],
}

export type Slot =
  | { kind: "static"; name: StaticSlot; spec: StaticSpec }
  /** `entry.<key>` is a session instruction entry, not a request part. */
  | { kind: "entry"; name: string; key: string }
  | {
      kind: "pattern"
      name: string
      group: PatternGroup
      target: string
      field: PatternField
      /** Tool only: defaults to `replace`. */
      mode?: ToolMode
      /** Tool only, with `field: "parameter"`: the input property being overridden. */
      parameter?: string
    }

const STATIC_NAMES = new Set<string>(Object.keys(STATIC_SLOTS))
const GROUPS = new Set<string>(Object.keys(PATTERN_FIELDS))

/** Slash-free key accepted by `session.instructions.entry`. */
const ENTRY_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isGroup(value: string): value is PatternGroup {
  return GROUPS.has(value)
}

function isField(group: PatternGroup, value: string): value is PatternField {
  return PATTERN_FIELDS[group].includes(value as PatternField)
}

function isMode(value: string): value is ToolMode {
  return value === "append" || value === "prepend"
}

/**
 * Resolves a slot name from a file name. Returns undefined for names that are
 * not slots, so unknown files in the directory are ignored instead of injected.
 *
 * Tool slots accept an optional mode suffix and parameter targets:
 *
 *   tool.read.description            replace the description
 *   tool.read.description.append     append a paragraph
 *   tool.read.parameter.filePath     replace one input property's description
 *   tool.read.parameter.filePath.append
 */
export function parseSlotName(name: string): Slot | undefined {
  if (STATIC_NAMES.has(name)) {
    const staticName = name as StaticSlot
    return { kind: "static", name: staticName, spec: STATIC_SLOTS[staticName] }
  }

  const parts = name.split(".")
  const group = parts[0]
  if (!group) return undefined

  if (group === "entry") {
    const key = parts.slice(1).join(".")
    return key.length > 0 && ENTRY_KEY.test(key) ? { kind: "entry", name, key } : undefined
  }

  if (!isGroup(group)) return undefined
  if (parts.length < 3) return undefined

  const tail = parts[parts.length - 1]
  const mode = tail !== undefined && isMode(tail) ? tail : undefined
  const body = mode ? parts.slice(0, -1) : parts
  if (body.length < 3) return undefined

  // `append` / `prepend` only change how a tool description or parameter is
  // combined with the host value. Rejecting the suffix elsewhere keeps a
  // `skill.x.content.append` file from silently *replacing* the content.
  if (mode !== undefined && group !== "tool") return undefined

  const suffix = mode ? { mode } : {}

  // `tool.<target>.parameter.<param>[.mode]` needs a fourth segment, which also
  // keeps a tool literally named "parameter" addressable by its description.
  if (group === "tool" && body.length >= 4 && body[body.length - 2] === "parameter") {
    const parameter = body[body.length - 1]
    const target = body.slice(1, -2).join(".")
    if (!parameter || target.length === 0) return undefined
    return { kind: "pattern", name, group, target, field: "parameter", parameter, ...suffix }
  }

  const field = body[body.length - 1]
  const target = body.slice(1, -1).join(".")
  if (!field || target.length === 0 || !isField(group, field)) return undefined

  return { kind: "pattern", name, group, target, field, ...suffix }
}

/** True when a slot name is turned off by `disabled`, supporting `tool.*` prefixes. */
export function isDisabled(name: string, disabled: readonly string[]): boolean {
  // `disabled` comes from untrusted JSON; an unreadable list disables nothing.
  if (!Array.isArray(disabled)) return false
  for (const entry of disabled) {
    if (typeof entry !== "string") continue
    if (entry === name) return true
    if (entry.endsWith("*") && name.startsWith(entry.slice(0, -1))) return true
  }
  return false
}

/**
 * True when a `disabled` entry can address something: either an exact slot name,
 * or a `*`-suffixed prefix that a slot name can start with. `tool.*` and `entry.*`
 * stay valid even when no root provides such a file yet, because the runtime
 * keeps discovering slots while the process runs.
 */
export function isSlotPattern(entry: string): boolean {
  if (typeof entry !== "string" || entry.length === 0) return false
  if (parseSlotName(entry) !== undefined) return true
  if (!entry.endsWith("*")) return false

  const prefix = entry.slice(0, -1)
  // A bare `*` disables every slot.
  if (prefix.length === 0) return true
  if ([...STATIC_NAMES].some((name) => name.startsWith(prefix))) return true

  // `entry.<key>` is a static-prefixed group; a pattern prefix must name a
  // group the grammar knows, so `ghost.*` is rejected while `tool.re*` is not.
  const [group] = prefix.split(".")
  return group !== undefined && (group === "entry" || isGroup(group))
}
