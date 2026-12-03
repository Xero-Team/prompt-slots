import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { renderFile } from "../src/content"
import { context, tempDir, writeFile } from "./helpers"

/** Renders a slot and returns the rejection message; fails the test when it resolves. */
async function rejection(path: string): Promise<string> {
  try {
    await renderFile(path, context())
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("expected renderFile to reject")
}

describe("raw text slots", () => {
  test("returns markdown and text unchanged", async () => {
    const root = tempDir()
    const md = writeFile(root, "prompt.md", "# reminder\n")
    const txt = writeFile(root, "prompt.txt", "plain text\n")

    expect(await renderFile(md, context())).toBe("# reminder\n")
    expect(await renderFile(txt, context())).toBe("plain text\n")
  })

  test("treats whitespace-only content as no injection", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.md", " \n\t\n")
    expect(await renderFile(path, context())).toBeUndefined()
  })
})

describe("handlebars slots", () => {
  test("interpolates the context, helpers and the flag table", async () => {
    const root = tempDir()
    const path = writeFile(
      root,
      "prompt.hbs",
      [
        "slot={{slot}}",
        "model={{lower model.id}}",
        'equal={{#if (eq model.provider "test")}}yes{{else}}no{{/if}}',
        'different={{#if (neq model.id "other")}}yes{{else}}no{{/if}}',
        'listed={{#if (includes runtime.tools "demo")}}yes{{else}}no{{/if}}',
        'unlisted={{#if (includes runtime.tools "missing")}}yes{{else}}no{{/if}}',
        "flagged={{#if features.demo}}yes{{else}}no{{/if}}",
      ].join("\n"),
    )

    const text = await renderFile(path, { ...context([], { tools: ["demo"] }), features: { demo: true } })
    expect(text).toBe("slot=prompt\nmodel=test-model\nequal=yes\ndifferent=yes\nlisted=yes\nunlisted=no\nflagged=yes")
  })

  test("renders shared partials by file stem", async () => {
    const root = tempDir()
    writeFile(root, "partials/header.hbs", "HEADER")
    const path = writeFile(root, "prompt.hbs", "before {{> header}} after")

    expect(await renderFile(path, context([join(root, "partials")]))).toBe("before HEADER after")
  })

  test("the most specific partial root owns a shared name", async () => {
    const root = tempDir()
    const specific = join(root, "specific")
    const global = join(root, "global")
    writeFile(specific, "partials/shared.hbs", "SPECIFIC")
    writeFile(global, "partials/shared.hbs", "GLOBAL")
    const path = writeFile(root, "prompt.hbs", "{{> shared}}")

    const roots = [join(specific, "partials"), join(global, "partials")]
    expect(await renderFile(path, context(roots))).toBe("SPECIFIC")
  })

  test("a partial from another root set is not visible to this one", async () => {
    const root = tempDir()
    const other = join(root, "other")
    writeFile(other, "partials/leaked.hbs", "LEAKED")
    const path = writeFile(root, "prompt.hbs", "{{> leaked}}")

    expect(await renderFile(path, context([join(other, "partials")]))).toBe("LEAKED")

    // The Handlebars instance is process-wide, so the registry has to be
    // reconciled per root set or this render would still see the partial.
    const message = await renderFile(path, context([])).catch((error: unknown) => String(error))
    expect(message).toContain("leaked")
  })

  test("a removed partial stops resolving", async () => {
    const root = tempDir()
    const partials = join(root, "partials")
    writeFile(partials, "gone.hbs", "GONE")
    const path = writeFile(root, "prompt.hbs", "[{{> gone}}]")

    expect(await renderFile(path, context([partials]))).toBe("[GONE]")

    rmSync(join(partials, "gone.hbs"))
    const message = await renderFile(path, context([partials])).catch((error: unknown) => String(error))
    expect(message).toContain("gone")
  })

  test("an unknown flag renders as false, not undefined text", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.hbs", "[{{#if features.unset}}X{{/if}}]")

    expect(await renderFile(path, context())).toBe("[]")
  })
})

describe("jinja2 slots", () => {
  test("renders nunjucks syntax and includes partials", async () => {
    const root = tempDir()
    writeFile(root, "partials/extra.hbs", "EXTRA")
    const path = writeFile(root, "prompt.j2", '{% include "extra.hbs" %}|{{ slot }}')

    expect(await renderFile(path, context([join(root, "partials")]))).toBe("EXTRA|prompt")
  })
})

describe("ejs slots", () => {
  test("renders tags and resolves an include against the partial roots", async () => {
    const root = tempDir()
    writeFile(root, "partials/snippet.hbs", "SNIPPET")
    const path = writeFile(root, "prompt.ejs", '<%- include("snippet") %>|<%= slot %>')

    expect(await renderFile(path, context([join(root, "partials")]))).toBe("SNIPPET|prompt")
  })
})

describe("liquid slots", () => {
  test("renders output tags and includes `.hbs` partials", async () => {
    const root = tempDir()
    writeFile(root, "partials/part.hbs", "PART")
    const path = writeFile(root, "prompt.liquid", '{% include "part" %}|{{ slot }}')

    expect(await renderFile(path, context([join(root, "partials")]))).toBe("PART|prompt")
  })
})

describe("script slots", () => {
  test("returns a string from an async default export", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.ts", "export default async (context) => `model=${context.model.id}`")
    expect(await renderFile(path, context())).toBe("model=test-model")
  })

  test("joins an array with blank lines and drops empty entries", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.ts", "export default () => ['a', '', 'b']")
    expect(await renderFile(path, context())).toBe("a\n\nb")
  })

  test("accepts a { text } result", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.ts", "export default () => ({ text: 'wrapped' })")
    expect(await renderFile(path, context())).toBe("wrapped")
  })

  test("skips null, undefined and blank results", async () => {
    const root = tempDir()
    const none = writeFile(root, "prompt.ts", "export default () => null")
    const empty = writeFile(root, "prompt.ts", "export default () => '   '")

    expect(await renderFile(none, context())).toBeUndefined()
    expect(await renderFile(empty, context())).toBeUndefined()
  })

  test("rejects a module without a callable export", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.ts", "export const value = 1")
    expect(await rejection(path)).toContain("must export a function")
  })

  test("rejects an unsupported return value", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.ts", "export default () => 42")
    expect(await rejection(path)).toContain("unsupported value")
  })
})

describe("unknown engines", () => {
  test("rejects an extension no engine handles", async () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.yaml", "key: value")
    expect(await rejection(path)).toContain("unsupported extension: .yaml")
  })
})
