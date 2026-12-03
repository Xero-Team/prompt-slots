import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { tempDir, writeFile } from "./helpers"

/**
 * The preview command is the only way to inspect slots and sections without a
 * model call, so it is exercised end to end against a throwaway data directory.
 */

const ROOT = join(import.meta.dir, "..")
const CLI = join(ROOT, "src", "cli.ts")

type Run = { code: number; stdout: string; stderr: string }

function run(args: string[], dataDir: string): Run {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      PROMPT_SLOTS_DATA_DIR: dataDir,
      OPENCODE_PROMPT_MODE: undefined,
      OPENCODE_PROMPT_FLAGS: undefined,
      OPENCODE_PROMPT_CONFIG: undefined,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

function fixture(): string {
  const root = tempDir("prompt-slots-cli-")
  writeFile(root, "prompt.hbs", "# prompt for {{env.cwd}}\n")
  writeFile(root, "notes.md", "ignored\n")
  writeFile(root, "partials/plain.hbs", "plain\n")
  return root
}

describe("preview list", () => {
  test("prints the roots, the resolved slots and the ignored files", () => {
    const dataDir = fixture()
    const result = run(["list"], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(dataDir)
    expect(result.stdout).toContain("prompt")
    expect(result.stdout).toContain("notes.md")
    expect(result.stdout).toContain("available request slots with no file:")
    expect(result.stdout).toContain("mode=replace")
    expect(result.stdout).toContain("sections (the main prompt")
    expect(result.stdout).toContain("none — no prompt will be assembled")
  })

  test("prints flags and sections when configured", () => {
    const dataDir = fixture()
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        flags: { demo: false },
        sections: [{ id: "one", file: "one.md", scope: "stable", when: ["demo"] }],
      }),
    )
    const result = run(["list"], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("demo")
    expect(result.stdout).toContain("one")
    expect(result.stdout).toContain("gate=off")
  })

  test("shows each section's cache tier", () => {
    const dataDir = fixture()
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({ sections: [{ id: "one", file: "one.md", cache: "immutable" }] }),
    )
    const result = run(["list"], dataDir)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("immutable")
    expect(result.stdout).toContain("immutable → stable prefix → dynamic tail")
  })

  test("lists a slot that only a config override binds", () => {
    const dataDir = tempDir("prompt-slots-cli-")
    writeFile(dataDir, "custom.md", "CUSTOM\n")
    writeFile(dataDir, "prompt.config.json", JSON.stringify({ slots: { prompt: "custom.md" } }))
    const result = run(["list"], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(join(dataDir, "custom.md"))
    // The runtime injects the override, so the slot is not "no file".
    const unbound = result.stdout.split("available request slots with no file:")[1] ?? ""
    expect(unbound).not.toContain("Appended to the user prompt")
  })
})

describe("preview sections", () => {
  test("renders the assembled stable and dynamic tiers", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/header.md", "HEADER")
    writeFile(dataDir, "sections/footer.md", "FOOTER")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        sections: [
          { id: "header", file: "header.md", scope: "stable" },
          { id: "footer", file: "footer.md", scope: "dynamic" },
        ],
      }),
    )
    const result = run(["sections"], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("=== stable (cached prefix) ===")
    expect(result.stdout).toContain("HEADER")
    expect(result.stdout).toContain("=== dynamic (message tail) ===")
    expect(result.stdout).toContain("FOOTER")
  })

  test("prints a per-section token audit with tiers and hashes", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/pure.md", "CONSTANT PROSE")
    writeFile(dataDir, "sections/live.md", "LIVE {{env.cwd}}")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        sections: [
          { id: "pure", file: "pure.md", cache: "immutable" },
          { id: "live", file: "live.md", scope: "dynamic", cache: "volatile", reason: "cwd" },
        ],
      }),
    )
    const result = run(["sections"], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("=== immutable (persistent cache) ===")
    expect(result.stdout).toContain("CONSTANT PROSE")
    expect(result.stdout).toContain("=== section audit (estimated tokens) ===")
    expect(result.stdout).toContain("pure")
    expect(result.stdout).toContain("immutable")
    expect(result.stdout).toContain("live")
    expect(result.stdout).toContain("volatile")
    expect(result.stdout).toContain("total")
  })

  test("explains why a configured section did not appear", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/keep.md", "KEEP")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        flags: { extra: false },
        sections: [
          { id: "keep", file: "keep.md" },
          { id: "gated", file: "keep.md", when: ["extra"] },
          { id: "missing", file: "nope.md" },
        ],
      }),
    )
    const result = run(["sections"], dataDir)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("=== skipped ===")
    expect(result.stdout).toContain("gated")
    expect(result.stdout).toContain("when")
    expect(result.stdout).toContain("missing")
    expect(result.stdout).toContain("file-missing")
  })
})

describe("preview render", () => {
  test("renders one slot with the template context", () => {
    const dataDir = fixture()
    const result = run(["render", "prompt", "--cwd", dataDir], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`# prompt for ${dataDir}\n`)
  })

  test("fails when the slot has no file", () => {
    const dataDir = fixture()
    const result = run(["render", "generate.system"], dataDir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('no file for slot "generate.system"')
  })

  test("honors a slots override from the config", () => {
    const dataDir = fixture()
    writeFile(dataDir, "custom.md", "CUSTOM\n")
    writeFile(dataDir, "prompt.config.json", JSON.stringify({ slots: { prompt: "custom.md" } }))
    const result = run(["render", "prompt", "--cwd", dataDir], dataDir)

    expect(result.code).toBe(0)
    expect(result.stdout).toBe("CUSTOM\n")
  })

  test("fails on an unknown argument", () => {
    const result = run(["--nope"], fixture())
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("unknown argument: --nope")
  })

  test("rejects a flag in the slot position", () => {
    const dataDir = fixture()
    const result = run(["render", "--cwd", dataDir], dataDir)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("render needs a slot name")
  })

  test("rejects a zone or locale the formatter cannot use", () => {
    const dataDir = fixture()
    // A config value falls back to the host zone; an explicit flag is a request,
    // so silently rendering in another zone would misreport what was asked for.
    const zone = run(["render", "prompt", "--cwd", dataDir, "--timezone", "Mars/Olympus_Mons"], dataDir)
    expect(zone.code).toBe(1)
    expect(zone.stderr).toContain("--timezone expects an IANA zone")

    const locale = run(["render", "prompt", "--cwd", dataDir, "--locale", "en_US"], dataDir)
    expect(locale.code).toBe(1)
    expect(locale.stderr).toContain("--locale expects a BCP 47 tag")
  })
})

describe("preview help", () => {
  test("documents every command", () => {
    const result = run(["--help"], fixture())
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Usage: prompt-slots")
    expect(result.stdout).toContain("render <slot>")
    expect(result.stdout).toContain("sections")
    expect(result.stdout).toContain("doctor")
  })
})

describe("doctor", () => {
  test("exits 0 with a one-line summary when the config is sound", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/role.md", "ROLE")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        sections: [
          { id: "role", file: "role.md" },
          { id: "environment", file: "role.md" },
        ],
      }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ok:")
  })

  test("reports missing section files, dangling slot overrides and dead disabled ids", () => {
    const dataDir = fixture()
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        disabled: ["ghost"],
        slots: { prompt: "missing/prompt.md" },
        sections: [{ id: "role", file: "nope.md" }],
      }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("sections.role: file not found: nope.md")
    expect(result.stdout).toContain("slots.prompt: file not found")
    expect(result.stdout).toContain("disabled.ghost: matches no section id and no slot")
    expect(result.stdout).toContain("mode=replace drops the native environment source")
  })

  test("accepts a slot override that binds a slot no root provides", () => {
    const dataDir = fixture()
    writeFile(dataDir, "custom.md", "CUSTOM")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        mode: "append",
        // Both names are valid slots the roots do not provide; the override is
        // what binds them, and the runtime honours it.
        disabled: ["entry.review"],
        slots: {
          "tool.read.description": join(dataDir, "custom.md"),
          "entry.review": join(dataDir, "custom.md"),
        },
      }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain("not a slot name")
    expect(result.stdout).not.toContain("matches no section id")
  })

  test("rejects an override name the slot grammar does not recognise", () => {
    const dataDir = fixture()
    writeFile(dataDir, "custom.md", "CUSTOM")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({ mode: "append", slots: { "tool.read.bogus": join(dataDir, "custom.md") } }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("slots.tool.read.bogus: not a slot name")
  })

  test("accepts disabled ids the grammar knows but no file provides", () => {
    const dataDir = fixture()
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        mode: "append",
        // No root provides any tool or entry slot, yet the runtime would apply
        // these entries to slots discovered later in the session.
        disabled: ["tool.*", "tool.read.parameter.filePath", "entry.review", "prompt"],
      }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain("matches no section id and no slot")
  })

  test("accepts a missing environment section in append mode", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/role.md", "ROLE")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({ mode: "append", sections: [{ id: "role", file: "role.md" }] }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(0)
  })

  test("warns about a zone or locale the formatter cannot use", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/role.md", "ROLE")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        mode: "append",
        timezone: "Mars/Olympus_Mons",
        locale: "en_US",
        sections: [{ id: "role", file: "role.md" }],
      }),
    )
    const result = run(["doctor"], dataDir)
    // Warnings, not problems: the runtime falls back instead of failing.
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("timezone Mars/Olympus_Mons: not a zone Intl accepts")
    expect(result.stdout).toContain("locale en_US: not a BCP 47 tag Intl accepts")
  })

  test("warns when variants cannot be resolved without a model", () => {
    const dataDir = fixture()
    writeFile(dataDir, "sections/tone.md", "TONE")
    writeFile(dataDir, "sections/tone-claude.md", "TONE CLAUDE")
    writeFile(
      dataDir,
      "prompt.config.json",
      JSON.stringify({
        mode: "append",
        sections: [
          {
            id: "tone",
            file: "tone.md",
            variants: [{ models: ["anthropic/*"], file: "tone-claude.md" }],
          },
        ],
      }),
    )
    const result = run(["doctor"], dataDir)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("variants need --model to pick a file")

    const matched = run(["doctor", "--model", "openai/gpt-5"], dataDir)
    expect(matched.code).toBe(0)
    expect(matched.stdout).toContain("no variant matches openai/gpt-5")

    const chosen = run(["doctor", "--model", "anthropic/claude-sonnet-4-5"], dataDir)
    expect(chosen.code).toBe(0)
    expect(chosen.stdout).toContain("ok:")
  })

  test("reports a malformed config instead of crashing on it", () => {
    const dataDir = fixture()
    writeFile(dataDir, "prompt.config.json", JSON.stringify({ sections: "nope", slots: "prompt", disabled: 5 }))
    const result = run(["doctor"], dataDir)

    expect(result.code).toBe(1)
    expect(result.stdout).toContain("sections: sections must be an array")
    expect(result.stdout).toContain("slots: slots must be an object")
    expect(result.stdout).toContain("disabled: disabled must be an array")
  })
})
