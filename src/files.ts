import { createHash } from "node:crypto"
import { readFileSync, readdirSync, statSync } from "node:fs"
import type { Dirent } from "node:fs"
import { homedir } from "node:os"
import { extname, isAbsolute, join, resolve } from "node:path"
import { parseSlotName, type Slot } from "./slots"

/** OpenCode's global configuration directory: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. */
export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg && xdg.length > 0 ? join(xdg, "opencode") : join(homedir(), ".config", "opencode")
}

/** Global home for slot files, partials, and plugin config. */
export function dataDir(): string {
  const override = process.env.PROMPT_SLOTS_DATA_DIR
  if (override) return absolute(override, process.cwd())
  return join(configDir(), "prompt-inject")
}

export const PARTIALS_DIR = "partials"

export const CONFIG_FILE = "prompt.config.json"

/** Project-local home for slot files, relative to a workspace root. */
export const PROJECT_DIR = join(".opencode", "prompt-inject")

/**
 * Recognized extensions, most specific first. A script wins over a rendered
 * template, a template wins over raw text, when one root holds several files
 * for the same slot.
 */
export const EXTENSIONS = [
  "ts",
  "mts",
  "js",
  "mjs",
  "hbs",
  "mustache",
  "liquid",
  "ejs",
  "j2",
  "jinja2",
  "md",
  "txt",
] as const

export type Extension = (typeof EXTENSIONS)[number]

export type SlotFile = { slot: Slot; path: string }

export function extensionOf(path: string): string {
  return extname(path).slice(1).toLowerCase()
}

export function isScript(path: string): boolean {
  const ext = extensionOf(path)
  return ext === "ts" || ext === "mts" || ext === "js" || ext === "mjs"
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function expandHome(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2))
  return path
}

export function absolute(path: string, base: string): string {
  const expanded = expandHome(path)
  return isAbsolute(expanded) ? expanded : resolve(base, expanded)
}

/**
 * Search roots, most specific first: the session directory, the workspace
 * root, then the global data directory.
 */
export function searchRoots(directory?: string, workspaceRoot?: string): string[] {
  const roots: string[] = []
  const push = (root: string | undefined) => {
    if (!root) return
    if (!roots.includes(root)) roots.push(root)
  }

  push(directory ? join(directory, PROJECT_DIR) : undefined)
  push(workspaceRoot ? join(workspaceRoot, PROJECT_DIR) : undefined)
  push(dataDir())
  return roots
}

type RootScan = {
  mtimeMs: number
  slots: Map<string, SlotFile>
  unknown: string[]
}

const scans = new Map<string, RootScan>()
const emptied: RootScan = { mtimeMs: -1, slots: new Map(), unknown: [] }

/**
 * How many root directories keep a cached scan. A long-running process serves
 * sessions from many workspaces, and the cache is only an optimization: a miss
 * costs one `readdir`, so dropping the oldest root is safe.
 */
const MAX_SCANNED_ROOTS = 64

/** One root is flat: every file in it is a slot file, a partial, or ignored. */
function scanRoot(root: string): RootScan {
  let mtimeMs: number
  try {
    mtimeMs = statSync(root).mtimeMs
  } catch {
    return emptied
  }

  const cached = scans.get(root)
  if (cached && cached.mtimeMs === mtimeMs) return cached

  const slots = new Map<string, SlotFile>()
  const chosen = new Map<string, number>()
  const unknown: string[] = []

  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    entries = []
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue

    const ext = extensionOf(entry.name)
    const priority = EXTENSIONS.indexOf(ext as Extension)
    if (priority < 0) continue

    const name = entry.name.slice(0, -(ext.length + 1))
    const slot = parseSlotName(name)
    if (!slot) {
      if (!name.startsWith(".")) unknown.push(entry.name)
      continue
    }

    const previous = chosen.get(name)
    if (previous !== undefined && previous <= priority) continue

    chosen.set(name, priority)
    slots.set(name, { slot, path: join(root, entry.name) })
  }

  const scan: RootScan = { mtimeMs, slots, unknown }
  if (scans.size >= MAX_SCANNED_ROOTS && !scans.has(root)) {
    const oldest = scans.keys().next().value
    if (oldest !== undefined) scans.delete(oldest)
  }
  scans.set(root, scan)
  return scan
}

/** Every slot found under the roots, first root wins for a given slot name. */
export function discoverSlots(roots: readonly string[]): Map<string, SlotFile> {
  const merged = new Map<string, SlotFile>()
  for (const root of roots) {
    for (const [name, file] of scanRoot(root).slots) {
      if (!merged.has(name)) merged.set(name, file)
    }
  }
  return merged
}

/** File names under the roots that look like prompt files but are not slots. */
export function unknownFiles(roots: readonly string[]): { root: string; name: string }[] {
  return roots.flatMap((root) => scanRoot(root).unknown.map((name) => ({ root, name })))
}

/** Resolves one slot, honoring explicit per-slot paths from config. */
export function resolveSlot(
  name: string,
  roots: readonly string[],
  overrides: Record<string, string> | undefined,
  base: string,
): SlotFile | undefined {
  const override = overrides?.[name]
  if (override) {
    const slot = parseSlotName(name)
    return slot ? { slot, path: absolute(override, base) } : undefined
  }
  return discoverSlots(roots).get(name)
}

/**
 * Every slot a request should see, with config `slots` overrides applied.
 * An override may name a slot no root provides: that is how a slot is bound to
 * a file outside the search roots. Iterating the roots alone would silently
 * ignore those bindings, so callers that walk all slots use this instead.
 */
export function effectiveSlots(
  roots: readonly string[],
  overrides: Record<string, string> | undefined,
  base: string,
): Map<string, SlotFile> {
  const merged = discoverSlots(roots)
  if (!overrides || typeof overrides !== "object") return merged

  for (const [name, path] of Object.entries(overrides)) {
    const slot = parseSlotName(name)
    if (!slot || typeof path !== "string" || path.trim().length === 0) continue
    merged.set(name, { slot, path: absolute(path, base) })
  }
  return merged
}

/** Change detector for registry slots, which only re-apply on reload. */
export function slotDigest(files: Iterable<SlotFile>): string {
  const parts: string[] = []
  for (const file of files) {
    parts.push(`${file.slot.name}:${contentDigest(file.path) ?? "missing"}`)
  }
  return parts.sort().join("|")
}

/**
 * SHA-256 of a file's bytes, shortened to 16 hex characters, with a
 * `(mtime, size)` fast path so an unchanged file costs one `stat` per call.
 * Used in section signatures: `mtime` would invalidate the durable cache on a
 * `touch` or an editor's atomic save.
 */
const digests = new Map<string, { mtimeMs: number; size: number; hash: string }>()
const MAX_DIGESTS = 512

export function contentDigest(path: string): string | undefined {
  let stat
  try {
    stat = statSync(path)
  } catch {
    return undefined
  }

  const cached = digests.get(path)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.hash

  try {
    if (digests.size >= MAX_DIGESTS) digests.clear()
    const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16)
    digests.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, hash })
    return hash
  } catch {
    return undefined
  }
}

export function partialRoots(roots: readonly string[]): string[] {
  return roots.map((root) => join(root, PARTIALS_DIR))
}

/**
 * Content digest of every partial under the roots.
 *
 * Memoized section text and registry slots are keyed by the slot file's own
 * content, but a partial is a separate file: editing `partials/header.hbs`
 * changes the rendered text without touching the section that includes it. This
 * digest is part of both signatures so a partial edit invalidates them.
 *
 * The walk is recursive because only Handlebars partials are flat: the Jinja2,
 * Liquid and EJS loaders resolve `sub/name.hbs` under a partial root too, so a
 * nested fragment must invalidate the same way. Depth and file count are
 * bounded; a directory named like a partial yields no hash and is skipped.
 */
const MAX_PARTIAL_DEPTH = 4
const MAX_PARTIAL_FILES = 512

function walkPartials(dir: string, prefix: string, depth: number, out: string[]): void {
  if (depth > MAX_PARTIAL_DEPTH || out.length >= MAX_PARTIAL_FILES) return

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    const path = join(dir, entry.name)
    // A symlink is followed when it resolves to a directory, matching how the
    // template loaders read through links. Depth is bounded, so a cycle stops.
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(path).isDirectory()
      } catch {
        continue
      }
    }
    if (isDir) {
      walkPartials(path, `${prefix}${entry.name}/`, depth + 1, out)
      continue
    }
    // `contentDigest` follows a file symlink and returns undefined for anything
    // it cannot read.
    const hash = contentDigest(path)
    if (hash !== undefined) out.push(`${prefix}${entry.name}:${hash}`)
  }
}

export function partialDigest(roots: readonly string[]): string {
  const parts: string[] = []
  for (const dir of partialRoots(roots)) walkPartials(dir, `${dir}/`, 0, parts)
  return parts.sort().join("|")
}
