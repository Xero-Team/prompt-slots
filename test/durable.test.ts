import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { openSectionCache } from "../src/durable"

/**
 * Hydration has to bound the durable store, not only the in-memory memo: an
 * immutable signature changes with every plugin version, locale and content
 * hash, so entries from earlier runs would otherwise accumulate forever.
 */
function hostStorage(keys: string[]): { ctx: Plugin.Context; removed: string[] } {
  const removed: string[] = []
  const ctx = {
    storage: {
      scan: () => Promise.resolve({ entries: keys.map((key) => ({ key: `section/${key}`, value: key })) }),
      set: () => Promise.resolve(),
      remove: (key: string) => {
        removed.push(key)
        return Promise.resolve()
      },
    },
  } as unknown as Plugin.Context
  return { ctx, removed }
}

describe("openSectionCache", () => {
  test("keeps the in-memory bound and removes the overflow from storage", async () => {
    const keys = Array.from({ length: 300 }, (_, index) => `k${index}`)
    const { ctx, removed } = hostStorage(keys)

    const cache = await openSectionCache(ctx)
    await Bun.sleep(0)

    expect(cache.size).toBe(256)
    expect(removed).toHaveLength(44)
    expect(removed).toContain("section/k256")
    expect(removed).not.toContain("section/k0")
  })

  test("leaves a store within the bound untouched", async () => {
    const { ctx, removed } = hostStorage(["only"])

    const cache = await openSectionCache(ctx)
    await Bun.sleep(0)

    expect(cache.get("only")).toBe("only")
    expect(removed).toEqual([])
  })

  test("stops paging when the backend repeats its cursor", async () => {
    // A stuck cursor used to loop forever and hang `setup`; the second page must
    // end hydration instead.
    let calls = 0
    const ctx = {
      storage: {
        scan: () => {
          calls += 1
          return Promise.resolve({ entries: [{ key: "section/stuck", value: "text" }], next: "same" })
        },
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
    } as unknown as Plugin.Context

    const cache = await openSectionCache(ctx)
    expect(cache.get("stuck")).toBe("text")
    expect(calls).toBe(2)
  })
})
