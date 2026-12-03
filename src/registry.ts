import type { Plugin } from "@opencode/plugin"
import { effectiveFlags, type Options } from "./config"
import { buildContext, localeOf, timezoneOf } from "./context"
import { renderFile } from "./content"
import { effectiveSlots, partialDigest, partialRoots, slotDigest, type SlotFile } from "./files"
import { warn } from "./log"
import type { RuntimeSnapshot } from "./providers"
import { isDisabled, parseSlotName } from "./slots"

/**
 * Agent descriptions and skill contents are registry entries, not request
 * fields: a change only reaches the model after the corresponding domain is
 * reloaded. This module renders those slots outside the (synchronous) transform
 * callbacks and reloads a domain when its files change on disk.
 */

type RegistryGroup = "agent" | "skill"

type Snapshot = Map<string, string>

export type RegistryInjector = {
  start: () => void
  stop: () => void
}

export type RegistryInput = {
  options: () => Options
  roots: () => string[]
  version: string
  directory: string
  projectID?: string
  /** Static SDK projection; registry slots have no request to attach to. */
  runtime?: RuntimeSnapshot
}

const WATCH_INTERVAL_MS = 2_000

const FIELDS: Record<RegistryGroup, string> = {
  agent: "description",
  skill: "content",
}

/**
 * The registry slots that should be applied for the current config. `disabled`
 * and `slots` overrides apply here exactly as they do for request-level slots:
 * otherwise a slot the config switched off would still rewrite an agent or
 * skill definition. Overrides are seeded through `effectiveSlots`, so a slot
 * bound by `slots` alone is applied even when no root provides a file for it.
 */
function registrySlots(options: Options, roots: readonly string[], base: string): Map<string, SlotFile> {
  const disabled = options.disabled ?? []
  const out = new Map<string, SlotFile>()
  for (const [name, file] of effectiveSlots(roots, options.slots, base)) {
    if (isDisabled(name, disabled)) continue
    if (file.slot.kind !== "pattern") continue
    if (file.slot.group === "agent" || file.slot.group === "skill") out.set(name, file)
  }
  return out
}

export async function attachRegistry(ctx: Plugin.Context, input: RegistryInput): Promise<RegistryInjector> {
  const snapshot: Record<RegistryGroup, Snapshot> = {
    agent: new Map(),
    skill: new Map(),
  }

  let signature: string | undefined

  const render = async (files: Map<string, SlotFile>, options: Options, roots: readonly string[]): Promise<void> => {
    const partials = partialRoots(roots)

    for (const group of Object.keys(snapshot) as RegistryGroup[]) snapshot[group] = new Map()

    for (const [name, file] of files) {
      const slot = parseSlotName(name)
      if (slot?.kind !== "pattern") continue
      if (slot.group !== "agent" && slot.group !== "skill") continue

      try {
        const context = buildContext({
          slot: name,
          file: file.path,
          sources: [],
          directory: input.directory,
          project: { directory: input.directory, id: input.projectID },
          version: input.version,
          options,
          partialRoots: partials,
          runtime: input.runtime,
        })
        const text = await renderFile(file.path, context)
        if (text !== undefined) snapshot[slot.group].set(name, text)
      } catch (error) {
        warn(`could not render ${file.path}`, error)
      }
    }
  }

  // A removed slot must also take effect, so every domain reloads and replays
  // its transforms from the source data.
  const reload = async (): Promise<void> => {
    const jobs: [RegistryGroup, () => Promise<void>][] = [
      ["agent", () => ctx.agent.reload()],
      ["skill", () => ctx.skill.reload()],
    ]
    await Promise.all(
      jobs.map(async ([group, run]) => {
        try {
          await run()
        } catch (error) {
          warn(`could not reload the ${group} registry`, error)
        }
      }),
    )
  }

  const refresh = async (apply: boolean): Promise<void> => {
    const options = input.options()
    const roots = input.roots()
    const files = registrySlots(options, roots, input.directory)
    // A flag, locale or zone change alters the rendered text without touching a
    // file, so it must invalidate the digest too; otherwise the registry keeps
    // serving text rendered under the previous settings. A partial is a separate
    // file as well, so `partialDigest` covers an edit to an included fragment.
    const digest = [
      slotDigest(files.values()),
      partialDigest(roots),
      input.version,
      localeOf(options),
      timezoneOf(options),
      JSON.stringify(effectiveFlags(options)),
    ].join("|")
    if (digest === signature) return

    // The digest is recorded only after a successful pass: a render that throws
    // unexpectedly must be retried on the next tick, not skipped as unchanged.
    await render(files, options, roots)
    signature = digest
    if (apply) await reload()
  }

  await refresh(false)

  await ctx.agent.transform((editor) => {
    for (const [name, text] of snapshot.agent) {
      const slot = parseSlotName(name)
      if (slot?.kind !== "pattern" || slot.field !== FIELDS.agent) continue
      editor.update(slot.target, (agent) => {
        agent.description = text
      })
    }
  })

  await ctx.skill.transform((editor) => {
    for (const [name, text] of snapshot.skill) {
      const slot = parseSlotName(name)
      if (slot?.kind !== "pattern" || slot.field !== FIELDS.skill) continue
      editor.update(slot.target, (skill) => {
        skill.content = text
      })
    }
  })

  // Registrations alone do not update the snapshot a request captures, so the
  // domains are reloaded once before the first request runs.
  await reload()

  let timer: ReturnType<typeof setInterval> | undefined

  return {
    start: () => {
      if (timer) return
      timer = setInterval(() => {
        void refresh(true).catch((error: unknown) => {
          warn("registry refresh failed", error)
        })
      }, WATCH_INTERVAL_MS)
      timer.unref?.()
    },
    stop: () => {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
