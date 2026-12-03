#!/usr/bin/env bun
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, relative } from "node:path"
import { configDir, dataDir } from "../src/files"

/**
 * Installs the built plugin, and optionally the shipped templates, into
 * OpenCode's configuration directory.
 *
 *   bun scripts/install.ts                        # plugin only
 *   bun scripts/install.ts --templates            # templates only
 *   bun scripts/install.ts --plugin --templates   # both
 *   bun scripts/install.ts --templates --force    # overwrite existing templates
 *
 * Existing template files are left alone unless `--force` is passed: the data
 * directory holds the user's live prompts, not a copy of this repository.
 */

const ROOT = join(import.meta.dir, "..")
const BUILD = join(ROOT, "dist")
const TEMPLATES = join(ROOT, "templates")

const PLUGIN_DIR = process.env.PROMPT_SLOTS_PLUGIN_DIR ?? join(configDir(), "plugins", "prompt-slots")
const DATA_DIR = dataDir()

type Manifest = {
  name: string
  version: string
  exports: Record<string, string>
  peerDependencies?: Record<string, string>
}

function say(scope: string, message: string): void {
  process.stdout.write(`${scope.padEnd(10)}${message}\n`)
}

function fail(message: string): never {
  process.stderr.write(`prompt-slots: ${message}\n`)
  process.exit(1)
}

/** The installed package needs dist and nothing else; dev dependencies stay in the repository. */
function installedManifest(): string {
  const source = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Manifest
  const manifest = {
    name: source.name,
    version: source.version,
    description: "Slot-based prompt injection for OpenCode.",
    type: "module",
    exports: source.exports,
    bin: { "prompt-slots": "./dist/cli.js" },
    // `dist/tui.js` imports `@opencode/plugin/tui`, which the host provides.
    // Without this, a standalone install has an unresolvable import.
    ...(source.peerDependencies ? { peerDependencies: source.peerDependencies } : {}),
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

/** Every built entry the installed manifest points at must exist. */
const ENTRIES = ["index.js", "cli.js", "rpc.js", "tui.js"]

function installPlugin(): void {
  const missing = ENTRIES.filter((name) => !existsSync(join(BUILD, name)))
  if (missing.length > 0) fail(`dist/ is incomplete (${missing.join(", ")}); run \`make build\` first`)

  mkdirSync(PLUGIN_DIR, { recursive: true })
  rmSync(join(PLUGIN_DIR, "dist"), { recursive: true, force: true })
  mkdirSync(join(PLUGIN_DIR, "dist"), { recursive: true })

  for (const name of readdirSync(BUILD)) {
    copyFileSync(join(BUILD, name), join(PLUGIN_DIR, "dist", name))
  }
  for (const name of ["README.md", "LICENSE"]) {
    const source = join(ROOT, name)
    if (existsSync(source)) copyFileSync(source, join(PLUGIN_DIR, name))
  }
  writeFileSync(join(PLUGIN_DIR, "package.json"), installedManifest())

  say("plugin", PLUGIN_DIR)
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path)
    if (entry.isFile()) return [path]
    if (!entry.isSymbolicLink()) return []
    try {
      // Follow a symlinked file, never a symlinked directory: recursion through
      // a link that points back into the tree would not terminate.
      return statSync(path).isDirectory() ? [] : [path]
    } catch {
      return []
    }
  })
}

function installTemplates(force: boolean): void {
  if (!existsSync(TEMPLATES)) fail("templates/ is missing")

  const copied: string[] = []
  const skipped: string[] = []

  for (const source of walk(TEMPLATES)) {
    const name = relative(TEMPLATES, source)
    const target = join(DATA_DIR, name)

    if (existsSync(target) && !force) {
      skipped.push(name)
      continue
    }

    mkdirSync(join(target, ".."), { recursive: true })
    copyFileSync(source, target)
    copied.push(name)
  }

  say("templates", `${DATA_DIR} (${copied.length} copied, ${skipped.length} left alone)`)
  for (const name of copied) say("", `+ ${name}`)
  for (const name of skipped) say("", `= ${name}`)
  if (skipped.length > 0 && !force) say("", "run `make install-templates FORCE=1` to overwrite")
}

const argv = new Set(process.argv.slice(2))
const known = new Set(["--plugin", "--templates", "--force"])
for (const arg of argv) {
  if (!known.has(arg)) fail(`unknown argument: ${arg}`)
}

// Installing templates must not touch an existing plugin install, and vice versa.
const wantsTemplates = argv.has("--templates")
const wantsPlugin = argv.has("--plugin") || !wantsTemplates

if (wantsPlugin) installPlugin()
if (wantsTemplates) installTemplates(argv.has("--force"))

say("done", "the running service picks up new plugin directories; restart it if needed: opencode service restart")
