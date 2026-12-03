import type { Plugin } from "@opencode/plugin"
import { SectionCache } from "./cache"
import { report } from "./log"

/**
 * Durable backing for immutable section text.
 *
 * Immutable sections are byte-identical across sessions by construction, so
 * their rendered text is worth keeping across restarts. The store is keyed by
 * the same influence signature the in-memory memo uses, which already contains
 * the file mtime, flags, plugin version and locale: a stale entry simply stops
 * matching and is never read.
 *
 * Reads are hydrated once during `setup`; writes are queued and fire-and-forget
 * so a slow storage backend cannot delay a model request. Only the immutable
 * tier is persisted — stable text is session-keyed and would leak one session's
 * environment into another.
 */
const PREFIX = "section/"
const PAGE = 100
const MAX_ENTRIES = 256

export async function openSectionCache(ctx: Plugin.Context): Promise<SectionCache> {
  const initial = new Map<string, string>()

  try {
    let after: string | undefined
    for (;;) {
      const page = await ctx.storage.scan({ prefix: PREFIX, limit: PAGE, ...(after ? { after } : {}) })
      for (const entry of page.entries) {
        if (typeof entry.value === "string") initial.set(entry.key.slice(PREFIX.length), entry.value)
      }
      // A backend that keeps returning the same cursor would spin here and hang
      // `setup`, so stop as soon as the cursor stops advancing.
      if (page.next === undefined || page.next === after) break
      after = page.next
    }
  } catch (error) {
    report("section store", error)
  }

  // The in-memory memo bounds itself, and every durable eviction is forgotten
  // from storage. Entries left over from earlier runs are bounded here during
  // hydration, so the store cannot grow with every signature ever rendered.
  const initialEntries = [...initial].slice(0, MAX_ENTRIES)
  const overflow = [...initial.keys()].slice(MAX_ENTRIES)

  let queue: Promise<void> = Promise.resolve()
  const enqueue = (job: () => Promise<unknown>): void => {
    queue = queue
      .then(job)
      .then(() => undefined)
      .catch((error: unknown) => {
        report("section store write", error)
      })
  }

  for (const key of overflow) enqueue(() => ctx.storage.remove(PREFIX + key))

  return new SectionCache({
    initial: initialEntries,
    persist: (key, value) => {
      enqueue(() => ctx.storage.set(PREFIX + key, value))
    },
    forget: (key) => {
      enqueue(() => ctx.storage.remove(PREFIX + key))
    },
  })
}
