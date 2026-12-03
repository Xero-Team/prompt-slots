import { describe, expect, test } from "bun:test"
import type { Message } from "@opencode/ai/effect"
import { matchPass, pathForms, touchedPaths, type RequestMatch } from "../src/match"
import { globMatch } from "../src/patterns"

describe("globMatch", () => {
  test("matches literal text and whole strings only", () => {
    expect(globMatch("read", "read")).toBe(true)
    expect(globMatch("read", "reader")).toBe(false)
    expect(globMatch("read", "pread")).toBe(false)
  })

  test("treats `*` as any run of characters, separators included", () => {
    expect(globMatch("*", "anything/at/all")).toBe(true)
    expect(globMatch("tool.*", "tool.read")).toBe(true)
    expect(globMatch("tool.*", "tool.mcp__server.search")).toBe(true)
    expect(globMatch("*status*", "git.status.short")).toBe(true)
    expect(globMatch("src/*.ts", "src/a/b.ts")).toBe(true)
    expect(globMatch("src/*.ts", "src/a/b.js")).toBe(false)
  })

  test("escapes regular-expression metacharacters", () => {
    expect(globMatch("a.b", "a.b")).toBe(true)
    expect(globMatch("a.b", "axb")).toBe(false)
    expect(globMatch("a+b", "a+b")).toBe(true)
    expect(globMatch("(x)", "(x)")).toBe(true)
    expect(globMatch("[x]", "[x]")).toBe(true)
  })
})

describe("pathForms", () => {
  test("keeps a relative path and adds the absolute form it resolves to", () => {
    expect(pathForms("src/index.ts", "/project")).toEqual(["src/index.ts", "/project/src/index.ts"])
    expect(pathForms("  src/index.ts  ", "/project")).toEqual(["src/index.ts", "/project/src/index.ts"])
    expect(pathForms("", "/project")).toEqual([])
  })

  test("returns the absolute path and its project-relative counterpart", () => {
    expect(pathForms("/project/src/index.ts", "/project")).toEqual(["/project/src/index.ts", "src/index.ts"])
    expect(pathForms("/project/src/index.ts", "/project/")).toEqual(["/project/src/index.ts", "src/index.ts"])
  })

  test("does not produce a relative form outside the base or at the base itself", () => {
    expect(pathForms("/elsewhere/file.ts", "/project")).toEqual(["/elsewhere/file.ts"])
    expect(pathForms("/project", "/project")).toEqual(["/project"])
  })

  test("normalizes Windows separators", () => {
    expect(pathForms("/project/src\\index.ts", "/project")).toEqual(["/project/src/index.ts", "src/index.ts"])
    expect(pathForms("src\\index.ts", "/project")).toEqual(["src/index.ts", "/project/src/index.ts"])
  })
})

/** Minimal assistant message carrying tool calls; only the fields the matcher reads. */
function toolCalls(...inputs: unknown[]): Message {
  return {
    role: "assistant",
    content: inputs.map((input, index) => ({ type: "tool-call", id: `call_${index}`, name: "read", input })),
  } as unknown as Message
}

describe("touchedPaths", () => {
  test("collects path-shaped arguments from tool calls", () => {
    const messages = [toolCalls({ filePath: "/project/a.ts" }, { path: "/project/b.ts" })]
    const paths = touchedPaths(messages, "/project")
    expect(paths).toContain("/project/a.ts")
    expect(paths).toContain("a.ts")
    expect(paths).toContain("/project/b.ts")
  })

  test("walks nested objects and arrays up to the depth bound", () => {
    const messages = [toolCalls({ options: { files: ["/project/one.ts", "/project/two.ts"] } })]
    const paths = touchedPaths(messages, "/project")
    expect(paths).toContain("/project/one.ts")
    expect(paths).toContain("/project/two.ts")
    expect(paths).toContain("one.ts")
  })

  test("ignores strings that are not stored under a path-like key", () => {
    const messages = [toolCalls({ query: "/project/a.ts", path: "/project/b.ts" })]
    expect(touchedPaths(messages, "/project")).toEqual(["/project/b.ts", "b.ts"])
  })

  test("emits both forms for a relative tool argument", () => {
    const messages = [toolCalls({ path: "src/new.ts" })]
    expect(touchedPaths(messages, "/project")).toEqual(["src/new.ts", "/project/src/new.ts"])
  })

  test("deduplicates forms and reports the newest call first", () => {
    const messages = [toolCalls({ path: "/project/old.ts" }), toolCalls({ path: "/project/new.ts" })]
    const paths = touchedPaths(messages, "/project")
    expect(paths).toEqual(["/project/new.ts", "new.ts", "/project/old.ts", "old.ts"])
  })

  test("ignores messages with no tool calls and an absent transcript", () => {
    expect(touchedPaths(undefined, "/project")).toEqual([])
    expect(
      touchedPaths([{ role: "user", content: [{ type: "text", text: "hi" }] } as unknown as Message], "/project"),
    ).toEqual([])
  })
})

const request: RequestMatch = {
  tools: ["read", "edit", "mcp__server.search"],
  model: "anthropic/claude-sonnet-4",
  agent: "build",
  paths: ["/project/src/index.ts", "src/index.ts"],
}

describe("matchPass", () => {
  test("an absent or empty predicate always passes", () => {
    expect(matchPass(undefined, request)).toBe(true)
    expect(matchPass({}, request)).toBe(true)
    expect(matchPass({ tools: [], paths: [] }, request)).toBe(true)
  })

  test("tools require every pattern to match an available tool", () => {
    expect(matchPass({ tools: ["read"] }, request)).toBe(true)
    expect(matchPass({ tools: ["mcp__*"] }, request)).toBe(true)
    expect(matchPass({ tools: ["read", "edit"] }, request)).toBe(true)
    expect(matchPass({ tools: ["read", "bash"] }, request)).toBe(false)
  })

  test("model matches the qualified name or the bare id", () => {
    expect(matchPass({ model: "anthropic/*" }, request)).toBe(true)
    expect(matchPass({ model: "claude-sonnet-4" }, request)).toBe(true)
    expect(matchPass({ model: "anthropic/claude-sonnet-4" }, request)).toBe(true)
    expect(matchPass({ model: "openai/*" }, request)).toBe(false)
    expect(matchPass({ model: "*" }, { tools: [], paths: [] })).toBe(false)
  })

  test("agent matches the running agent", () => {
    expect(matchPass({ agent: "build" }, request)).toBe(true)
    expect(matchPass({ agent: "plan" }, request)).toBe(false)
    expect(matchPass({ agent: "*" }, { tools: [], paths: [] })).toBe(false)
  })

  test("paths need one touched path to match one pattern", () => {
    expect(matchPass({ paths: ["src/*.ts"] }, request)).toBe(true)
    // `*` crosses separators, so `**` is no different from `*`.
    expect(matchPass({ paths: ["/project/**/index.ts"] }, request)).toBe(true)
    expect(matchPass({ paths: ["/project/index.ts"] }, request)).toBe(false)
    expect(matchPass({ paths: ["docs/*"] }, request)).toBe(false)
    expect(matchPass({ paths: ["docs/*", "src/index.ts"] }, request)).toBe(true)
  })

  test("a relative tool path still matches an absolute pattern", () => {
    const relative = pathForms("src/index.ts", "/project")
    expect(matchPass({ paths: ["/project/src/*.ts"] }, { tools: [], paths: relative })).toBe(true)
    expect(matchPass({ paths: ["src/index.ts"] }, { tools: [], paths: relative })).toBe(true)
  })

  test("a malformed predicate never enables a section by accident", () => {
    const asMatch = (value: unknown): Parameters<typeof matchPass>[0] => value as Parameters<typeof matchPass>[0]
    // Not an object: there is no predicate at all.
    expect(matchPass(asMatch("tools"), request)).toBe(true)
    // A list that is not an array declares nothing.
    expect(matchPass(asMatch({ tools: "read" }), request)).toBe(true)
    // A scalar predicate that cannot be read fails closed.
    expect(matchPass(asMatch({ model: 5 }), request)).toBe(false)
    expect(matchPass(asMatch({ agent: 5 }), request)).toBe(false)
  })

  test("every declared field must hold", () => {
    expect(matchPass({ tools: ["read"], model: "anthropic/*", agent: "build" }, request)).toBe(true)
    expect(matchPass({ tools: ["read"], agent: "plan" }, request)).toBe(false)
  })
})
