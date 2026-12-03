import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { SectionCache, cacheTier, variableExpressions } from "../src/cache"
import { DEFAULT_OPTIONS, effectiveFlags, validateOptions, type Options } from "../src/config"
import { renderFile } from "../src/content"
import { extensionOf } from "../src/files"
import { assembleSections, gatesPass, sectionPath } from "../src/sections"
import { context } from "./helpers"

/**
 * The shipped sections are the main prompt, so they are rendered here the same
 * way the plugin renders them: one broken variable name must fail a test
 * instead of a model request.
 */

const TEMPLATES = join(import.meta.dir, "..", "templates")
const SECTIONS = join(TEMPLATES, "sections")

function sectionFiles(): string[] {
  return readdirSync(SECTIONS)
    .filter((name) => statSync(join(SECTIONS, name)).isFile())
    .filter((name) => name.endsWith(".hbs"))
}

const CONFIG: Options = JSON.parse(readFileSync(join(TEMPLATES, "prompt.config.json"), "utf8")) as Options

/** Renders a section through the real engine with the shipped config's options. */
function renderSection(path: string): Promise<string | undefined> {
  return renderFile(path, context())
}

async function assemble(options: Options) {
  return assembleSections({
    options,
    roots: [TEMPLATES],
    base: TEMPLATES,
    memo: new SectionCache(),
    influence: {
      version: "0.0.0",
      locale: "en-US",
      flags: options.flags,
      model: { id: "test-model", provider: "test", variant: "default" },
      session: { id: "ses_test", agent: "build" },
      env: { cwd: TEMPLATES, workspaceRoot: TEMPLATES, isGitRepo: false },
    },
    readSource: (path) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        return undefined
      }
    },
    render: async (request) =>
      renderFile(request.path, {
        ...context(),
        slot: request.id,
        file: request.path,
      }),
    report: () => undefined,
  })
}

describe("shipped sections", () => {
  test("the config only sets known keys with valid values", () => {
    // `flags`, `sections`, `cache` have no built-in default (they are optional
    // layers), but they are real option keys, so they are allowed in the config.
    const known = new Set([...Object.keys(DEFAULT_OPTIONS), "flags", "sections", "cache"])
    for (const key of Object.keys(CONFIG)) {
      expect(known.has(key)).toBe(true)
    }
    expect(["replace", "append"]).toContain(CONFIG.mode ?? "replace")
    // Every section tier declaration is coherent (volatile needs a reason, etc.).
    expect(validateOptions(CONFIG)).toEqual([])
  })

  test("every declared section resolves to a real file with a unique id", () => {
    const sections = CONFIG.sections ?? []
    expect(sections.length).toBeGreaterThan(0)
    const ids = sections.map((section) => section.id)
    expect(new Set(ids).size).toBe(ids.length)

    for (const section of sections) {
      const path = sectionPath(section, [TEMPLATES], TEMPLATES)
      expect(path).toBeDefined()
      expect(extensionOf(section.file)).toBe("hbs")
    }
  })

  test("stable sections come before the single dynamic section", () => {
    const sections = CONFIG.sections ?? []
    const firstDynamic = sections.findIndex((section) => section.scope === "dynamic")
    expect(firstDynamic).toBeGreaterThan(0)
    for (const section of sections.slice(firstDynamic + 1)) {
      expect(section.scope).not.toBe("stable")
    }
  })

  test("every section renders on its own and leaves no template syntax behind", async () => {
    for (const file of sectionFiles()) {
      const text = await renderSection(join(SECTIONS, file))
      expect(text).toBeDefined()
      expect(text).not.toContain("{{")
    }
  })

  test("the assembled prompt carries the core sections and the dynamic runtime tier", async () => {
    const assembled = await assemble(CONFIG)
    expect(assembled.stable).toContain("You are a coding agent")
    expect(assembled.stable).toContain("<environment>")
    expect(assembled.stable).toContain("## Safety and destructive actions")
    expect(assembled.stable).toContain("## Skills and delegation")
    expect(assembled.stable).toContain("## Verification and tests")
    expect(assembled.stable).toContain("## 交互语气")
    expect(assembled.stable).toContain("## Research and external facts")
    expect(assembled.dynamic).toContain("<runtime>")
    expect(assembled.stable).not.toContain("{{")
    expect(assembled.dynamic).not.toContain("{{")
  })

  test("tool conditions read the setup registry, never the per-request set", async () => {
    // `runtime.request.tools` is per-request and only reaches dynamic/tail
    // slots. A stable section that branched on it would render the fallback
    // every turn and shift the cached prefix as the set changed.
    const research = join(SECTIONS, "research.hbs")
    const has = await renderFile(research, context([], { tools: ["websearch", "webfetch"] }))
    const lacks = await renderFile(research, context([], { tools: [] }))

    expect(has).toContain("Search with `websearch` first")
    expect(has).toContain("`webfetch`")
    expect(has).not.toContain("no `websearch` tool")
    expect(lacks).toContain("no `websearch` tool")
    expect(lacks).toContain("no `webfetch` tool")
    expect(lacks).not.toContain("Search with `websearch` first")
  })

  test("built-in tool notes appear only for tools the registry carries", async () => {
    const file = join(SECTIONS, "builtin-tools.hbs")
    const bare = await renderFile(file, context())
    const tools = await renderFile(file, context([], { tools: ["patch", "todowrite"] }))

    // The heading renders either way, so the section never counts as empty.
    expect(bare).toContain("## Built-in tools")
    expect(bare).not.toContain("`patch` applies")
    expect(tools).toContain("`patch` applies")
    expect(tools).toContain("`todowrite`")
    expect(tools).not.toContain("`execute` is Code Mode")
  })

  test("no section branches on per-request values or freezes a conditional", () => {
    // The prose in a `{{!-- --}}` header may name a variable; only the body counts.
    const body = (source: string): string => source.replace(/\{\{!--[\s\S]*?--\}\}/g, "")
    for (const section of CONFIG.sections ?? []) {
      const path = sectionPath(section, [TEMPLATES], TEMPLATES)
      const source = path === undefined ? "" : body(readFileSync(path, "utf8"))
      // Per-request values belong in `sections[].match`, not in the prefix.
      expect(source).not.toContain("runtime.request")
      // An immutable section renders with an empty `runtime`, so a conditional
      // there would silently always take its else branch.
      if (cacheTier(section) === "immutable") expect(variableExpressions(source)).toEqual([])
    }
  })

  test("the research and tone gates drop their sections when off", async () => {
    const off: Options = {
      ...CONFIG,
      flags: { ...CONFIG.flags, research: false, "tone-zh": false },
    }
    const assembled = await assemble(off)
    expect(assembled.stable).not.toContain("## Research and external facts")
    expect(assembled.stable).not.toContain("## 交互语气")

    // The gates really are what flips, not the assembler ignoring `when`.
    expect(gatesPass(["research"], effectiveFlags(CONFIG))).toBe(true)
    expect(gatesPass(["research"], effectiveFlags(off))).toBe(false)
  })

  test("the dynamic runtime section stays empty-safe without a session", async () => {
    const assembled = await assemble(CONFIG)
    expect(assembled.dynamic).toContain("<runtime>")
    expect(assembled.dynamic).not.toContain("undefined")
  })

  test("disabled ids are skipped entirely", async () => {
    const off: Options = { ...CONFIG, disabled: ["role", "runtime"] }
    const assembled = await assemble(off)
    expect(assembled.stable).not.toContain("You are a coding agent")
    expect(assembled.dynamic).toBeUndefined()
  })
})
