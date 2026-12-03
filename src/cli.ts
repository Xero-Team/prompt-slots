#!/usr/bin/env bun
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { SectionCache, cacheTier } from "./cache"
import { effectiveFlags, readOptions, validateOptions, type SectionMatch } from "./config"
import {
  buildContext,
  isUsableLocale,
  isUsableTimeZone,
  localeOf,
  readEnvironment,
  resolveGitRepo,
  timezoneOf,
} from "./context"
import { renderFile } from "./content"
import {
  absolute,
  effectiveSlots,
  extensionOf,
  isFile,
  isScript,
  partialRoots,
  resolveSlot,
  searchRoots,
  unknownFiles,
  type SlotFile,
} from "./files"
import { pathForms } from "./match"
import { assembleSections, gatesPass, sectionFile, sectionPath } from "./sections"
import { STATIC_SLOTS, isSlotPattern } from "./slots"

/**
 * Inspects and renders slots and sections without waiting for a model call.
 *
 *   bun run preview                  list resolved slots, flags and sections
 *   bun run preview list
 *   bun run preview sections         render the assembled prompt tiers
 *   bun run preview render prompt
 *
 * The preview has no session, so native instruction sources are empty, scripts
 * receive no plugin context, and runtime.* is an empty object.
 */

type Cli = {
  command: "list" | "render" | "sections" | "doctor"
  slot?: string
  cwd?: string
  model?: string
  agent?: string
  session?: string
  timezone?: string
  locale?: string
  paths: string[]
  tools: string[]
  help?: boolean
}

const HELP = `Usage: prompt-slots [command] [slot] [options]

Commands:
  list                    Show every resolved slot, flag and section (default)
  sections                Render the assembled stable/dynamic prompt tiers
  render <slot>           Render one slot and print the result
  doctor                  Check config and files without rendering; exit 1 on faults

Options:
  --cwd <path>            Session directory to resolve from (default: current)
  --model <provider/id>   Model shown in the template context
  --agent <name>          Agent name shown in the template context
  --session <id>          Session id shown in the template context
  --timezone <zone>       IANA time zone for the rendered clock
  --locale <bcp47>        Locale for weekday and clock formatting
  --path <path>           File touched by a recent tool call (repeatable)
  --tool <name>           Tool available to the request (repeatable)
  -h, --help              Show this help

Examples:
  prompt-slots
  prompt-slots sections
  prompt-slots sections --path src/index.ts --path src/cli.ts
  prompt-slots render prompt --cwd ~/src/app
`

function fail(message: string): never {
  process.stderr.write(`prompt-slots: ${message}\n`)
  process.exit(1)
}

// `prompt-slots list | head` closes stdout early; that is not a failure.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0)
  process.stderr.write(`prompt-slots: stdout failed: ${error.message}\n`)
  process.exit(1)
})

function parseArgs(argv: string[]): Cli {
  const cli: Cli = { command: "list", paths: [], tools: [] }

  const take = (index: number, flag: string): string => {
    const next = argv[index + 1]
    if (!next || next.startsWith("--")) fail(`${flag} needs a value`)
    return next
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    switch (arg) {
      case "list":
        cli.command = "list"
        break
      case "sections":
        cli.command = "sections"
        break
      case "doctor":
        cli.command = "doctor"
        break
      case "render": {
        cli.command = "render"
        const slot = argv[++i]
        // A missing name and a flag in the name position are the same mistake;
        // consuming `--cwd` as a slot would then fail on the flag's value.
        if (!slot || slot.startsWith("--")) fail("render needs a slot name")
        cli.slot = slot
        break
      }
      case "--cwd":
        cli.cwd = take(i, arg)
        i += 1
        break
      case "--model":
        cli.model = take(i, arg)
        i += 1
        break
      case "--agent":
        cli.agent = take(i, arg)
        i += 1
        break
      case "--session":
        cli.session = take(i, arg)
        i += 1
        break
      case "--timezone":
        cli.timezone = take(i, arg)
        i += 1
        break
      case "--locale":
        cli.locale = take(i, arg)
        i += 1
        break
      case "--path":
        cli.paths.push(take(i, arg))
        i += 1
        break
      case "--tool":
        cli.tools.push(take(i, arg))
        i += 1
        break
      case "-h":
      case "--help":
        cli.help = true
        break
      default:
        if (arg === undefined) break
        if (arg.startsWith("--")) fail(`unknown argument: ${arg}`)
        fail(`unknown command: ${arg}`)
    }
  }

  return cli
}

function parseModel(spec: string | undefined): { id: string; providerID: string } | undefined {
  if (!spec) return undefined
  const cut = spec.indexOf("/")
  if (cut <= 0 || cut === spec.length - 1) fail(`--model expects provider/id, got: ${spec}`)
  return { providerID: spec.slice(0, cut), id: spec.slice(cut + 1) }
}

function opencodeVersion(): string {
  const result = spawnSync("opencode", ["--version"], { encoding: "utf8" })
  return result.status === 0 ? result.stdout.trim().replace(/^opencode\s+v?/i, "") : "unknown"
}

function engine(file: SlotFile): string {
  return isScript(file.path) ? "script" : extensionOf(file.path)
}

const cli = parseArgs(process.argv.slice(2))
if (cli.help) {
  process.stdout.write(HELP)
  process.exit(0)
}

// An explicit flag is a request, not untrusted config: a value `Intl` cannot use
// would otherwise silently fall back to the host zone or en-US.
if (cli.timezone !== undefined && !isUsableTimeZone(cli.timezone)) {
  fail(`--timezone expects an IANA zone, got: ${cli.timezone}`)
}
if (cli.locale !== undefined && !isUsableLocale(cli.locale)) {
  fail(`--locale expects a BCP 47 tag, got: ${cli.locale}`)
}

const cwd = resolve(cli.cwd ?? process.cwd())
const roots = searchRoots(cwd)
const options = {
  ...readOptions(roots),
  ...(cli.timezone ? { timezone: cli.timezone } : {}),
  ...(cli.locale ? { locale: cli.locale } : {}),
}

if (cli.timezone) process.env.OPENCODE_PROMPT_TIMEZONE = cli.timezone

// `slots` overrides bind a slot to a file outside the roots; `list` and `doctor`
// must show those bindings instead of reporting the slot as unbound.
const slots = effectiveSlots(roots, options.slots, cwd)
const model = parseModel(cli.model)

/** Request values for `sections[].match`; the preview has no session to ask. */
const previewMatch = {
  tools: cli.tools,
  ...(model ? { model: `${model.providerID}/${model.id}` } : {}),
  ...(cli.agent ? { agent: cli.agent } : {}),
  paths: cli.paths.flatMap((path) => pathForms(path, cwd)),
}

/** The preview context shared by `render` and the `sections` assembler. */
function previewContext(slot: string, file: string, frozen = false) {
  return buildContext({
    slot,
    file,
    sources: [],
    directory: cwd,
    project: { directory: cwd },
    model,
    session: { id: cli.session ?? "ses_preview", agent: cli.agent ?? "build" },
    version: opencodeVersion(),
    options,
    partialRoots: partialRoots(roots),
    runtime: {},
    frozen,
  })
}

/** One-line rendering of a section's request predicates for `list`. */
function describeMatch(match: SectionMatch | undefined): string {
  if (!match || typeof match !== "object" || Array.isArray(match)) return ""
  const list = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item) => typeof item === "string") : []
  const parts: string[] = []
  const tools = list(match.tools)
  if (tools.length > 0) parts.push(`tools=${tools.join("|")}`)
  const paths = list(match.paths)
  if (paths.length > 0) parts.push(`paths=${paths.join("|")}`)
  if (typeof match.model === "string") parts.push(`model=${match.model}`)
  if (typeof match.agent === "string") parts.push(`agent=${match.agent}`)
  return parts.length > 0 ? ` match(${parts.join(",")})` : ""
}

if (cli.command === "list") {
  process.stdout.write("roots (most specific first):\n")
  for (const root of roots) process.stdout.write(`  ${root}\n`)

  process.stdout.write(`\nslots (${slots.size}):\n`)
  if (slots.size === 0) process.stdout.write("  none\n")
  const names = [...slots.keys(), ...Object.keys(STATIC_SLOTS)]
  const width = Math.max(0, ...names.map((name) => name.length))
  for (const [name, file] of slots) {
    process.stdout.write(`  ${name.padEnd(width)}  ${engine(file).padEnd(6)}  ${file.path}\n`)
  }

  const unknown = unknownFiles(roots)
  if (unknown.length > 0) {
    process.stdout.write("\nignored files (not slot names):\n")
    for (const entry of unknown) process.stdout.write(`  ${entry.root}/${entry.name}\n`)
  }

  const unbound = Object.entries(STATIC_SLOTS).filter(([name]) => !slots.has(name))
  if (unbound.length > 0) {
    process.stdout.write("\navailable request slots with no file:\n")
    for (const [name, spec] of unbound) process.stdout.write(`  ${name.padEnd(width)}  ${spec.summary}\n`)
  }

  const flags = effectiveFlags(options)
  process.stdout.write("\nflags:\n")
  const flagNames = Object.keys(flags)
  if (flagNames.length === 0) process.stdout.write("  none\n")
  for (const [name, value] of Object.entries(flags)) {
    process.stdout.write(`  ${name.padEnd(16)} ${value ? "on" : "off"}\n`)
  }

  const sections = Array.isArray(options.sections) ? options.sections : []
  const disabled = Array.isArray(options.disabled) ? options.disabled : []
  process.stdout.write("\nsections (the main prompt; immutable → stable prefix → dynamic tail):\n")
  if (sections.length === 0) process.stdout.write("  none — no prompt will be assembled\n")
  for (const section of sections) {
    if (typeof section !== "object" || section === null) continue
    const id = typeof section.id === "string" ? section.id : "(no id)"
    const file = typeof section.file === "string" ? section.file : "(no file)"
    const gate = gatesPass(section.when, flags) ? "on" : "off"
    const scope = section.scope === "dynamic" ? "dynamic" : "stable"
    const tier = cacheTier({ scope: section.scope, cache: section.cache ?? options.cache })
    const off = disabled.includes(section.id) ? " (disabled)" : ""
    const match = describeMatch(section.match)
    const variants = Array.isArray(section.variants)
      ? section.variants
          .filter((variant) => typeof variant === "object" && variant !== null && Array.isArray(variant.models))
          .map((variant) => `${variant.models.join("|")}→${String(variant.file)}`)
      : []
    const priority = section.priority !== undefined ? ` prio=${section.priority}` : ""
    process.stdout.write(
      `  ${id.padEnd(16)} ${scope.padEnd(8)} ${tier.padEnd(9)} gate=${gate}${match}${off}${priority}  ${file}${variants.length > 0 ? ` variants(${variants.join(", ")})` : ""}\n`,
    )
  }

  const problems = validateOptions(options)
  for (const problem of problems) {
    process.stdout.write(`  ! ${problem.path}: ${problem.message}\n`)
  }

  process.stdout.write(
    `\nmode=${options.mode ?? "replace"} locale=${localeOf(options)}` +
      `${options.budget !== undefined ? ` budget=${options.budget}` : ""}\n`,
  )
  process.exit(0)
}

if (cli.command === "sections") {
  const assembled = await assembleSections({
    options,
    roots,
    base: cwd,
    memo: new SectionCache(),
    match: previewMatch,
    influence: {
      version: opencodeVersion(),
      locale: localeOf(options),
      // Same resolution `buildContext` uses below, so the preview's memo key
      // matches what a real request would compute.
      timezone: timezoneOf(options),
      flags: effectiveFlags(options),
      model: model ? { id: model.id, provider: model.providerID, variant: "default" } : undefined,
      session: { id: cli.session ?? "ses_preview", agent: cli.agent ?? "build" },
      env: { cwd, workspaceRoot: cwd, isGitRepo: resolveGitRepo(cwd, readEnvironment([])) },
    },
    readSource: (path) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        return undefined
      }
    },
    render: (request) => renderFile(request.path, previewContext(request.id, request.path, request.frozen)),
    report: (scope, error) =>
      process.stderr.write(`prompt-slots: ${scope}: ${error instanceof Error ? error.message : String(error)}\n`),
  })

  process.stdout.write("=== immutable (persistent cache) ===\n")
  process.stdout.write(assembled.immutable ? `${assembled.immutable}\n` : "(empty)\n")
  process.stdout.write("\n=== stable (cached prefix) ===\n")
  process.stdout.write(assembled.stable ? `${assembled.stable}\n` : "(empty)\n")
  process.stdout.write("\n=== dynamic (message tail) ===\n")
  process.stdout.write(assembled.dynamic ? `${assembled.dynamic}\n` : "(empty)\n")

  // Per-section audit: which sections actually cost context, and whether the
  // memo was hit. Totals make the prefix's cache profile explicit.
  const total = assembled.audits.reduce((sum, audit) => sum + audit.tokens, 0)
  process.stdout.write("\n=== section audit (estimated tokens) ===\n")
  process.stdout.write(
    `  ${"id".padEnd(18)} ${"tier".padEnd(10)} ${"scope".padEnd(9)} ${"chars".padStart(7)} ${"tokens".padStart(7)} ${"share".padStart(7)}  hash     cached\n`,
  )
  for (const audit of assembled.audits) {
    const share = total > 0 ? `${((audit.tokens / total) * 100).toFixed(1)}%` : "0%"
    process.stdout.write(
      `  ${audit.id.padEnd(18)} ${audit.tier.padEnd(10)} ${audit.scope.padEnd(9)} ` +
        `${String(audit.chars).padStart(7)} ${String(audit.tokens).padStart(7)} ${share.padStart(7)}  ` +
        `${audit.hash}  ${audit.cached ? "yes" : "no"}\n`,
    )
  }
  process.stdout.write(
    `  ${"total".padEnd(18)} ${"".padEnd(10)} ${"".padEnd(9)} ${"".padStart(7)} ${String(total).padStart(7)}\n`,
  )
  if (assembled.budget) {
    const { limit, used } = assembled.budget
    const percent = limit > 0 ? Math.round((used / limit) * 100) : 0
    process.stdout.write(`  budget: ${used} of ${limit} prefix tokens (${percent}%)\n`)
  }

  // Sections that were configured but did not contribute, so an absent section
  // can be explained instead of guessed at.
  if (assembled.skipped.length > 0) {
    process.stdout.write("\n=== skipped ===\n")
    for (const entry of assembled.skipped) {
      const detail = entry.detail !== undefined ? `  ${entry.detail}` : ""
      process.stdout.write(`  ${entry.id.padEnd(18)} ${entry.reason}${detail}\n`)
    }
  }
  process.exit(0)
}

if (cli.command === "doctor") {
  const problems: string[] = []
  const warnings: string[] = []
  const specs = Array.isArray(options.sections) ? options.sections : []
  const overrides =
    typeof options.slots === "object" && options.slots !== null && !Array.isArray(options.slots)
      ? Object.entries(options.slots)
      : []
  // A `slots` override may bind a slot no root provides (`entry.*`, a tool
  // description, ...), so the grammar decides what is a slot name. Requiring a
  // discovered file would reject a binding the runtime happily uses.
  const knownSlots = new Set([...slots.keys(), ...Object.keys(STATIC_SLOTS)])
  const disabledIDs = Array.isArray(options.disabled) ? options.disabled : []
  const sectionIDs = new Set(
    specs.filter((section) => typeof section === "object" && section !== null).map((section) => section.id),
  )
  const modelID = model ? `${model.providerID}/${model.id}` : undefined

  for (const problem of validateOptions(options)) problems.push(`${problem.path}: ${problem.message}`)

  for (const section of specs) {
    if (typeof section !== "object" || section === null) continue
    const id = typeof section.id === "string" ? section.id : "(no id)"
    const file = typeof section.file === "string" ? section.file : ""
    const variants = Array.isArray(section.variants) ? section.variants : []
    const candidates = variants
      .filter((variant) => typeof variant === "object" && variant !== null && typeof variant.file === "string")
      .map((variant) => variant.file)
    if (!candidates.includes(file)) candidates.push(file)
    for (const candidate of candidates) {
      if (sectionPath({ ...section, file: candidate }, roots, cwd) === undefined) {
        problems.push(`sections.${id}: file not found: ${candidate}`)
      }
    }
    // The model-specific file is the one this preview would actually render.
    if (variants.length > 0) {
      if (modelID === undefined) {
        warnings.push(`sections.${id}: variants need --model to pick a file; rendered "${file}"`)
      } else if (sectionFile(section, modelID) === file) {
        warnings.push(`sections.${id}: no variant matches ${modelID}; fell back to "${file}"`)
      }
    }
  }

  for (const [name, path] of overrides) {
    // The grammar is `validateOptions`' job (reported above); here only the
    // filesystem check needs the working directory.
    if (typeof path !== "string" || !isFile(absolute(path, cwd))) {
      problems.push(`slots.${name}: file not found: ${String(path)}`)
    }
  }

  for (const id of disabledIDs) {
    if (typeof id !== "string") continue
    if (sectionIDs.has(id)) continue
    // The grammar decides, not the discovered files: `disabled: ["tool.*"]` is
    // valid before any tool slot exists, and an override-bound slot is a slot.
    if (isSlotPattern(id)) continue
    problems.push(`disabled.${id}: matches no section id and no slot`)
  }

  if ((options.mode ?? "replace") === "replace" && !sectionIDs.has("environment")) {
    warnings.push("mode=replace drops the native environment source; no section provides `environment`")
  }

  // A config value the formatter cannot use falls back silently, so name it:
  // otherwise `now.human` prints the host zone while the config says otherwise.
  if (typeof options.timezone === "string" && options.timezone.trim().length > 0) {
    if (!isUsableTimeZone(options.timezone)) {
      warnings.push(`timezone ${options.timezone}: not a zone Intl accepts; the host zone is used`)
    }
  }
  if (typeof options.locale === "string" && options.locale.trim().length > 0) {
    if (!isUsableLocale(options.locale)) {
      warnings.push(`locale ${options.locale}: not a BCP 47 tag Intl accepts; en-US is used`)
    }
  }

  if (problems.length === 0 && warnings.length === 0) {
    process.stdout.write(`ok: ${knownSlots.size} slots, ${sectionIDs.size} sections, ${roots.length} roots\n`)
    process.exit(0)
  }

  for (const problem of problems) process.stdout.write(`  ! ${problem}\n`)
  for (const warning of warnings) process.stdout.write(`  ~ ${warning}\n`)
  process.stdout.write(`\n${problems.length} problem(s), ${warnings.length} warning(s)\n`)
  process.exit(problems.length > 0 ? 1 : 0)
}

const slotName = cli.slot as string
const file = resolveSlot(slotName, roots, options.slots, cwd)
if (!file) fail(`no file for slot "${slotName}" under:\n  ${roots.join("\n  ")}`)
if (!isFile(file.path)) fail(`slot "${slotName}" resolves to ${file.path}, which is not a file`)

const text = await renderFile(file.path, previewContext(slotName, file.path))
if (text === undefined) {
  process.stderr.write(`prompt-slots: slot "${slotName}" rendered no content\n`)
  process.exit(1)
}

process.stdout.write(text.endsWith("\n") ? text : `${text}\n`)
