import { readFileSync, readdirSync, statSync } from "node:fs"
import type { Dirent } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import Handlebars from "handlebars"
import { Environment, FileSystemLoader } from "nunjucks"
import { Liquid } from "liquidjs"
import ejs from "ejs"
import type { RenderContext } from "./context"
import { extensionOf, isScript } from "./files"

export type ScriptResult = string | readonly string[] | { text: string } | null | undefined

export type ScriptFunction = (context: RenderContext) => ScriptResult | Promise<ScriptResult>

const hb = Handlebars.create()

hb.registerHelper("eq", (a: unknown, b: unknown) => a === b)
hb.registerHelper("neq", (a: unknown, b: unknown) => a !== b)
// Array membership, for the setup-time lists (`runtime.tools`) a section branches on.
hb.registerHelper("includes", (list: unknown, value: unknown) => Array.isArray(list) && list.includes(value))
hb.registerHelper("json", (value: unknown) => JSON.stringify(value, null, 2))
hb.registerHelper("lower", (value: unknown) => (typeof value === "string" ? value.toLowerCase() : ""))

type Compiled = { mtimeMs: number; render: ReturnType<typeof hb.compile> }

/**
 * Per-file caches are bounded: a long-running plugin process renders files from
 * every workspace it serves, and an unbounded map would keep all of them alive
 * forever. Evicting is always safe because the key carries the path, which is
 * re-read and re-compiled on the next miss.
 */
const MAX_CACHED_FILES = 512

const compiled = new Map<string, Compiled>()
const texts = new Map<string, { mtimeMs: number; text: string }>()
const scripts = new Map<string, ScriptFunction>()

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_CACHED_FILES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function mtime(path: string): number {
  return statSync(path).mtimeMs
}

function safeMtime(path: string): number {
  try {
    return mtime(path)
  } catch {
    return -1
  }
}

function compileHandlebar(path: string): ReturnType<typeof hb.compile> {
  const mtimeMs = mtime(path)
  const cached = compiled.get(path)
  if (cached && cached.mtimeMs === mtimeMs) return cached.render

  const render = hb.compile(readFileSync(path, "utf8"), { noEscape: true, strict: false })
  remember(compiled, path, { mtimeMs, render })
  return render
}

/**
 * Partials are passed to each render instead of registered on the shared
 * Handlebars instance. The instance is process-wide, so a registered partial
 * would be visible to every concurrent session and a stale one would survive a
 * root change; a per-root-set map keeps each render self-contained.
 */
type PartialSet = { signature: string; partials: Record<string, ReturnType<typeof hb.compile>> }

let partialSet: PartialSet | undefined

/**
 * The partial each root set provides, name -> file. Later roots overwrite
 * earlier ones, so roots are walked least specific first and the most specific
 * root (first in `roots`, as `searchRoots` returns them) owns a shared name.
 */
function desiredPartials(roots: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()

  for (const dir of [...roots].reverse()) {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".hbs")) continue
      const file = join(dir, entry.name)
      // A symlink is followed, but only when it resolves to a file: a link to
      // a directory cannot be compiled as a partial.
      if (!entry.isFile()) {
        if (!entry.isSymbolicLink()) continue
        try {
          if (!statSync(file).isFile()) continue
        } catch {
          continue
        }
      }
      // The stem is the partial name; a file literally named `.hbs` has none.
      const name = entry.name.slice(0, -".hbs".length)
      if (name.length > 0) out.set(name, file)
    }
  }

  return out
}

/**
 * The compiled partials for one root set, rebuilt when the set or an mtime
 * changes. Only the last set is kept: renders are short and the previous map
 * would otherwise pin every partial of every root set ever used.
 */
function partialsFor(roots: readonly string[]): Record<string, ReturnType<typeof hb.compile>> {
  const desired = desiredPartials(roots)
  const signature = [...desired]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, file]) => `${name}:${file}:${safeMtime(file)}`)
    .join("|")
  if (partialSet?.signature === signature) return partialSet.partials

  const partials = Object.create(null) as Record<string, ReturnType<typeof hb.compile>>
  for (const [name, file] of desired) partials[name] = compileHandlebar(file)
  partialSet = { signature, partials }
  return partials
}

let jinja: { signature: string; env: Environment } | undefined

function jinjaEnvironment(context: RenderContext): Environment {
  const signature = context.partialRoots.join("|")
  if (jinja?.signature === signature) return jinja.env

  const loader = new FileSystemLoader(context.partialRoots, { noCache: true })
  const env = new Environment(loader, { autoescape: false, throwOnUndefined: false, noCache: true })
  jinja = { signature, env }
  return env
}

let liquid: { signature: string; engine: Liquid } | undefined

function liquidEngine(context: RenderContext): Liquid {
  const signature = context.partialRoots.join("|")
  if (liquid?.signature === signature) return liquid.engine

  const engine = new Liquid({ root: context.partialRoots, extname: ".hbs", cache: false })
  liquid = { signature, engine }
  return engine
}

async function loadScript(path: string): Promise<ScriptFunction> {
  const cached = scripts.get(path)
  if (cached) return cached

  // Bun caches modules by resolved path, so an edited script needs a process
  // restart to take effect. Text templates reload by mtime.
  const module = (await import(pathToFileURL(path).href)) as {
    default?: unknown
    run?: unknown
    build?: unknown
  }
  const fn = module.default ?? module.run ?? module.build
  if (typeof fn !== "function") {
    throw new Error(`${path} must export a function as its default export`)
  }
  remember(scripts, path, fn as ScriptFunction)
  return fn as ScriptFunction
}

function resolveEjsInclude(name: string, baseDir: string, partialRoots: readonly string[]): string {
  const bases = [baseDir, ...partialRoots]
  const extensions = ["", ".ejs", ".hbs", ".md", ".txt"]
  for (const base of bases) {
    for (const ext of extensions) {
      const candidate = ext && !name.endsWith(ext) ? join(base, `${name}${ext}`) : join(base, name)
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch {
        // Try the next candidate.
      }
    }
  }
  return name
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((part: unknown) => typeof part === "string")
}

function normalize(value: ScriptResult, path: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === "string") return value
  if (isStringArray(value)) return value.filter((part) => part.length > 0).join("\n\n")
  if (typeof value === "object" && "text" in value && typeof value.text === "string") return value.text
  throw new Error(`${path} returned an unsupported value; return a string, string[], { text }, null, or undefined`)
}

function readText(path: string): string {
  const mtimeMs = mtime(path)
  const cached = texts.get(path)
  if (cached && cached.mtimeMs === mtimeMs) return cached.text

  const text = readFileSync(path, "utf8")
  remember(texts, path, { mtimeMs, text })
  return text
}

/**
 * Renders one slot file and returns the text to inject, or undefined when the
 * file produces no content.
 */
export async function renderFile(path: string, context: RenderContext): Promise<string | undefined> {
  const ext = extensionOf(path)

  let text: string | undefined
  if (isScript(path)) {
    text = normalize(await (await loadScript(path))(context), path)
  } else if (ext === "md" || ext === "txt") {
    text = readText(path)
  } else if (ext === "hbs" || ext === "mustache") {
    text = compileHandlebar(path)(context, { partials: partialsFor(context.partialRoots) })
  } else if (ext === "j2" || ext === "jinja2") {
    text = jinjaEnvironment(context).renderString(readText(path), context)
  } else if (ext === "liquid") {
    text = (await liquidEngine(context).parseAndRender(readText(path), context)) as string
  } else if (ext === "ejs") {
    text = ejs.render(readText(path), context, {
      filename: path,
      views: [...context.partialRoots],
      includer: (originalPath: string) => ({
        filename: resolveEjsInclude(originalPath, dirname(path), context.partialRoots),
      }),
    })
  } else {
    throw new Error(`unsupported extension: .${ext}`)
  }

  if (text === undefined) return undefined
  return text.trim().length > 0 ? text : undefined
}
