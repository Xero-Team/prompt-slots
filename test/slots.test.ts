import { describe, expect, test } from "bun:test"
import { PATTERN_FIELDS, STATIC_SLOTS, isDisabled, isSlotPattern, parseSlotName } from "../src/slots"

describe("parseSlotName", () => {
  test("accepts every static slot name", () => {
    for (const name of Object.keys(STATIC_SLOTS)) {
      const slot = parseSlotName(name)
      expect(slot?.kind).toBe("static")
      expect(slot?.name).toBe(name)
    }
  })

  test("splits a pattern slot into group, target and field", () => {
    const slot = parseSlotName("tool.read.description")
    expect(slot).toEqual({
      kind: "pattern",
      name: "tool.read.description",
      group: "tool",
      target: "read",
      field: "description",
    })
  })

  test("keeps dots inside the target", () => {
    const slot = parseSlotName("tool.mcp__server.search.result")
    expect(slot?.kind).toBe("pattern")
    if (slot?.kind !== "pattern") throw new Error("expected a pattern slot")
    expect(slot.target).toBe("mcp__server.search")
    expect(slot.field).toBe("result")
  })

  test("accepts every declared group and field pair", () => {
    for (const [group, fields] of Object.entries(PATTERN_FIELDS)) {
      for (const field of fields) {
        const slot = parseSlotName(`${group}.target.${field}`)
        expect(slot?.kind).toBe("pattern")
      }
    }
  })

  test("rejects names that are not slots", () => {
    for (const name of ["README", "tool.read", "tool.read.unknown", "system.extra", "hooks.x.description", "a"]) {
      expect(parseSlotName(name)).toBeUndefined()
    }
  })

  test("parses instruction entries and their keys", () => {
    expect(parseSlotName("entry.review")).toEqual({ kind: "entry", name: "entry.review", key: "review" })
    expect(parseSlotName("entry.git.status")).toEqual({ kind: "entry", name: "entry.git.status", key: "git.status" })
    for (const name of ["entry", "entry.", "entry. has space", "entry.-dash"]) {
      expect(parseSlotName(name)).toBeUndefined()
    }
  })

  test("parses the combine mode suffix on description slots", () => {
    const append = parseSlotName("tool.read.description.append")
    const prepend = parseSlotName("tool.mcp__server.search.description.prepend")
    expect(append).toEqual({
      kind: "pattern",
      name: "tool.read.description.append",
      group: "tool",
      target: "read",
      field: "description",
      mode: "append",
    })
    expect(prepend?.kind === "pattern" ? prepend.target : undefined).toBe("mcp__server.search")
    expect(prepend?.kind === "pattern" ? prepend.mode : undefined).toBe("prepend")
  })

  test("parses parameter overrides with and without a mode", () => {
    expect(parseSlotName("tool.read.parameter.filePath")).toEqual({
      kind: "pattern",
      name: "tool.read.parameter.filePath",
      group: "tool",
      target: "read",
      field: "parameter",
      parameter: "filePath",
    })
    expect(parseSlotName("tool.read.parameter.filePath.append")).toEqual({
      kind: "pattern",
      name: "tool.read.parameter.filePath.append",
      group: "tool",
      target: "read",
      field: "parameter",
      parameter: "filePath",
      mode: "append",
    })
    // `parameter` is only a field marker for tools, and needs a parameter name.
    expect(parseSlotName("tool.read.parameter")).toBeUndefined()
    expect(parseSlotName("agent.reviewer.parameter.x")).toBeUndefined()
  })

  test("keeps a mode-looking target name addressable", () => {
    const slot = parseSlotName("tool.append.description")
    expect(slot?.kind === "pattern" ? slot.target : undefined).toBe("append")
    expect(slot?.kind === "pattern" ? slot.mode : "unset").toBeUndefined()
  })

  test("rejects a combine mode on groups that do not support one", () => {
    // Appending is a tool-description concept; a skill or agent file with the
    // suffix would otherwise be applied as a replacement, which is the opposite
    // of what the name asks for. It stays an unknown file instead.
    expect(parseSlotName("skill.review.content.append")).toBeUndefined()
    expect(parseSlotName("agent.build.description.prepend")).toBeUndefined()
    expect(parseSlotName("skill.review.content")).toEqual({
      kind: "pattern",
      name: "skill.review.content",
      group: "skill",
      target: "review",
      field: "content",
    })
  })
})

describe("isDisabled", () => {
  test("matches exact names and prefixes", () => {
    const disabled = ["tail", "tool.*", "skill.git*"]
    expect(isDisabled("tail", disabled)).toBe(true)
    expect(isDisabled("tool.read.description", disabled)).toBe(true)
    expect(isDisabled("skill.git.status.content", disabled)).toBe(true)
    expect(isDisabled("system", disabled)).toBe(false)
    expect(isDisabled("tool.anything", [])).toBe(false)
  })

  test("treats a bare `*` suffix as a full prefix match", () => {
    expect(isDisabled("tool", ["tool*"])).toBe(true)
    expect(isDisabled("to", ["tool*"])).toBe(false)
  })
})

describe("isSlotPattern", () => {
  test("accepts exact slot names", () => {
    for (const name of [...Object.keys(STATIC_SLOTS), "tool.read.description", "entry.review"]) {
      expect(isSlotPattern(name)).toBe(true)
    }
  })

  test("accepts wildcard prefixes a slot name can start with", () => {
    for (const name of ["tool.*", "agent.*", "skill.*", "entry.*", "tool.re*", "prompt*", "*"]) {
      expect(isSlotPattern(name)).toBe(true)
    }
  })

  test("rejects names the grammar cannot resolve", () => {
    for (const name of ["ghost", "ghost.*", "tools.*", "", "*ghost"]) {
      expect(isSlotPattern(name)).toBe(false)
    }
  })
})
