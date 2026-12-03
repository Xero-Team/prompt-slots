import { statSync } from "node:fs"
import { arch, homedir, hostname, release, tmpdir, type as osType } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { effectiveFlags, envValue, type Options } from "./config"
import type { RuntimeSnapshot } from "./providers"

/** One native instruction source, as exposed through `metadata.experimental.instructions`. */
export type Source = { key: string; text: string }

export type NativeEnvironment = {
  cwd?: string
  workspaceRoot?: string
  isGitRepo?: boolean
  platform?: string
  tempDir?: string
}

export type RenderContext = {
  slot: string
  file: string
  now: { iso: string; unix: number; date: string; time: string; weekday: string; human: string }
  env: {
    cwd: string
    workspaceRoot: string
    isGitRepo: boolean
    platform: string
    os: string
    arch: string
    shell: string
    hostname: string
    user: string
    tempDir: string
    timezone: string
    locale: string
    w3mPath: string
    npxPath: string
  }
  model: { id: string; name: string; provider: string; variant: string }
  session: { id: string; agent: string }
  opencode: { version: string; docsUrl: string; configFiles: string; home: string }
  /** Named gates from the `flags` table, read directly by templates. */
  features: Record<string, boolean>
  native: { sources: Source[] }
  project: { directory: string; id?: string }
  /**
   * Read-only SDK projection from `providers.ts`. Add a variable by extending
   * the provider table, not this type or the template signatures.
   */
  runtime: RuntimeSnapshot
  /** Engine input: directories searched for `partials/`. Not a template variable. */
  partialRoots: string[]
}

const FALLBACK_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]

/** Host facts that cannot change while the process runs. */
const OS = { type: osType(), release: release(), arch: arch(), hostname: hostname() }

export function instructionSources(system: ReadonlyArray<{ metadata?: unknown }>): Source[] {
  const out: Source[] = []
  for (const part of system) {
    const metadata = part?.metadata as { experimental?: { instructions?: unknown } } | undefined
    const list = metadata?.experimental?.instructions
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (entry && typeof entry === "object" && typeof (entry as Source).key === "string") {
        out.push({ key: (entry as Source).key, text: String((entry as Source).text ?? "") })
      }
    }
  }
  return out
}

export function readEnvironment(sources: readonly Source[]): NativeEnvironment {
  const text = sources.find((entry) => entry.key === "core/environment")?.text ?? ""
  const pick = (pattern: RegExp): string | undefined => text.match(pattern)?.[1]?.trim()
  // Absent means "not reported", which lets `resolveGitRepo` probe the tree. A
  // present but unreadable line is a real "no": the host said something.
  const git = pick(/Is directory a git repo:\s*(\w+)/)
  return {
    cwd: pick(/Working directory:\s*(.+)/),
    workspaceRoot: pick(/Workspace root folder:\s*(.+)/),
    isGitRepo: git === undefined ? undefined : git.toLowerCase() === "yes",
    platform: pick(/Platform:\s*(\S+)/),
    tempDir: pick(/Prefer\s+(.+?)\s+over/),
  }
}

/**
 * Whether `start` or an ancestor holds a `.git` entry, cached briefly so a
 * `git init` (or a removed checkout) still becomes visible without walking the
 * tree on every `buildContext` call.
 */
const GIT_TTL_MS = 5_000
const MAX_GIT_DIRS = 20
const gitRoots = new Map<string, { at: number; value: boolean }>()

function gitRoot(start: string): boolean {
  const cached = gitRoots.get(start)
  if (cached && Date.now() - cached.at < GIT_TTL_MS) return cached.value

  const value = probeGitRoot(start)
  if (!gitRoots.has(start) && gitRoots.size >= MAX_GIT_DIRS) {
    const oldest = gitRoots.keys().next().value
    if (oldest !== undefined) gitRoots.delete(oldest)
  }
  gitRoots.set(start, { at: Date.now(), value })
  return value
}

function probeGitRoot(start: string): boolean {
  let current = start
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      statSync(join(current, ".git"))
      return true
    } catch {
      // Keep walking.
    }
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
  return false
}

/**
 * The repo status a render should see: the host's answer when it reported one,
 * otherwise a probe of the session directory. Shared by `buildContext` and the
 * section influence signature so cached text matches what the template rendered.
 */
export function resolveGitRepo(directory: string, native: NativeEnvironment): boolean {
  return native.isGitRepo ?? gitRoot(directory)
}

/** Resolved binary paths, keyed by name. `PATH` is stable for a plugin process. */
const binaries = new Map<string, string>()

function resolveBinary(name: string): string {
  const cached = binaries.get(name)
  if (cached !== undefined) return cached

  const dirs = [...(process.env.PATH ?? "").split(delimiter), ...FALLBACK_BIN_DIRS]
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      if (statSync(candidate).isFile()) {
        binaries.set(name, candidate)
        return candidate
      }
    } catch {
      // Not in this directory.
    }
  }
  binaries.set(name, name)
  return name
}

type Clock = { date?: Intl.DateTimeFormat; time?: Intl.DateTimeFormat; weekday?: Intl.DateTimeFormat }

/** Formatters per (timezone, locale); constructing them dominates the stamp cost. */
const MAX_CLOCKS = 8
const clocks = new Map<string, Clock>()

function clockFor(timezone: string, locale: string): Clock {
  const key = `${timezone}\u0000${locale}`
  const cached = clocks.get(key)
  if (cached) return cached

  const safe = (factory: () => Intl.DateTimeFormat): Intl.DateTimeFormat | undefined => {
    try {
      return factory()
    } catch {
      return undefined
    }
  }

  const clock: Clock = {
    date: safe(
      () => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }),
    ),
    time: safe(
      () =>
        new Intl.DateTimeFormat(locale, {
          timeZone: timezone,
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }),
    ),
    weekday: safe(() => new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: "long" })),
  }

  if (clocks.size >= MAX_CLOCKS) {
    const oldest = clocks.keys().next().value
    if (oldest !== undefined) clocks.delete(oldest)
  }
  clocks.set(key, clock)
  return clock
}

export type ContextInput = {
  slot: string
  file: string
  sources: readonly Source[]
  /** Session directory, used when the request carries no environment source. */
  directory?: string
  /** Workspace root and project id, used when the request carries no environment source. */
  project?: { directory: string; id?: string }
  model?: { id: string; providerID: string; variant?: string }
  session?: { id: string; agent: string }
  version: string
  options: Options
  partialRoots: string[]
  /** Read-only SDK projection; an empty object for previews and tests. */
  runtime?: RuntimeSnapshot
  /**
   * Freeze every session-, host-, and time-dependent field to a fixed constant.
   * Immutable sections render with this so their text is byte-identical across
   * sessions; reading a variable from a frozen context is a misclassification
   * the assembler warns about.
   */
  frozen?: boolean
}

/** Fixed stand-ins used by a frozen context. They never reach a real request. */
const FROZEN = {
  cwd: "/frozen",
  workspaceRoot: "/frozen",
  platform: "frozen",
  os: "frozen",
  arch: "frozen",
  shell: "frozen",
  hostname: "frozen",
  user: "frozen",
  tempDir: "/frozen",
  timezone: "UTC",
  locale: "en-US",
  version: "frozen",
  home: "/frozen",
  model: "frozen",
  session: "frozen",
  date: "1970-01-01",
  time: "00:00:00",
  iso: "1970-01-01T00:00:00.000Z",
} as const

/**
 * `Intl` is the only authority on whether a zone or locale tag is usable; both
 * reject unknown values with a `RangeError`. Probing once per distinct value
 * keeps the per-render cost off the hot path.
 */
const MAX_PROBES = 16
const zones = new Map<string, boolean>()
const locales = new Map<string, boolean>()

function probe(cache: Map<string, boolean>, value: string, test: () => void): boolean {
  const cached = cache.get(value)
  if (cached !== undefined) return cached
  let usable = true
  try {
    test()
  } catch {
    usable = false
  }
  if (cache.size >= MAX_PROBES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(value, usable)
  return usable
}

export function isUsableTimeZone(zone: string): boolean {
  return probe(zones, zone, () => {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
  })
}

export function isUsableLocale(locale: string): boolean {
  return probe(locales, locale, () => {
    Intl.getCanonicalLocales(locale)
  })
}

/** The effective time zone a render sees: env override, config, then the host's zone. */
export const timezoneOf = (options: Options): string => {
  const configured = envValue("TIMEZONE") ?? options.timezone
  // `timezone` arrives from JSON: an unusable name would make every `Intl`
  // formatter fall back silently while `now.human` kept printing the bogus
  // zone, so a value that cannot build a formatter loses to the host zone.
  return typeof configured === "string" && configured.trim().length > 0 && isUsableTimeZone(configured)
    ? configured
    : Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** The effective locale a render sees. Same untrusted-JSON rule as `timezoneOf`. */
export const localeOf = (options: Options): string => {
  const configured = options.locale
  return typeof configured === "string" && configured.trim().length > 0 && isUsableLocale(configured)
    ? configured
    : "en-US"
}

export function buildContext(input: ContextInput): RenderContext {
  const frozen = input.frozen === true
  const native = readEnvironment(input.sources)
  const cwd = frozen ? FROZEN.cwd : (native.cwd ?? input.directory ?? process.cwd())
  const workspaceRoot = frozen ? FROZEN.workspaceRoot : (native.workspaceRoot ?? input.project?.directory ?? cwd)
  const timezone = frozen ? FROZEN.timezone : timezoneOf(input.options)
  const locale = frozen ? FROZEN.locale : localeOf(input.options)
  const now = frozen ? new Date(0) : new Date()
  const clock = clockFor(timezone, locale)
  const date = clock.date?.format(now) ?? now.toISOString().slice(0, 10)
  const time = clock.time?.format(now) ?? now.toISOString().slice(11, 19)

  return {
    slot: input.slot,
    file: input.file,
    now: {
      iso: now.toISOString(),
      unix: now.getTime(),
      date,
      time,
      weekday: frozen ? "" : (clock.weekday?.format(now) ?? ""),
      human: frozen ? `${FROZEN.date} ${FROZEN.time} (UTC)` : `${date} ${time} (${timezone})`,
    },
    env: {
      cwd,
      workspaceRoot,
      isGitRepo: frozen ? false : resolveGitRepo(cwd, native),
      platform: frozen ? FROZEN.platform : (native.platform ?? process.platform),
      os: frozen ? FROZEN.os : `${OS.type} ${OS.release}`,
      arch: frozen ? FROZEN.arch : OS.arch,
      shell: frozen ? FROZEN.shell : basename(process.env.SHELL ?? "sh"),
      hostname: frozen ? FROZEN.hostname : OS.hostname,
      user: frozen ? FROZEN.user : (process.env.USER ?? ""),
      tempDir: frozen ? FROZEN.tempDir : (native.tempDir ?? tmpdir()),
      timezone,
      locale,
      w3mPath: frozen ? "w3m" : resolveBinary("w3m"),
      npxPath: frozen ? "npx" : resolveBinary("npx"),
    },
    model: {
      id: frozen ? FROZEN.model : (input.model?.id ?? "unknown"),
      name: frozen ? FROZEN.model : (input.model?.id ?? "unknown"),
      provider: frozen ? FROZEN.model : (input.model?.providerID ?? "unknown"),
      variant: frozen ? "default" : (input.model?.variant ?? "default"),
    },
    session: {
      id: frozen ? FROZEN.session : (input.session?.id ?? "unknown"),
      agent: frozen ? FROZEN.session : (input.session?.agent ?? "unknown"),
    },
    opencode: {
      version: frozen ? FROZEN.version : input.version,
      docsUrl: "https://opencode.ai/v2/docs/",
      configFiles: "opencode.json(c) / .opencode/opencode.json(c)",
      home: frozen ? FROZEN.home : homedir(),
    },
    features: effectiveFlags(input.options),
    native: { sources: frozen ? [] : [...input.sources] },
    project: {
      directory: frozen ? FROZEN.workspaceRoot : (input.project?.directory ?? workspaceRoot),
      id: frozen ? undefined : input.project?.id,
    },
    runtime: frozen ? {} : (input.runtime ?? {}),
    partialRoots: input.partialRoots,
  }
}
