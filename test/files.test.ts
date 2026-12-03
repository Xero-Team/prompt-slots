import { describe, expect, test } from "bun:test"
import { writeFileSync, utimesSync } from "node:fs"
import { join } from "node:path"
import {
  contentDigest,
  discoverSlots,
  extensionOf,
  isScript,
  partialDigest,
  partialRoots,
  resolveSlot,
  searchRoots,
  slotDigest,
  unknownFiles,
} from "../src/files"
import { tempDir, withEnv, writeFile } from "./helpers"

describe("searchRoots", () => {
  test("orders session, workspace, then the global data directory", () => {
    const root = tempDir()
    withEnv({ PROMPT_SLOTS_DATA_DIR: join(root, "global") }, () => {
      const roots = searchRoots(join(root, "work", "sub"), join(root, "work"))
      expect(roots).toEqual([
        join(root, "work", "sub", ".opencode", "prompt-inject"),
        join(root, "work", ".opencode", "prompt-inject"),
        join(root, "global"),
      ])
    })
  })

  test("drops duplicates when the session directory is the workspace root", () => {
    const root = tempDir()
    withEnv({ PROMPT_SLOTS_DATA_DIR: join(root, "global") }, () => {
      const roots = searchRoots(root, root)
      expect(roots).toEqual([join(root, ".opencode", "prompt-inject"), join(root, "global")])
    })
  })

  test("falls back to the config directory when no override is set", () => {
    const root = tempDir()
    withEnv({ PROMPT_SLOTS_DATA_DIR: undefined, XDG_CONFIG_HOME: root }, () => {
      expect(searchRoots()[0]).toBe(join(root, "opencode", "prompt-inject"))
    })
  })
})

describe("discoverSlots", () => {
  test("prefers a script over a template over raw text", () => {
    const root = tempDir()
    writeFile(root, "prompt.md", "text")
    writeFile(root, "prompt.hbs", "template")
    writeFile(root, "prompt.ts", "export default () => 'script'")

    const slots = discoverSlots([root])
    expect(slots.get("prompt")?.path).toBe(join(root, "prompt.ts"))
  })

  test("prefers hbs over md within one root", () => {
    const root = tempDir()
    writeFile(root, "prompt.md", "text")
    writeFile(root, "prompt.hbs", "template")
    expect(discoverSlots([root]).get("prompt")?.path).toBe(join(root, "prompt.hbs"))
  })

  test("lets the first root win for a slot name", () => {
    const project = tempDir()
    const global = tempDir()
    writeFile(project, "prompt.hbs", "project")
    writeFile(global, "prompt.hbs", "global")
    writeFile(global, "compaction.tail.md", "global only")

    const slots = discoverSlots([project, global])
    expect(slots.get("prompt")?.path).toBe(join(project, "prompt.hbs"))
    expect(slots.get("compaction.tail")?.path).toBe(join(global, "compaction.tail.md"))
  })

  test("ignores subdirectories, unknown extensions and non-slot names", () => {
    const root = tempDir()
    writeFile(root, "partials/header.hbs", "partial")
    writeFile(root, "sections/role.hbs", "section")
    writeFile(root, "prompt.yaml", "yaml")
    writeFile(root, "system.hbs", "no longer a slot")
    writeFile(root, "tail.hbs", "no longer a slot")
    expect(discoverSlots([root]).size).toBe(0)
  })

  test("reports files that are not slot names, but not dotfiles", () => {
    const root = tempDir()
    writeFile(root, "notes.md", "notes")
    writeFile(root, ".hidden.md", "hidden")
    writeFile(root, "README.md", "readme")

    const names = unknownFiles([root])
      .map((entry) => entry.name)
      .sort()
    expect(names).toEqual(["README.md", "notes.md"])
  })

  test("returns an empty map for a missing root", () => {
    expect(discoverSlots([join(tempDir(), "missing")]).size).toBe(0)
  })
})

describe("resolveSlot", () => {
  test("uses an explicit config path relative to the session directory", () => {
    const root = tempDir()
    const base = join(root, "session")
    writeFile(base, "custom/prompt.md", "explicit")

    const file = resolveSlot("prompt", [], { prompt: "custom/prompt.md" }, base)
    expect(file?.path).toBe(join(base, "custom", "prompt.md"))
    expect(file?.slot.kind).toBe("static")
  })

  test("ignores an explicit path for a name that is not a slot", () => {
    expect(resolveSlot("README", [], { README: "x.md" }, tempDir())).toBeUndefined()
  })
})

describe("extension helpers", () => {
  test("classifies scripts and reports the bare extension", () => {
    expect(isScript("/a/prompt.ts")).toBe(true)
    expect(isScript("/a/prompt.mjs")).toBe(true)
    expect(isScript("/a/prompt.hbs")).toBe(false)
    expect(extensionOf("/a/prompt.jinja2")).toBe("jinja2")
    expect(partialRoots(["/a"])).toEqual(["/a/partials"])
  })
})

describe("contentDigest", () => {
  test("is a short hex digest of the file bytes", () => {
    const root = tempDir()
    const path = writeFile(root, "a.hbs", "hello")
    const digest = contentDigest(path)
    expect(digest).toHaveLength(16)
    expect(digest).toBe(contentDigest(path))
    expect(digest).not.toBe(contentDigest(writeFile(root, "b.hbs", "hello!")))
    expect(contentDigest(join(root, "missing.hbs"))).toBeUndefined()
  })

  test("changes when the bytes change, not when only the mtime does", () => {
    const root = tempDir()
    const path = writeFile(root, "a.hbs", "first")
    const before = contentDigest(path)
    utimesSync(path, new Date(), new Date(Date.now() + 60_000))
    expect(contentDigest(path)).toBe(before)
    writeFileSync(path, "second")
    expect(contentDigest(path)).not.toBe(before)
  })
})

describe("slotDigest", () => {
  test("changes when a slot file's bytes change", () => {
    const root = tempDir()
    const path = writeFile(root, "prompt.hbs", "one")
    const file = discoverSlots([root]).get("prompt")
    if (!file) throw new Error("fixture slot missing")
    const before = slotDigest([file])
    writeFileSync(path, "two")
    expect(slotDigest([file])).not.toBe(before)
  })
})

describe("partialDigest", () => {
  test("is empty without partials and changes when one changes", () => {
    const root = tempDir()
    expect(partialDigest([root])).toBe("")

    writeFile(root, "partials/header.hbs", "ONE")
    const first = partialDigest([root])
    expect(first).not.toBe("")
    expect(partialDigest([root])).toBe(first)

    writeFile(root, "partials/header.hbs", "TWO!")
    expect(partialDigest([root])).not.toBe(first)
  })

  test("tracks added and removed partials", () => {
    const root = tempDir()
    writeFile(root, "partials/keep.hbs", "KEEP")
    const before = partialDigest([root])

    writeFile(root, "partials/extra.hbs", "EXTRA")
    const withExtra = partialDigest([root])
    expect(withExtra).not.toBe(before)

    writeFileSync(join(root, "partials", "extra.hbs"), "")
    // An empty file still holds a name: the digest lists the set of partials.
    expect(partialDigest([root])).not.toBe(withExtra)
  })

  test("covers nested partials, which the Jinja2/Liquid/EJS loaders also resolve", () => {
    const root = tempDir()
    writeFile(root, "partials/outer.hbs", "OUTER")
    const before = partialDigest([root])

    writeFile(root, "partials/shared/inner.hbs", "INNER")
    expect(partialDigest([root])).not.toBe(before)

    const nested = partialDigest([root])
    writeFile(root, "partials/shared/inner.hbs", "INNER v2")
    expect(partialDigest([root])).not.toBe(nested)
  })
})
