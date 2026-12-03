import { describe, expect, test } from "bun:test"
import {
  CACHE_TIERS,
  SectionCache,
  cacheTier,
  digest,
  estimateTokens,
  influenceSignature,
  isCacheTier,
  sectionAudit,
  validateTier,
  variableExpressions,
} from "../src/cache"

describe("cache tiers", () => {
  test("isCacheTier accepts exactly the three known tiers", () => {
    for (const tier of CACHE_TIERS) expect(isCacheTier(tier)).toBe(true)
    expect(isCacheTier("ephemeral")).toBe(false)
    expect(isCacheTier(undefined)).toBe(false)
    expect(isCacheTier(3)).toBe(false)
  })

  test("cacheTier defaults to stable and forces volatile on dynamic scope", () => {
    expect(cacheTier({})).toBe("stable")
    expect(cacheTier({ scope: "stable" })).toBe("stable")
    expect(cacheTier({ cache: "immutable" })).toBe("immutable")
    expect(cacheTier({ scope: "dynamic", cache: "immutable" })).toBe("volatile")
  })

  test("validateTier rejects contradictions and a volatile section without a reason", () => {
    expect(validateTier({ id: "x", scope: "dynamic", cache: "immutable" })).toContain("implies cache volatile")
    expect(validateTier({ id: "x", cache: "volatile" })).toContain("requires a reason")
    expect(validateTier({ id: "x", cache: "volatile", reason: "clock" })).toBeUndefined()
    expect(validateTier({ id: "x", scope: "dynamic" })).toBeUndefined()
    expect(validateTier({ id: "x", cache: "immutable" })).toBeUndefined()
    // An unreadable scope must not be coerced to `stable`: the audit carries it as a union.
    expect(validateTier({ id: "x", scope: "bogus" as "stable" })).toContain("unknown scope bogus")
    // A config-level default of volatile still requires a reason.
    expect(validateTier({ id: "x" }, "volatile")).toContain("requires a reason")
    expect(validateTier({ id: "x", reason: "clock" }, "volatile")).toBeUndefined()
  })
})

describe("variableExpressions", () => {
  test("ignores comments and block helpers, finds plain interpolations", () => {
    expect(variableExpressions("{{!-- a comment --}}\n# Title\n{{#if features.x}}yes{{/if}}")).toHaveLength(0)
    expect(variableExpressions("cwd={{env.cwd}}")).toEqual(["{{env.cwd}}"])
    expect(variableExpressions("{{ now.iso }}")).toEqual(["{{ now.iso }}"])
    // Jinja control tags also read variables, so both opening and closing tags count.
    expect(variableExpressions("{% if features.x %}yes{% endif %}")).toHaveLength(2)
  })

  test("treats `else` branches as control flow, not interpolations", () => {
    expect(variableExpressions("{{#if features.x}}A{{else}}B{{/if}}")).toEqual([])
    expect(variableExpressions("{{#if features.x}}A{{~else~}}B{{/if}}")).toEqual([])
    expect(variableExpressions("{{#if a}}A{{else if b}}B{{/if}}")).toEqual([])
    // The name is only special at the start of the tag.
    expect(variableExpressions("{{elsewhere}}")).toEqual(["{{elsewhere}}"])
  })

  test("a pure prose section has no expressions", () => {
    expect(variableExpressions("## Safety\n\nDo not revert changes.")).toEqual([])
  })
})

describe("digest and influence signatures", () => {
  test("digest is stable, short and order-sensitive", () => {
    expect(digest({ a: 1 })).toBe(digest({ a: 1 }))
    expect(digest({ a: 1 })).toHaveLength(16)
    expect(digest({ a: 1, b: 2 })).not.toBe(digest({ b: 2, a: 1 }))
  })

  test("immutable signatures ignore session/model/env; stable ones include them", () => {
    const base = {
      id: "role",
      filePath: "/x/role.hbs",
      fileHash: "abcdef0123456789",
      flags: {},
      version: "1",
      locale: "en-US",
      model: { id: "m1", provider: "p", variant: "default" },
      session: { id: "s1", agent: "build" },
      env: { cwd: "/a", workspaceRoot: "/a", isGitRepo: true },
    }
    const changed = { ...base, model: { ...base.model, id: "m2" }, session: { id: "s2", agent: "build" } }
    expect(influenceSignature({ ...base, tier: "immutable" })).toBe(
      influenceSignature({ ...changed, tier: "immutable" }),
    )
    expect(influenceSignature({ ...base, tier: "stable" })).not.toBe(influenceSignature({ ...changed, tier: "stable" }))
  })

  test("a stable signature includes the time zone the clock is rendered in", () => {
    const base = {
      id: "environment",
      filePath: "/x/environment.hbs",
      fileHash: "abcdef0123456789",
      flags: {},
      version: "1",
      locale: "en-US",
      timezone: "UTC",
    }
    expect(influenceSignature({ ...base, tier: "stable" })).not.toBe(
      influenceSignature({ ...base, timezone: "Asia/Tokyo", tier: "stable" }),
    )
    // Immutable text is rendered with a frozen clock, so the zone is not part of it.
    expect(influenceSignature({ ...base, tier: "immutable" })).toBe(
      influenceSignature({ ...base, timezone: "Asia/Tokyo", tier: "immutable" }),
    )
  })

  test("a file edit changes the signature", () => {
    const args = {
      id: "role",
      filePath: "/x/role.hbs",
      flags: {},
      tier: "immutable" as const,
      version: "1",
      locale: "en-US",
    }
    expect(influenceSignature({ ...args, fileHash: "aaa" })).not.toBe(influenceSignature({ ...args, fileHash: "bbb" }))
  })
})

describe("SectionCache and audits", () => {
  test("stores, reads and clears memoized text", () => {
    const memo = new SectionCache()
    expect(memo.has("k")).toBe(false)
    memo.set("k", "text")
    expect(memo.get("k")).toBe("text")
    expect(memo.size).toBe(1)
    memo.clear()
    expect(memo.has("k")).toBe(false)
  })

  test("bounds the entry count so a long-running service cannot grow forever", () => {
    const memo = new SectionCache()
    for (let i = 0; i < 300; i += 1) memo.set(`key-${i}`, "x")
    expect(memo.size).toBeLessThanOrEqual(256)
  })

  test("persists only durable entries and hydrates them back", () => {
    const persisted: Array<[string, string]> = []
    const memo = new SectionCache({ persist: (key, value) => persisted.push([key, value]) })

    memo.set("durable", "text", true)
    memo.set("volatile-in-memory", "text")
    expect(persisted).toEqual([["durable", "text"]])

    const restored = new SectionCache({ initial: persisted })
    expect(restored.get("durable")).toBe("text")
    expect(restored.get("volatile-in-memory")).toBeUndefined()
  })

  test("clear drops memory but keeps durable entries", () => {
    const memo = new SectionCache({ persist: () => undefined })
    memo.set("durable", "text", true)
    memo.set("memory", "text")

    memo.clear()
    expect(memo.get("durable")).toBe("text")
    expect(memo.get("memory")).toBeUndefined()
  })

  test("eviction forgets a durable entry it drops from memory", () => {
    const forgotten: string[] = []
    const memo = new SectionCache({ forget: (key) => forgotten.push(key) })
    for (let i = 0; i < 257; i += 1) memo.set(`key-${i}`, "x", true)
    expect(forgotten).toEqual(["key-0"])
  })

  test("a later non-durable write keeps an entry durable", () => {
    const persisted: string[] = []
    let forgetful = 0
    const memo = new SectionCache({
      persist: (key) => persisted.push(key),
      forget: () => {
        forgetful += 1
      },
    })
    memo.set("k", "first", true)
    memo.set("k", "second")
    expect(persisted).toEqual(["k"])
    memo.clear()
    expect(memo.get("k")).toBe("second")
    expect(forgetful).toBe(0)
  })

  test("sectionAudit records chars, tokens, hash and tier", () => {
    const audit = sectionAudit("role", "immutable", "stable", "ABCD", true)
    expect(audit.id).toBe("role")
    expect(audit.tier).toBe("immutable")
    expect(audit.chars).toBe(4)
    expect(audit.tokens).toBe(estimateTokens(4))
    expect(audit.cached).toBe(true)
    expect(audit.hash).toHaveLength(16)
    expect(estimateTokens(9)).toBe(3)
  })
})
