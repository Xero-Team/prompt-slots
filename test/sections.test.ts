import { describe, expect, test } from "bun:test"
import { readFileSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { SectionCache, influenceSignature } from "../src/cache"
import { effectiveFlags, mergeOptions, readOptions, type Options, type SectionSpec } from "../src/config"
import {
  assembleSections,
  gatesPass,
  isFault,
  sectionFile,
  sectionPath,
  StrictSectionError,
  type AssembleInput,
} from "../src/sections"
import { renderFile } from "../src/content"
import { buildContext } from "../src/context"
import { tempDir, withEnv, writeFile } from "./helpers"

describe("flag gating", () => {
  test("effectiveFlags returns the flag table unchanged", () => {
    expect(effectiveFlags({})).toEqual({})
    expect(effectiveFlags({ flags: { research: false, verbose: true } })).toEqual({ research: false, verbose: true })
  })

  test("gatesPass requires every positive gate and honors !negation", () => {
    const flags = { a: true, b: false, c: true }
    expect(gatesPass(undefined, flags)).toBe(true)
    expect(gatesPass([], flags)).toBe(true)
    expect(gatesPass(["a", "c"], flags)).toBe(true)
    expect(gatesPass(["a", "b"], flags)).toBe(false)
    expect(gatesPass(["a", "!b"], flags)).toBe(true)
    expect(gatesPass(["!a"], flags)).toBe(false)
    expect(gatesPass(["missing"], flags)).toBe(false)
    expect(gatesPass(["!"], flags)).toBe(false)
  })
})

describe("mergeOptions", () => {
  test("merges flags by key and sections by id", () => {
    const base: Options = {
      flags: { a: true, b: true },
      sections: [
        { id: "one", file: "one.md" },
        { id: "two", file: "two.md", when: ["a"] },
      ],
    }
    const extra: Options = {
      flags: { b: false, c: true },
      sections: [{ id: "two", file: "two-v2.md", when: ["c"] }],
    }
    const merged = mergeOptions(base, extra)
    expect(merged.flags).toEqual({ a: true, b: false, c: true })
    expect(merged.sections).toEqual([
      { id: "one", file: "one.md" },
      { id: "two", file: "two-v2.md", when: ["c"] },
    ])
  })

  test("readOptions layers flags and sections across config files", () => {
    const project = tempDir()
    const global = tempDir()
    writeFile(
      global,
      "prompt.config.json",
      JSON.stringify({ flags: { a: true, b: true }, sections: [{ id: "s", file: "s.md" }] }),
    )
    writeFile(
      project,
      "prompt.config.json",
      JSON.stringify({ flags: { b: false }, sections: [{ id: "s", file: "override.md" }] }),
    )

    withEnv(
      {
        OPENCODE_PROMPT_MODE: undefined,
        OPENCODE_PROMPT_TIMEZONE: undefined,
        OPENCODE_PROMPT_LOCALE: undefined,
        OPENCODE_PROMPT_FLAGS: undefined,
        OPENCODE_PROMPT_CONFIG: undefined,
        OPENCODE_PROMPT_CACHE: undefined,
        OPENCODE_PROMPT_CACHE_DIAGNOSTICS: undefined,
      },
      () => {
        const options = readOptions([project, global])
        expect(options.flags).toEqual({ a: true, b: false })
        expect(options.sections).toEqual([{ id: "s", file: "override.md" }])
      },
    )
  })

  test("OPENCODE_PROMPT_FLAGS parses name and !name entries", () => {
    withEnv(
      {
        OPENCODE_PROMPT_MODE: undefined,
        OPENCODE_PROMPT_TIMEZONE: undefined,
        OPENCODE_PROMPT_LOCALE: undefined,
        OPENCODE_PROMPT_CONFIG: undefined,
        OPENCODE_PROMPT_FLAGS: "verbose, !legacy, quiet",
        OPENCODE_PROMPT_CACHE: undefined,
        OPENCODE_PROMPT_CACHE_DIAGNOSTICS: undefined,
      },
      () => {
        expect(readOptions([tempDir()]).flags).toEqual({ verbose: true, legacy: false, quiet: true })
      },
    )
  })
})

describe("sectionPath", () => {
  test("resolves from the most specific root's sections/ directory first", () => {
    const project = tempDir()
    const global = tempDir()
    writeFile(project, "sections/s.md", "project")
    writeFile(global, "sections/s.md", "global")

    const path = sectionPath({ id: "s", file: "s.md" }, [project, global], project)
    expect(path).toBe(join(project, "sections", "s.md"))
  })

  test("falls back to a path relative to the session directory", () => {
    const project = tempDir()
    writeFile(project, "custom/s.md", "custom")
    const path = sectionPath({ id: "s", file: "custom/s.md" }, [project], project)
    expect(path).toBe(join(project, "custom", "s.md"))
  })
})

/** Shared influence values that are stable across a test's renders. */
const influence = {
  version: "0.0.0",
  locale: "en-US",
  flags: {},
  model: { id: "test-model", provider: "test", variant: "default" },
  session: { id: "ses_test", agent: "build" },
  env: { cwd: "/tmp/project", workspaceRoot: "/tmp/project", isGitRepo: false },
}

/** Renders a section file through the real Handlebars engine. */
function renderWith(roots: string[], reported: string[] = []): AssembleInput {
  return {
    options: {},
    roots,
    base: "/tmp",
    memo: new SectionCache(),
    influence,
    readSource: (path) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        return undefined
      }
    },
    render: async (request) => {
      const context = buildContext({
        slot: request.id,
        file: request.path,
        sources: [],
        directory: "/tmp/project",
        project: { directory: "/tmp/project" },
        version: "0.0.0",
        options: {},
        partialRoots: roots.map((root) => join(root, "partials")),
        runtime: {},
        frozen: request.frozen,
      })
      return renderFile(request.path, context)
    },
    report: (scope) => reported.push(scope),
  }
}

describe("assembleSections", () => {
  test("joins enabled sections into stable and dynamic tiers, stable first", async () => {
    const root = tempDir()
    writeFile(root, "sections/a.hbs", "A {{slot}}")
    writeFile(root, "sections/b.hbs", "B {{slot}}")
    writeFile(root, "sections/c.hbs", "C {{slot}}")

    const options: Options = {
      flags: { extra: true },
      sections: [
        { id: "a", file: "a.hbs", scope: "stable" },
        { id: "b", file: "b.hbs", scope: "dynamic" },
        { id: "c", file: "c.hbs", when: ["extra"] },
      ],
    }
    const assembled = await assembleSections({ ...renderWith([root]), options, base: root })
    expect(assembled.stable).toContain("A a")
    expect(assembled.stable).toContain("C c")
    expect(assembled.dynamic).toBe("B b")
    expect((assembled.stable ?? "").indexOf("A a")).toBeLessThan((assembled.stable ?? "").indexOf("C c"))
  })

  test("skips gated-off, disabled and missing sections without dropping the rest", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.hbs", "KEEP")

    const options: Options = {
      flags: { extra: false },
      disabled: ["off"],
      sections: [
        { id: "keep", file: "keep.hbs" },
        { id: "gated", file: "gated.hbs", when: ["extra"] },
        { id: "off", file: "off.hbs" },
        { id: "missing", file: "nope.hbs" },
      ],
    }
    const reported: string[] = []
    const assembled = await assembleSections({ ...renderWith([root], reported), options, base: root })
    expect(assembled.stable).toBe("KEEP")
    expect(assembled.dynamic).toBeUndefined()
    expect(reported).toEqual(["section missing"])
  })

  test("returns no tiers when no sections are configured", async () => {
    const assembled = await assembleSections({ ...renderWith([]), options: {}, base: "/tmp" })
    expect(assembled.audits).toEqual([])
    expect(assembled.segments).toEqual([])
    expect(assembled.stable).toBeUndefined()
  })

  test("skips a section whose scope is neither stable nor dynamic", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.hbs", "KEEP")
    const options: Options = {
      sections: [
        { id: "keep", file: "keep.hbs" },
        { id: "bad", file: "keep.hbs", scope: "nope" as "stable" },
      ],
    }
    const reported: string[] = []
    const assembled = await assembleSections({ ...renderWith([root], reported), options, base: root })
    expect(assembled.stable).toBe("KEEP")
    expect(assembled.audits.map((audit) => audit.id)).toEqual(["keep"])
    expect(assembled.skipped).toEqual([
      { id: "bad", reason: "invalid-tier", detail: "section bad: unknown scope nope" },
    ])
    expect(reported).toEqual(["section bad"])
  })

  test("emits audit records with tiers, hashes and token estimates", async () => {
    const root = tempDir()
    writeFile(root, "sections/pure.hbs", "CONSTANT TEXT")
    writeFile(root, "sections/session.hbs", "SESSION {{slot}}")
    writeFile(root, "sections/live.hbs", "LIVE {{slot}}")

    const options: Options = {
      sections: [
        { id: "pure", file: "pure.hbs", cache: "immutable" },
        { id: "session", file: "session.hbs", cache: "stable" },
        { id: "live", file: "live.hbs", scope: "dynamic", cache: "volatile", reason: "per-request data" },
      ],
    }
    const assembled = await assembleSections({ ...renderWith([root]), options, base: root })
    expect(assembled.audits.map((a) => a.id)).toEqual(["pure", "session", "live"])
    expect(assembled.audits.map((a) => a.tier)).toEqual(["immutable", "stable", "volatile"])
    expect(assembled.immutable).toBe("CONSTANT TEXT")
    expect(assembled.audits[0]?.chars).toBe("CONSTANT TEXT".length)
    expect(assembled.audits[0]?.hash).toHaveLength(16)
    expect(assembled.audits.every((a) => a.tokens > 0)).toBe(true)
    // Prefix segments exclude the dynamic section.
    expect(assembled.segments.map((s) => s.id)).toEqual(["pure", "session"])
  })

  test("falls back to the stable tier when the config default is unreadable", async () => {
    const root = tempDir()
    writeFile(root, "sections/a.hbs", "A")

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      // `validateOptions` names the bad default; the assembler must not carry it
      // into the audit, whose tier is a typed union.
      options: { cache: "bogus" as never, sections: [{ id: "a", file: "a.hbs" }] },
    })

    expect(assembled.audits.map((audit) => audit.tier)).toEqual(["stable"])
  })

  test("memoizes immutable and stable text, but recomputes volatile every turn", async () => {
    const root = tempDir()
    writeFile(root, "sections/pure.hbs", "CONSTANT {{slot}}")
    writeFile(root, "sections/live.hbs", "LIVE {{slot}}")

    const options: Options = {
      sections: [
        { id: "pure", file: "pure.hbs", cache: "immutable" },
        { id: "live", file: "live.hbs", scope: "dynamic", cache: "volatile", reason: "clock" },
      ],
    }
    const memo = new SectionCache()
    const first = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    const second = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    expect(first.audits.find((a) => a.id === "pure")?.cached).toBe(false)
    expect(second.audits.find((a) => a.id === "pure")?.cached).toBe(true)
    // Volatile sections are never stored in the memo.
    expect(second.audits.find((a) => a.id === "live")?.cached).toBe(false)
    expect(memo.size).toBe(1)
  })

  test("a changed influence signature recomputes a stable section", () => {
    const a = influenceSignature({
      id: "environment",
      filePath: "/x/environment.hbs",
      fileHash: "abcdef0123456789",
      flags: {},
      tier: "stable",
      version: "1",
      locale: "en-US",
      model: { id: "m1", provider: "p", variant: "default" },
    })
    const b = influenceSignature({
      id: "environment",
      filePath: "/x/environment.hbs",
      fileHash: "abcdef0123456789",
      flags: {},
      tier: "stable",
      version: "1",
      locale: "en-US",
      model: { id: "m2", provider: "p", variant: "default" },
    })
    expect(a).not.toBe(b)
  })

  test("a volatile prefix section without a reason is rejected", async () => {
    const root = tempDir()
    writeFile(root, "sections/x.hbs", "X")
    const options: Options = {
      sections: [{ id: "x", file: "x.hbs", cache: "volatile" }],
    }
    const reported: string[] = []
    const assembled = await assembleSections({ ...renderWith([root], reported), options, base: root })
    expect(assembled.stable).toBeUndefined()
    expect(reported).toContain("section x")
  })

  test("gates sections on request predicates", async () => {
    const root = tempDir()
    writeFile(root, "sections/tools.hbs", "TOOLS")
    writeFile(root, "sections/paths.hbs", "PATHS")

    const options: Options = {
      sections: [
        { id: "tools", file: "tools.hbs", match: { tools: ["read"] } },
        { id: "paths", file: "paths.hbs", match: { paths: ["src/*.ts"] } },
      ],
    }

    const withRead = await assembleSections({
      ...renderWith([root]),
      options,
      base: root,
      match: { tools: ["read"], paths: [] },
    })
    expect(withRead.stable).toBe("TOOLS")

    const withPath = await assembleSections({
      ...renderWith([root]),
      options,
      base: root,
      match: { tools: [], paths: ["src/index.ts"] },
    })
    expect(withPath.stable).toBe("PATHS")
  })

  test("without request values, a section declaring a match stays off", async () => {
    const root = tempDir()
    writeFile(root, "sections/gated.hbs", "GATED")
    const options: Options = {
      sections: [{ id: "gated", file: "gated.hbs", match: { tools: ["*"] } }],
    }
    const assembled = await assembleSections({ ...renderWith([root]), options, base: root })
    expect(assembled.stable).toBeUndefined()
    expect(assembled.audits).toEqual([])
    expect(assembled.skipped).toEqual([{ id: "gated", reason: "match" }])
  })

  test("records every reason a configured section did not contribute", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.hbs", "KEEP")

    const options: Options = {
      flags: { extra: false },
      disabled: ["off"],
      sections: [
        { id: "keep", file: "keep.hbs" },
        { id: "gated", file: "gated.hbs", when: ["extra"] },
        { id: "off", file: "off.hbs" },
        { id: "missing", file: "nope.hbs" },
        { id: "bad", file: "bad.hbs", cache: "volatile" },
        { id: "empty", file: "empty.hbs" },
        { id: "broken", file: "broken.hbs" },
      ],
    }
    writeFile(root, "sections/empty.hbs", "   \n")
    writeFile(root, "sections/broken.hbs", "{{#if}}")

    const assembled = await assembleSections({ ...renderWith([root]), options, base: root })
    const reasons = Object.fromEntries(assembled.skipped.map((entry) => [entry.id, entry.reason]))
    expect(reasons).toEqual({
      gated: "when",
      off: "disabled",
      missing: "file-missing",
      bad: "invalid-tier",
      empty: "empty",
      broken: "render-error",
    })
    expect(assembled.stable).toBe("KEEP")
  })

  test("strict mode rejects the request instead of skipping a fault", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.hbs", "KEEP")
    const options: Options = {
      strict: true,
      sections: [
        { id: "keep", file: "keep.hbs" },
        { id: "missing", file: "nope.hbs" },
      ],
    }
    const failure = await assembleSections({ ...renderWith([root]), options, base: root }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(StrictSectionError)
    expect((failure as Error).message).toContain("section missing: file not found: nope.hbs")
  })

  test("strict mode still allows intentionally gated sections", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.hbs", "KEEP")
    const options: Options = {
      strict: true,
      flags: { extra: false },
      sections: [
        { id: "keep", file: "keep.hbs" },
        { id: "gated", file: "gated.hbs", when: ["extra"] },
      ],
    }
    const assembled = await assembleSections({ ...renderWith([root]), options, base: root })
    expect(assembled.stable).toBe("KEEP")
    expect(assembled.skipped).toEqual([{ id: "gated", reason: "when" }])
  })

  test("variants pick the first file whose models match and exclude does not", () => {
    const spec = {
      id: "tone",
      file: "tone.hbs",
      variants: [
        { models: ["anthropic/*"], exclude: ["anthropic/claude-opus*"], file: "tone-claude.hbs" },
        { models: ["anthropic/*"], file: "tone-anthropic.hbs" },
        { models: ["*"], file: "tone-generic.hbs" },
      ],
    }
    expect(sectionFile(spec, "anthropic/claude-sonnet-4-5")).toBe("tone-claude.hbs")
    expect(sectionFile(spec, "anthropic/claude-opus-4")).toBe("tone-anthropic.hbs")
    expect(sectionFile(spec, "openai/gpt-5")).toBe("tone-generic.hbs")
    expect(sectionFile(spec, undefined)).toBe("tone.hbs")
    expect(sectionFile({ id: "x", file: "x.hbs" }, "openai/gpt-5")).toBe("x.hbs")
  })

  test("a malformed variant is skipped instead of throwing at request time", () => {
    // `variants` arrives from untrusted JSON; a non-string in `exclude` must not
    // reach `globMatch`, or a config typo becomes a failed model call.
    const spec: SectionSpec = {
      id: "tone",
      file: "tone.hbs",
      variants: [
        { models: ["*"], exclude: [5] as unknown as string[], file: "bad.hbs" },
        { models: ["*"], file: "good.hbs" },
      ],
    }
    expect(sectionFile(spec, "openai/gpt-5")).toBe("good.hbs")
  })

  test("assembles the variant file for the request model", async () => {
    const root = tempDir()
    writeFile(root, "sections/tone.hbs", "DEFAULT")
    writeFile(root, "sections/tone-claude.hbs", "CLAUDE")
    const options: Options = {
      sections: [
        {
          id: "tone",
          file: "tone.hbs",
          variants: [{ models: ["anthropic/*"], file: "tone-claude.hbs" }],
        },
      ],
    }
    const assembled = await assembleSections({
      ...renderWith([root]),
      options,
      base: root,
      match: { tools: [], paths: [], model: "anthropic/claude-sonnet-4-5" },
    })
    expect(assembled.stable).toBe("CLAUDE")
  })

  test("touch alone does not invalidate the durable memo now that the signature is content-addressed", async () => {
    const root = tempDir()
    const path = writeFile(root, "sections/pure.hbs", "CONSTANT TEXT")
    const options: Options = {
      sections: [{ id: "pure", file: "pure.hbs", cache: "immutable" }],
    }
    const memo = new SectionCache()
    const first = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    utimesSync(path, new Date(), new Date(Date.now() + 60_000))
    const second = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    expect(first.audits[0]?.cached).toBe(false)
    expect(second.audits[0]?.cached).toBe(true)

    writeFile(root, "sections/pure.hbs", "CONSTANT TEXT v2")
    const third = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    expect(third.audits[0]?.cached).toBe(false)
    expect(third.immutable).toBe("CONSTANT TEXT v2")
  })

  test("editing a partial invalidates memoized text even though the section file is unchanged", async () => {
    const root = tempDir()
    writeFile(root, "partials/header.hbs", "ONE")
    writeFile(root, "sections/s.hbs", "A {{> header}}")
    const options: Options = { sections: [{ id: "s", file: "s.hbs" }] }
    const memo = new SectionCache()

    const first = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    expect(first.stable).toBe("A ONE")

    writeFile(root, "partials/header.hbs", "TWO!")
    const second = await assembleSections({ ...renderWith([root]), options, base: root, memo })
    expect(second.stable).toBe("A TWO!")
    expect(second.audits[0]?.cached).toBe(false)
  })
})

describe("token budget", () => {
  test("a budget is not a fault: it is the config choosing to prune", () => {
    expect(isFault("budget")).toBe(false)
    expect(isFault("file-missing")).toBe(true)
  })

  test("drops the lowest priority section until the prefix fits", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.hbs", "K".repeat(400))
    writeFile(root, "sections/maybe.hbs", "M".repeat(400))
    writeFile(root, "sections/drop.hbs", "D".repeat(400))

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      options: {
        budget: 250,
        sections: [
          { id: "keep", file: "keep.hbs", priority: 10 },
          { id: "maybe", file: "maybe.hbs", priority: 5 },
          { id: "drop", file: "drop.hbs", priority: 1 },
        ],
      },
    })

    expect(assembled.audits.map((audit) => audit.id)).toEqual(["keep", "maybe"])
    expect(assembled.segments.map((segment) => segment.id)).toEqual(["keep", "maybe"])
    expect(assembled.skipped).toEqual([{ id: "drop", reason: "budget", detail: "over budget 250 tokens" }])
    expect(assembled.budget).toEqual({ limit: 250, used: 200 })
    expect(assembled.stable).not.toContain("DDDD")
  })

  test("drops equal-priority sections from the end of the list", async () => {
    const root = tempDir()
    // Equal rendered sizes, so only the tie-break decides the order.
    for (const id of ["first", "second", "third"]) writeFile(root, `sections/${id}.hbs`, "x".repeat(400))

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      options: {
        budget: 200,
        sections: [
          { id: "first", file: "first.hbs" },
          { id: "second", file: "second.hbs" },
          { id: "third", file: "third.hbs" },
        ],
      },
    })

    expect(assembled.audits.map((audit) => audit.id)).toEqual(["first", "second"])
    expect(assembled.skipped).toEqual([{ id: "third", reason: "budget", detail: "over budget 200 tokens" }])
  })

  test("never drops an immutable section, even when it alone exceeds the budget", async () => {
    const root = tempDir()
    writeFile(root, "sections/anchor.hbs", "A".repeat(4_000))
    writeFile(root, "sections/extra.hbs", "E".repeat(400))

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      options: {
        budget: 100,
        sections: [
          { id: "extra", file: "extra.hbs", priority: 99 },
          { id: "anchor", file: "anchor.hbs", cache: "immutable" },
        ],
      },
    })

    expect(assembled.audits.map((audit) => audit.id)).toEqual(["anchor"])
    // The ceiling cannot be met, so the anchor stays and the report says so.
    expect(assembled.budget).toEqual({ limit: 100, used: 1_000 })
  })

  test("dynamic sections neither count toward the budget nor get dropped", async () => {
    const root = tempDir()
    writeFile(root, "sections/prefix.hbs", "P".repeat(400))
    writeFile(root, "sections/tail.hbs", "T".repeat(4_000))

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      options: {
        budget: 200,
        sections: [
          { id: "prefix", file: "prefix.hbs" },
          { id: "tail", file: "tail.hbs", scope: "dynamic", cache: "volatile", reason: "clock" },
        ],
      },
    })

    expect(assembled.audits.map((audit) => audit.id)).toEqual(["prefix", "tail"])
    expect(assembled.budget).toEqual({ limit: 200, used: 100 })
    expect(assembled.dynamic).toContain("TTTT")
    expect(assembled.skipped).toEqual([])
  })

  test("leaves no budget report when no ceiling is configured", async () => {
    const root = tempDir()
    writeFile(root, "sections/a.hbs", "A")

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      options: { sections: [{ id: "a", file: "a.hbs" }] },
    })

    expect(assembled.budget).toBeUndefined()
    expect(assembled.skipped).toEqual([])
  })

  test("a zero budget means no limit", async () => {
    const root = tempDir()
    writeFile(root, "sections/a.hbs", "A".repeat(400))

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      options: { budget: 0, sections: [{ id: "a", file: "a.hbs" }] },
    })

    expect(assembled.audits.map((audit) => audit.id)).toEqual(["a"])
    expect(assembled.budget).toBeUndefined()
  })

  test("an unreadable budget disables the limit instead of dropping every section", async () => {
    const root = tempDir()
    writeFile(root, "sections/a.hbs", "A".repeat(400))

    const assembled = await assembleSections({
      ...renderWith([root]),
      base: root,
      // A JSON typo reaches the assembler unvalidated; `validateOptions` names it.
      options: { budget: {} as number, sections: [{ id: "a", file: "a.hbs" }] },
    })

    expect(assembled.audits.map((audit) => audit.id)).toEqual(["a"])
    expect(assembled.skipped).toEqual([])
    expect(assembled.budget).toBeUndefined()
  })

  test("a malformed section is skipped while the rest of the manifest renders", async () => {
    const root = tempDir()
    writeFile(root, "sections/keep.md", "KEEP")

    const options = {
      disabled: 5,
      sections: [
        { id: "keep", file: "keep.md" },
        null,
        { id: "bad-when", file: "keep.md", when: "research" },
        { id: "bad-file", file: 7 },
        { id: "bad-priority", file: "keep.md", priority: "high" },
        { id: "bad-variants", file: "keep.md", variants: "x" },
        { id: "bad-match", file: "keep.md", match: "x" },
      ],
    } as unknown as Options

    const assembled = await assembleSections({ ...renderWith([root]), base: root, options })

    expect(assembled.stable).toContain("KEEP")
    expect(assembled.skipped.some((entry) => entry.id === "bad-when" && entry.reason === "when")).toBe(true)
    expect(assembled.audits.map((audit) => audit.id)).toEqual(["keep", "bad-priority", "bad-variants", "bad-match"])
  })
})

describe("gatesPass on malformed gates", () => {
  test("a gate list that cannot be read fails closed", () => {
    expect(gatesPass("research", { research: true })).toBe(false)
    expect(gatesPass([1], {})).toBe(false)
    expect(gatesPass(["ok", 1], { ok: true })).toBe(false)
  })
})
