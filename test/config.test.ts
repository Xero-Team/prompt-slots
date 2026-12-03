import { describe, expect, test } from "bun:test"
import {
  DEFAULT_OPTIONS,
  configPaths,
  readOptions,
  effectiveFlags,
  mergeOptions,
  validateOptions,
  type Options,
  type SectionMatch,
} from "../src/config"
import { tempDir, withEnv, withoutConsoleErrors, writeFile } from "./helpers"

const ENV_VARS = [
  "OPENCODE_PROMPT_MODE",
  "OPENCODE_PROMPT_TIMEZONE",
  "OPENCODE_PROMPT_LOCALE",
  "OPENCODE_PROMPT_FLAGS",
  "OPENCODE_PROMPT_CONFIG",
  "OPENCODE_PROMPT_CACHE",
  "OPENCODE_PROMPT_CACHE_DIAGNOSTICS",
  "OPENCODE_PROMPT_STRICT",
  "OPENCODE_PROMPT_BUDGET",
] as const

function clearEnv(): Record<string, undefined> {
  return Object.fromEntries(ENV_VARS.map((name) => [name, undefined]))
}

describe("readOptions", () => {
  test("starts from the built-in defaults", () => {
    const root = tempDir()
    withEnv(clearEnv(), () => {
      expect(readOptions([root])).toEqual(DEFAULT_OPTIONS)
    })
  })

  test("lets a more specific root override the global config file", () => {
    const project = tempDir()
    const global = tempDir()
    writeFile(global, "prompt.config.json", JSON.stringify({ mode: "append", locale: "de-DE", flags: { a: true } }))
    writeFile(project, "prompt.config.json", JSON.stringify({ flags: { b: true } }))

    withEnv(clearEnv(), () => {
      const options = readOptions([project, global])
      expect(options.mode).toBe("append")
      expect(options.locale).toBe("de-DE")
      expect(options.flags).toEqual({ a: true, b: true })
    })
  })

  test("lets environment variables override both files", () => {
    const root = tempDir()
    writeFile(root, "prompt.config.json", JSON.stringify({ mode: "append", flags: { research: false } }))

    withEnv(
      {
        ...clearEnv(),
        OPENCODE_PROMPT_MODE: "replace",
        OPENCODE_PROMPT_FLAGS: "research,verbose,!legacy",
      },
      () => {
        const options = readOptions([root])
        expect(options.mode).toBe("replace")
        expect(options.flags).toEqual({ research: true, verbose: true, legacy: false })
      },
    )
  })

  test("ignores an invalid mode value from the environment", () => {
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_MODE: "prepend" }, () => {
      expect(readOptions([tempDir()]).mode).toBe("replace")
    })
  })

  test("applies an explicit config file after every root", () => {
    const root = tempDir()
    writeFile(root, "prompt.config.json", JSON.stringify({ locale: "fr-FR" }))
    const explicit = writeFile(tempDir(), "elsewhere.json", JSON.stringify({ locale: "ja-JP" }))

    withEnv({ ...clearEnv(), OPENCODE_PROMPT_CONFIG: explicit }, () => {
      expect(readOptions([root]).locale).toBe("ja-JP")
      expect(configPaths([root]).at(-1)).toBe(explicit)
    })
  })

  test("ignores a config file that is not a JSON object", () => {
    const root = tempDir()
    writeFile(root, "prompt.config.json", JSON.stringify(["not", "an", "object"]))

    withEnv(clearEnv(), () => {
      withoutConsoleErrors(() => expect(readOptions([root])).toEqual(DEFAULT_OPTIONS))
    })
  })

  test("ignores a malformed config file", () => {
    const root = tempDir()
    writeFile(root, "prompt.config.json", "{ not json")

    withEnv(clearEnv(), () => {
      withoutConsoleErrors(() => expect(readOptions([root])).toEqual(DEFAULT_OPTIONS))
    })
  })

  test("keeps explicit slot paths from every layer", () => {
    const root = tempDir()
    writeFile(root, "prompt.config.json", JSON.stringify({ slots: { prompt: "custom/prompt.md" } }))

    withEnv(clearEnv(), () => {
      expect(readOptions([root]).slots?.prompt).toBe("custom/prompt.md")
    })
  })
})

describe("effectiveFlags", () => {
  test("returns the flag table unchanged, empty when unset", () => {
    expect(effectiveFlags({})).toEqual({})
    expect(effectiveFlags({ flags: { a: true, b: false } })).toEqual({ a: true, b: false })
  })

  test("drops values that are not booleans instead of treating them as on", () => {
    const flags = { a: true, b: "yes", c: 1, d: false } as unknown as Record<string, boolean>
    expect(effectiveFlags({ flags })).toEqual({ a: true, d: false })
    expect(effectiveFlags({ flags: "research" as unknown as Record<string, boolean> })).toEqual({})
  })
})

describe("cache options from the environment", () => {
  test("OPENCODE_PROMPT_CACHE sets a valid default tier", () => {
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_CACHE: "immutable" }, () => {
      expect(readOptions([tempDir()]).cache).toBe("immutable")
    })
  })

  test("an unknown cache tier is ignored with a warning", () => {
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_CACHE: "bogus" }, () => {
      withoutConsoleErrors(() => expect(readOptions([tempDir()]).cache).toBeUndefined())
    })
  })

  test("OPENCODE_PROMPT_CACHE_DIAGNOSTICS toggles the diagnostics flag", () => {
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_CACHE_DIAGNOSTICS: "0" }, () => {
      expect(readOptions([tempDir()]).cacheDiagnostics).toBe(false)
    })
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_CACHE_DIAGNOSTICS: "true" }, () => {
      expect(readOptions([tempDir()]).cacheDiagnostics).toBe(true)
    })
  })

  test("OPENCODE_PROMPT_STRICT toggles strict mode and ignores junk", () => {
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_STRICT: "1" }, () => {
      expect(readOptions([tempDir()]).strict).toBe(true)
    })
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_STRICT: "false" }, () => {
      expect(readOptions([tempDir()]).strict).toBe(false)
    })
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_STRICT: "yes" }, () => {
      withoutConsoleErrors(() => expect(readOptions([tempDir()]).strict).toBeUndefined())
    })
  })

  test("OPENCODE_PROMPT_BUDGET sets a token ceiling and ignores junk", () => {
    withEnv({ ...clearEnv(), OPENCODE_PROMPT_BUDGET: "8000" }, () => {
      expect(readOptions([tempDir()]).budget).toBe(8000)
    })
    for (const junk of ["0", "-1", "lots"]) {
      withEnv({ ...clearEnv(), OPENCODE_PROMPT_BUDGET: junk }, () => {
        withoutConsoleErrors(() => expect(readOptions([tempDir()]).budget).toBeUndefined())
      })
    }
  })
})

describe("validateOptions", () => {
  test("accepts coherent tier declarations", () => {
    const options: Options = {
      sections: [
        { id: "a", file: "a.hbs", cache: "immutable" },
        { id: "b", file: "b.hbs", cache: "stable" },
        { id: "c", file: "c.hbs", scope: "dynamic", cache: "volatile", reason: "clock" },
      ],
    }
    expect(validateOptions(options)).toEqual([])
  })

  test("flags duplicate ids, bad scopes, bad tiers and missing reasons", () => {
    const options: Options = {
      mode: "bogus" as Options["mode"],
      sections: [
        { id: "a", file: "a.hbs" },
        { id: "a", file: "b.hbs" },
        { id: "c", file: "c.hbs", scope: "nope" as "stable" },
        { id: "d", file: "d.hbs", cache: "volatile" },
        { id: "e", file: "e.hbs", scope: "dynamic", cache: "immutable" },
      ],
    }
    const problems = validateOptions(options)
    const paths = problems.map((problem) => problem.path)
    expect(paths).toContain("mode")
    expect(paths).toContain("sections.a")
    expect(paths).toContain("sections.c")
    expect(paths).toContain("sections.d")
    expect(paths).toContain("sections.e")
  })

  test("a default volatile tier still requires a reason on undeclared sections", () => {
    const options: Options = {
      cache: "volatile",
      sections: [{ id: "a", file: "a.hbs" }],
    }
    const problems = validateOptions(options)
    expect(problems.some((problem) => problem.path === "sections.a" && problem.message.includes("reason"))).toBe(true)
  })

  test("validates request predicates and reports unknown fields", () => {
    const options: Options = {
      sections: [
        {
          id: "ok",
          file: "ok.hbs",
          match: { tools: ["read", "mcp__*"], paths: ["src/*"], model: "*", agent: "build" },
        },
        { id: "bad", file: "bad.hbs", match: { tools: ["read", ""] } },
        { id: "typo", file: "typo.hbs", match: { tool: ["read"] } as unknown as SectionMatch },
        { id: "scalar", file: "scalar.hbs", match: { model: " " } },
        { id: "shape", file: "shape.hbs", match: [] as unknown as SectionMatch },
      ],
    }
    const problems = validateOptions(options)
    expect(problems.filter((problem) => problem.path.startsWith("sections.ok."))).toEqual([])
    const paths = problems.map((problem) => problem.path)
    for (const path of [
      "sections.bad.match.tools",
      "sections.typo.match.tool",
      "sections.scalar.match.model",
      "sections.shape.match",
    ]) {
      expect(paths).toContain(path)
    }
  })

  test("validates per-model variants and rejects them on immutable sections", () => {
    const options: Options = {
      sections: [
        { id: "ok", file: "ok.hbs", variants: [{ models: ["anthropic/*"], file: "ok-claude.hbs" }] },
        { id: "immutable", file: "i.hbs", cache: "immutable", variants: [{ models: ["*"], file: "i2.hbs" }] },
        { id: "empty", file: "e.hbs", variants: [] },
        { id: "nomodels", file: "n.hbs", variants: [{ models: [], file: "n2.hbs" }] },
        { id: "nofile", file: "f.hbs", variants: [{ models: ["*"], file: " " }] },
      ],
    }
    const paths = validateOptions(options).map((problem) => problem.path)
    expect(paths).toContain("sections.immutable.variants")
    expect(paths).toContain("sections.empty.variants")
    expect(paths).toContain("sections.nomodels.variants.0")
    expect(paths).toContain("sections.nofile.variants.0")
    expect(paths.some((path) => path.startsWith("sections.ok."))).toBe(false)
  })

  test("a section inheriting the top-level immutable tier cannot use variants", () => {
    const options: Options = {
      cache: "immutable",
      sections: [{ id: "tone", file: "tone.hbs", variants: [{ models: ["*"], file: "tone2.hbs" }] }],
    }
    expect(validateOptions(options).map((problem) => problem.path)).toContain("sections.tone.variants")

    // An explicit stable tier overrides the default, so variants are allowed.
    const stable: Options = {
      cache: "immutable",
      sections: [{ id: "tone", file: "tone.hbs", cache: "stable", variants: [{ models: ["*"], file: "tone2.hbs" }] }],
    }
    expect(validateOptions(stable)).toEqual([])
  })

  test("validates the budget and per-section priority", () => {
    const options: Options = {
      budget: 4_000,
      sections: [{ id: "ok", file: "ok.hbs", priority: 3 }],
    }
    expect(validateOptions(options)).toEqual([])

    const bad: Options = {
      budget: -1,
      sections: [
        { id: "nan", file: "nan.hbs", priority: Number.NaN },
        { id: "inf", file: "inf.hbs", priority: Number.POSITIVE_INFINITY },
      ],
    }
    const paths = validateOptions(bad).map((problem) => problem.path)
    expect(paths).toContain("budget")
    expect(paths).toContain("sections.nan.priority")
    expect(paths).toContain("sections.inf.priority")
  })

  test("a zero budget is accepted and means no limit", () => {
    expect(validateOptions({ budget: 0, sections: [{ id: "a", file: "a.hbs" }] })).toEqual([])
  })

  test("slots overrides must name a slot the grammar knows", () => {
    // A typo binds nothing: `resolveSlot` requires `parseSlotName` to succeed,
    // so without this check the override silently never injects anything.
    expect(validateOptions({ slots: { "tool.read.description": "custom.md" } })).toEqual([])
    expect(validateOptions({ slots: { prompt: "custom/prompt.md" } })).toEqual([])
    expect(validateOptions({ slots: { "tool.read.bogus": "custom.md" } })).toEqual([
      { path: "slots.tool.read.bogus", message: "not a slot name" },
    ])
  })
})

describe("validateOptions on malformed input", () => {
  test("names every field it cannot read instead of throwing", () => {
    const options = {
      flags: { ok: true, bad: "yes" },
      disabled: 5,
      slots: "prompt",
      keepInstructionKeys: [1],
      dropInstructionKeys: { a: 1 },
      cacheDiagnostics: "0",
      strict: 1,
      timezone: "",
      locale: 7,
      sections: "nope",
    } as unknown as Options
    const paths = validateOptions(options).map((problem) => problem.path)
    for (const path of [
      "flags.bad",
      "disabled",
      "slots",
      "keepInstructionKeys",
      "dropInstructionKeys",
      "cacheDiagnostics",
      "strict",
      "timezone",
      "locale",
      "sections",
    ]) {
      expect(paths).toContain(path)
    }
  })

  test("flags a section whose shape would throw at render time", () => {
    const options = {
      sections: [
        { id: "gates", file: "a.hbs", when: "research" },
        { id: "reason", file: "a.hbs", cache: "volatile", reason: " " },
        { id: "nofile", file: "" },
        null,
      ],
    } as unknown as Options
    const paths = validateOptions(options).map((problem) => problem.path)
    expect(paths).toContain("sections.gates.when")
    expect(paths).toContain("sections.reason.reason")
    expect(paths).toContain("sections")
  })

  test("mergeOptions keeps an unreadable sections layer so it can be reported", () => {
    const merged = mergeOptions({}, { sections: { id: "a" } } as unknown as Options)
    expect(validateOptions(merged).map((problem) => problem.path)).toContain("sections")
  })

  test("mergeOptions ignores a layer whose flags are not an object", () => {
    expect(mergeOptions({ flags: { a: true } }, { flags: "x" } as unknown as Options).flags).toEqual({ a: true })
  })

  test("mergeOptions ignores a layer that is not an object", () => {
    // Plugin options arrive typed but unvalidated; spreading a string or array
    // would add numeric keys, so a non-object layer contributes nothing.
    expect(mergeOptions({ mode: "append" }, "nope" as unknown as Options)).toEqual({ mode: "append" })
    expect(mergeOptions({ mode: "append" }, [] as unknown as Options)).toEqual({ mode: "append" })
  })
})
