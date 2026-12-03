import { describe, expect, test } from "bun:test"
import { PromptSlotsRpc } from "../src/rpc"
import { buildStatus, emptyStatus } from "../src/status"
import type { SectionAudit } from "../src/cache"

const audit: SectionAudit = {
  id: "role",
  tier: "immutable",
  scope: "stable",
  chars: 40,
  tokens: 10,
  hash: "abcdef0123456789",
  cached: true,
}

describe("buildStatus", () => {
  test("sums section tokens and copies the audit fields", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [audit, { ...audit, id: "tone", tokens: 5 }],
      entries: 2,
    })
    expect(status.sections.map((section) => section.id)).toEqual(["role", "tone"])
    expect(status.sections[0]).toEqual({
      id: "role",
      tier: "immutable",
      scope: "stable",
      chars: 40,
      tokens: 10,
      hash: "abcdef0123456789",
      cached: true,
    })
    expect(status.tokens).toBe(15)
    expect(status.entries).toBe(2)
    expect(status.cache).toBeUndefined()
    expect(status.break).toBeUndefined()
  })

  test("derives the cache hit ratio from read and uncached prompt tokens", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "append",
      audits: [],
      entries: 0,
      usage: { input: 250, output: 10, reasoning: 0, cache: { read: 750, write: 0 } },
    })
    expect(status.cache).toEqual({ read: 750, prompt: 1000, hitRatio: 0.75 })
    expect(status.tokens).toBe(0)
  })

  test("reports a zero ratio when the request carried no prompt tokens", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [],
      entries: 0,
      usage: { input: 0, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    expect(status.cache).toEqual({ read: 0, prompt: 0, hitRatio: 0 })
  })

  test("includes the cache-break diagnosis when one exists", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [],
      entries: 0,
      diagnosis: { frame: 3, tokenDrop: 1200, reason: "system changed" },
    })
    expect(status.break).toEqual({ frame: 3, tokenDrop: 1200, reason: "system changed" })
  })

  test("carries skipped sections and compaction retention", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [audit],
      skipped: [
        { id: "gated", reason: "when" },
        { id: "missing", reason: "file-missing", detail: "file not found: nope.hbs" },
      ],
      entries: 0,
      compaction: { before: 50_000, after: 25_000, retained: 0.5 },
    })
    expect(status.skipped).toEqual([
      { id: "gated", reason: "when" },
      { id: "missing", reason: "file-missing", detail: "file not found: nope.hbs" },
    ])
    expect(status.compaction).toEqual({ before: 50_000, after: 25_000, retained: 0.5 })
  })

  test("omits skipped and compaction when there is nothing to report", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [],
      entries: 0,
    })
    expect(status.skipped).toBeUndefined()
    expect(status.compaction).toBeUndefined()
    expect(status.cost).toBeUndefined()
    expect(status.budget).toBeUndefined()
  })

  test("prices each usage counter on its own and bills reasoning as output", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [],
      entries: 0,
      usage: { input: 1_000, output: 500, reasoning: 500, cache: { read: 10_000, write: 200 } },
      pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    })
    // 1000/1e6*3 = .003, (500+500)/1e6*15 = .015, 10000/1e6*.3 = .003, 200/1e6*3.75 = .00075
    expect(status.cost).toEqual({
      input: 0.003,
      output: 0.015,
      cacheRead: 0.003,
      cacheWrite: 0.00075,
      total: 0.02175,
    })
  })

  test("needs both usage and pricing before it reports a cost", () => {
    const usage = { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    const pricing = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }
    expect(
      buildStatus({ sessionID: "s", directory: "/p", mode: "replace", audits: [], entries: 0, usage }).cost,
    ).toBeUndefined()
    expect(
      buildStatus({ sessionID: "s", directory: "/p", mode: "replace", audits: [], entries: 0, pricing }).cost,
    ).toBeUndefined()
  })

  test("carries the budget report through", () => {
    const status = buildStatus({
      sessionID: "ses_test",
      directory: "/project",
      mode: "replace",
      audits: [audit],
      entries: 0,
      budget: { limit: 8_000, used: 6_400 },
    })
    expect(status.budget).toEqual({ limit: 8_000, used: 6_400 })
  })
})

describe("emptyStatus", () => {
  test("describes a session that has not assembled a request yet", () => {
    expect(emptyStatus("ses_new", "/project", "replace")).toEqual({
      sessionID: "ses_new",
      directory: "/project",
      mode: "replace",
      sections: [],
      tokens: 0,
      entries: 0,
    })
  })
})

describe("PromptSlotsRpc", () => {
  test("declares one status method keyed by session and no events", () => {
    expect(PromptSlotsRpc.id).toBe("prompt-slots")
    expect(Object.keys(PromptSlotsRpc.methods)).toEqual(["status"])
    expect(PromptSlotsRpc.events).toEqual({})

    const method = PromptSlotsRpc.methods.status
    expect(method.input).toMatchObject({ required: ["sessionID"], additionalProperties: false })
    expect(method.output).toMatchObject({
      required: ["sessionID", "directory", "mode", "sections", "tokens", "entries"],
    })
  })
})
