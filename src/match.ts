import { isAbsolute, relative, resolve } from "node:path"
import type { Message } from "@opencode/ai/effect"
import type { SectionMatch } from "./config"
import { globMatch } from "./patterns"

/**
 * Request-side inputs for section predicates.
 *
 * `sections[].match` answers "should this section exist for this request?".
 * The values come from the request itself, never from a cached snapshot:
 *
 *   - `tools`  tool names this request can call
 *   - `model`  `provider/id`
 *   - `agent`  the agent running the request
 *   - `paths`  files touched by recent tool calls, absolute and project-relative
 *
 * Paths are heuristic: tools declare their arguments differently, so this walks
 * the shallow argument object for path-shaped keys. A tool that takes no path
 * argument contributes nothing, and a section gated on `paths` stays off.
 */
export type RequestMatch = {
  tools: string[]
  model?: string
  agent?: string
  paths: string[]
}

const PATH_KEYS = new Set(["filepath", "file_path", "path", "paths", "file", "files", "directory", "dir", "target"])

const MAX_MESSAGES = 40
const MAX_PATHS = 200
const MAX_DEPTH = 3

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function collect(value: unknown, depth: number, out: string[]): void {
  if (depth > MAX_DEPTH || out.length >= MAX_PATHS) return
  if (Array.isArray(value)) {
    for (const entry of value) collect(entry, depth + 1, out)
    return
  }
  if (!isRecord(value)) return

  for (const [key, entry] of Object.entries(value)) {
    const pathKey = PATH_KEYS.has(key.toLowerCase())
    if (typeof entry === "string") {
      if (pathKey) out.push(entry)
      continue
    }
    // Tools that take several paths declare them as an array under one key
    // (`files`, `paths`); the items keep the key's meaning, the array does not.
    if (pathKey && Array.isArray(entry)) {
      for (const item of entry) {
        if (typeof item === "string") out.push(item)
        else collect(item, depth + 1, out)
      }
      continue
    }
    collect(entry, depth + 1, out)
  }
}

/** Absolute and normalized relative forms of one path, or undefined when empty. */
export function pathForms(path: string, base: string): string[] {
  const trimmed = path.trim()
  if (trimmed.length === 0) return []

  const normalized = trimmed.replaceAll("\\", "/")
  if (isAbsolute(normalized)) {
    const rel = relative(base, normalized).replaceAll("\\", "/")
    if (rel.length === 0 || rel.startsWith("..")) return [normalized]
    return [normalized, rel]
  }

  // A tool may pass a path relative to the session directory; both forms are
  // emitted so a pattern written either way still matches.
  return [normalized, resolve(base, normalized).replaceAll("\\", "/")]
}

/**
 * Files touched by the most recent tool calls, newest first. Bounded twice so a
 * long session cannot make predicate evaluation walk the whole transcript.
 */
export function touchedPaths(messages: readonly Message[] | undefined, base: string): string[] {
  if (!messages) return []

  const paths: string[] = []
  const seen = new Set<string>()
  const start = Math.max(0, messages.length - MAX_MESSAGES)

  for (let index = messages.length - 1; index >= start; index -= 1) {
    const message = messages[index]
    if (!message) continue
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const found: string[] = []
      collect(part.input, 0, found)
      for (const path of found) {
        for (const form of pathForms(path, base)) {
          if (seen.has(form)) continue
          seen.add(form)
          paths.push(form)
          if (paths.length >= MAX_PATHS) return paths
        }
      }
    }
  }
  return paths
}

/**
 * Matches a model pattern against `provider/id`, also trying the bare id.
 * Shared by `sections[].match.model` and `sections[].variants`.
 */
export function modelMatches(pattern: string, model: string): boolean {
  const cut = model.indexOf("/")
  const bare = cut >= 0 ? model.slice(cut + 1) : model
  return globMatch(pattern, model) || globMatch(pattern, bare)
}

/**
 * True when every declared condition holds. `tools` requires each pattern to
 * match an available tool; `paths` requires at least one touched path to match
 * at least one pattern. An undeclared field never blocks.
 */
export function matchPass(match: SectionMatch | undefined, request: RequestMatch): boolean {
  if (!match || typeof match !== "object" || Array.isArray(match)) return true

  const tools = patterns(match.tools)
  if (tools.length > 0 && !tools.every((pattern) => request.tools.some((tool) => globMatch(pattern, tool)))) {
    return false
  }

  if (match.model !== undefined) {
    if (typeof match.model !== "string" || request.model === undefined) return false
    if (!modelMatches(match.model, request.model)) return false
  }

  if (match.agent !== undefined) {
    if (typeof match.agent !== "string" || request.agent === undefined) return false
    if (!globMatch(match.agent, request.agent)) return false
  }

  const paths = patterns(match.paths)
  if (paths.length > 0 && !paths.some((pattern) => request.paths.some((path) => globMatch(pattern, path)))) {
    return false
  }

  return true
}

/** String entries of an untrusted pattern list; anything else is ignored. */
function patterns(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}
