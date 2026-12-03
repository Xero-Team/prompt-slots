import { describe, expect, test } from "bun:test"
import { CacheBreakDetector, MIN_CACHE_MISS_TOKENS, systemText, type PrefixFrame } from "../src/cacheBreak"
import { withoutConsoleErrors } from "./helpers"
import type { UsageInfo } from "../src/providers"

const model = { providerID: "anthropic", id: "claude-sonnet-4-5" }

function usage(cacheRead: number): UsageInfo {
  return { input: 100, output: 50, reasoning: 0, cache: { read: cacheRead, write: 0 } }
}

function frame(overrides: Partial<PrefixFrame> = {}): PrefixFrame {
  return {
    systemText: "SYSTEM",
    tools: { read: { description: "Read a file" } },
    sectionHashes: { role: "aaa", environment: "bbb" },
    model,
    usage: usage(50_000),
    ...overrides,
  }
}

/**
 * The detector aligns a frame's usage one step behind its prefix: frame i
 * carries U(i-1). A drop between U(i-2) and U(i-1) is blamed on P(i-2) → P(i-1),
 * so a test that changes the prefix must record the change one frame before the
 * usage drop.
 */
function threeFrames(detector: CacheBreakDetector, changed: Partial<PrefixFrame> = {}): void {
  detector.record("s1", frame({ usage: usage(50_000) }))
  detector.record("s1", frame({ usage: usage(50_000), ...changed }))
}

describe("CacheBreakDetector", () => {
  test("no diagnosis until two aligned frames plus a carrying frame exist", () => {
    const detector = new CacheBreakDetector()
    expect(detector.record("s1", frame())).toBeUndefined()
    expect(detector.record("s1", frame())).toBeUndefined()
  })

  test("a sharp cache-read drop is attributed to the prefix change that produced it", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, { systemText: "SYSTEM v2" })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000), systemText: "SYSTEM v2" }))
      expect(diagnosis).toBeDefined()
      expect(diagnosis?.tokenDrop).toBe(40_000)
      expect(diagnosis?.cacheRead).toBe(10_000)
      expect(diagnosis?.attribution.systemChanged).toBe(true)
      expect(diagnosis?.attribution.changedSections).toEqual([])
      expect(diagnosis?.reason).toContain("system prompt changed")
    })
  })

  test("the blamed frame is the one whose prefix change caused the drop", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, { systemText: "SYSTEM v2" })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000), systemText: "SYSTEM v2" }))
      // Frames: #1 SYSTEM, #2 SYSTEM v2 (blamed), #3 SYSTEM v2 (carries the drop).
      expect(diagnosis?.frame).toBe(2)
      expect(diagnosis?.prevCacheRead).toBe(50_000)
      expect(diagnosis?.cacheRead).toBe(10_000)
    })
  })

  test("a model switch is named in the attribution", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, { model: { providerID: "openai", id: "gpt" } })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000) }))
      expect(diagnosis?.attribution.modelChanged).toBe(true)
      expect(diagnosis?.reason).toContain("model changed")
    })
  })

  test("a changed section hash is named", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, { sectionHashes: { role: "aaa", environment: "CHANGED" } })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000) }))
      expect(diagnosis?.attribution.changedSections).toEqual(["environment"])
      expect(diagnosis?.reason).toContain("environment")
    })
  })

  test("a removed section is named too", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, { sectionHashes: { role: "aaa" } })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000) }))
      expect(diagnosis?.attribution.changedSections).toEqual(["environment"])
    })
  })

  test("an unchanged prompt reports a server-side/TTL cause", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector)
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000) }))
      expect(diagnosis?.attribution.systemChanged).toBe(false)
      expect(diagnosis?.attribution.toolsChanged).toBe(false)
      expect(diagnosis?.attribution.modelChanged).toBe(false)
      expect(diagnosis?.reason).toContain("server-side")
    })
  })

  test("small drops and relative-variance drops are ignored", () => {
    const small = new CacheBreakDetector()
    small.record("s1", frame({ usage: usage(50_000) }))
    small.record("s1", frame({ usage: usage(50_000) }))
    expect(small.record("s1", frame({ usage: usage(50_000 - MIN_CACHE_MISS_TOKENS + 1) }))).toBeUndefined()

    const ratio = new CacheBreakDetector()
    ratio.record("s2", frame({ usage: usage(50_000) }))
    ratio.record("s2", frame({ usage: usage(50_000) }))
    // A 4% relative drop stays under the ratio threshold.
    expect(ratio.record("s2", frame({ usage: usage(48_000) }))).toBeUndefined()
  })

  test("tool description changes are attributed", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, { tools: { read: { description: "Read a file (v2)" } } })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000) }))
      expect(diagnosis?.attribution.toolsChanged).toBe(true)
      expect(diagnosis?.reason).toContain("tool descriptions changed")
    })
  })

  test("tool input schema changes are attributed too", () => {
    const detector = new CacheBreakDetector()
    threeFrames(detector, {
      tools: {
        read: {
          description: "Read a file",
          input: { type: "object", properties: { path: { description: "v2" } } },
        },
      },
    })
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000) }))
      expect(diagnosis?.attribution.toolsChanged).toBe(true)
      expect(diagnosis?.reason).toContain("tool descriptions changed")
    })
  })

  test("reordered schema keys alone are not a tool change", () => {
    const detector = new CacheBreakDetector()
    const tools = (input: unknown) => ({ read: { description: "Read a file", input } })
    const first = { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } } }
    const reordered = { properties: { limit: { type: "number" }, path: { type: "string" } }, type: "object" }

    detector.record("s1", frame({ usage: usage(50_000), systemText: "S", tools: tools(first) }))
    detector.record("s1", frame({ usage: usage(50_000), systemText: "S2", tools: tools(reordered) }))
    withoutConsoleErrors(() => {
      const diagnosis = detector.record("s1", frame({ usage: usage(10_000), systemText: "S2", tools: tools(first) }))
      expect(diagnosis?.attribution.systemChanged).toBe(true)
      expect(diagnosis?.attribution.toolsChanged).toBe(false)
    })
  })

  test("compaction reports retained cache instead of silently resetting", () => {
    const detector = new CacheBreakDetector()
    detector.record("s1", frame({ usage: usage(50_000) }))
    detector.record("s1", frame({ usage: usage(50_000) }))
    detector.notifyCompaction("s1")
    withoutConsoleErrors(() => {
      // The compaction call's own step comes first and is skipped.
      expect(detector.record("s1", frame({ usage: usage(1_000) }))).toBeUndefined()
      expect(detector.lastCompaction("s1")).toBeUndefined()
      // The next stable step is compared against the pre-compaction reading.
      expect(detector.record("s1", frame({ usage: usage(25_000) }))).toBeUndefined()
    })
    expect(detector.lastCompaction("s1")).toEqual({
      sessionID: "s1",
      before: 50_000,
      after: 25_000,
      retained: 0.5,
    })
  })

  test("sessions are isolated and reset clears state", () => {
    const detector = new CacheBreakDetector()
    detector.record("a", frame({ usage: usage(50_000) }))
    detector.record("b", frame({ usage: usage(50_000) }))
    detector.record("a", frame({ usage: usage(50_000), systemText: "changed" }))
    detector.record("b", frame({ usage: usage(50_000) }))
    withoutConsoleErrors(() => {
      expect(detector.record("a", frame({ usage: usage(10_000), systemText: "changed" }))).toBeDefined()
      expect(detector.record("b", frame({ usage: usage(10_000) }))?.reason).toContain("server-side")
    })
    detector.reset()
    expect(detector.record("a", frame({ usage: usage(50_000) }))).toBeUndefined()
  })
})

describe("systemText", () => {
  test("joins every system part, native sources included", () => {
    // The prefix a provider caches is the whole system array, so a change in a
    // native instruction source must reach the hash as well.
    expect(systemText([{ text: "native" }, { text: "sections" }])).toBe("native\n\nsections")
    expect(systemText([])).toBe("")
  })
})
