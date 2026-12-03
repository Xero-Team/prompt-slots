import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Options } from "../src/config"
import { attachRegistry } from "../src/registry"
import { tempDir, writeFile } from "./helpers"

/**
 * Agent and skill slots are registry entries: the text is rendered outside the
 * (synchronous) transform and replayed by `reload()`. The fake host keeps the
 * registered transforms and the values they wrote, so a test can observe both
 * what the plugin published and what the host would apply.
 */

type Group = "agent" | "skill"

type FakeHost = {
  ctx: Plugin.Context
  writes: Record<Group, Map<string, string>>
  reloads: Record<Group, number>
}

function fakeHost(): FakeHost {
  const writes: Record<Group, Map<string, string>> = { agent: new Map(), skill: new Map() }
  const reloads: Record<Group, number> = { agent: 0, skill: 0 }
  const transforms: Record<
    Group,
    Array<(editor: { update: (id: string, apply: (node: never) => void) => void }) => void>
  > = { agent: [], skill: [] }

  const domain = (group: Group) => {
    const editor = {
      update: (id: string, apply: (node: never) => void) => {
        const node: Record<string, unknown> = {}
        apply(node as never)
        const value = node.description ?? node.content
        writes[group].set(id, typeof value === "string" ? value : "")
      },
    }
    return {
      transform: (run: (next: typeof editor) => void) => {
        transforms[group].push(run)
        return Promise.resolve()
      },
      reload: () => {
        reloads[group] += 1
        for (const run of transforms[group]) run(editor)
        return Promise.resolve()
      },
    }
  }

  return { ctx: { agent: domain("agent"), skill: domain("skill") } as unknown as Plugin.Context, writes, reloads }
}

function input(slotsRoot: string, directory: string, options: () => Options) {
  return {
    options,
    roots: () => [slotsRoot],
    version: "0.0.0",
    directory,
    projectID: "proj_test",
  }
}

async function waitFor(check: () => boolean, timeoutMs = 6_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error("timed out waiting for the registry refresh")
}

describe("registry slots", () => {
  test("applies agent descriptions and skill contents from slot files", async () => {
    const root = tempDir()
    const slotsRoot = join(root, ".opencode", "prompt-inject")
    writeFile(slotsRoot, "agent.build.description.hbs", "BUILD")
    writeFile(slotsRoot, "skill.review.content.hbs", "REVIEW")

    const host = fakeHost()
    await attachRegistry(
      host.ctx,
      input(slotsRoot, root, () => ({})),
    )

    expect(host.writes.agent).toEqual(new Map([["build", "BUILD"]]))
    expect(host.writes.skill).toEqual(new Map([["review", "REVIEW"]]))
  })

  test("honours `disabled` and per-slot path overrides", async () => {
    const root = tempDir()
    const slotsRoot = join(root, ".opencode", "prompt-inject")
    writeFile(slotsRoot, "agent.build.description.hbs", "DISCOVERED")
    writeFile(slotsRoot, "agent.plan.description.hbs", "PLAN")
    writeFile(root, "custom.hbs", "OVERRIDE")

    const host = fakeHost()
    await attachRegistry(
      host.ctx,
      input(slotsRoot, root, () => ({
        disabled: ["agent.plan.description"],
        slots: { "agent.build.description": "custom.hbs" },
      })),
    )

    expect(host.writes.agent).toEqual(new Map([["build", "OVERRIDE"]]))
  })

  test("applies a slot that only a path override binds", async () => {
    const root = tempDir()
    const slotsRoot = join(root, ".opencode", "prompt-inject")
    writeFile(root, "custom.hbs", "OVERRIDE")

    const host = fakeHost()
    await attachRegistry(
      host.ctx,
      input(slotsRoot, root, () => ({ slots: { "agent.build.description": "custom.hbs" } })),
    )

    expect(host.writes.agent).toEqual(new Map([["build", "OVERRIDE"]]))
  })

  test("disabled still wins over a path override", async () => {
    const root = tempDir()
    const slotsRoot = join(root, ".opencode", "prompt-inject")
    writeFile(root, "custom.hbs", "OVERRIDE")

    const host = fakeHost()
    await attachRegistry(
      host.ctx,
      input(slotsRoot, root, () => ({
        disabled: ["agent.*"],
        slots: { "agent.build.description": "custom.hbs" },
      })),
    )

    expect(host.writes.agent.size).toBe(0)
  })

  test("re-renders when a flag changes, without touching the files", async () => {
    const root = tempDir()
    const slotsRoot = join(root, ".opencode", "prompt-inject")
    writeFile(slotsRoot, "agent.build.description.hbs", "AGENT{{#if features.verbose}} VERBOSE{{/if}}")

    let verbose = false
    const host = fakeHost()
    const registry = await attachRegistry(
      host.ctx,
      input(slotsRoot, root, () => ({ flags: { verbose } })),
    )
    expect(host.writes.agent.get("build")).toBe("AGENT")

    // The rendered text depends on a flag, not on file content, so the digest
    // must include the flag table for the watcher to notice.
    verbose = true
    registry.start()
    try {
      await waitFor(() => host.writes.agent.get("build") === "AGENT VERBOSE")
    } finally {
      registry.stop()
    }
  })

  test("re-renders when an included partial changes", async () => {
    const root = tempDir()
    const slotsRoot = join(root, ".opencode", "prompt-inject")
    writeFile(slotsRoot, "agent.build.description.hbs", "AGENT {{> part}}")
    writeFile(slotsRoot, "partials/part.hbs", "ONE")

    const host = fakeHost()
    const registry = await attachRegistry(
      host.ctx,
      input(slotsRoot, root, () => ({})),
    )
    expect(host.writes.agent.get("build")).toBe("AGENT ONE")

    // The partial is a separate file, so the digest has to cover it.
    writeFile(slotsRoot, "partials/part.hbs", "TWO!")
    registry.start()
    try {
      await waitFor(() => host.writes.agent.get("build") === "AGENT TWO!")
    } finally {
      registry.stop()
    }
  })
})
