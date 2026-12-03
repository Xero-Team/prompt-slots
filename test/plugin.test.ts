import { describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import type { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import prompt from "../src/index"
import { tempDir, writeFile } from "./helpers"

/**
 * Drives the plugin through a fake host: `setup` registers the hooks, and each
 * test invokes one of them with a request-shaped event. This is the only place
 * the wiring in `index.ts` is exercised (which slot map a hook walks, how the
 * system array is replaced, what gets published as an instruction entry).
 */

type Hook = (event: never) => Promise<void>
type RpcHandler = (input: unknown) => Promise<unknown>

type Host = {
  /** Mutable plugin options: the plugin re-reads them on every request. */
  options: Record<string, unknown>
  hooks: Map<string, Hook>
  /** Session instruction entries currently published, by key. */
  entries: Map<string, string>
  rpc: Map<string, RpcHandler>
  request: (name: string, event: Record<string, unknown>) => Promise<void>
  /** Calls one registered RPC method, the way the TUI does. */
  call: (method: string, input: unknown) => Promise<unknown>
  cleanup: () => Promise<void>
}

/** Runs `body` with a throwaway data directory and no config from the host env. */
async function isolated<T>(body: () => Promise<T>): Promise<T> {
  const keys = [
    "PROMPT_SLOTS_DATA_DIR",
    "OPENCODE_PROMPT_MODE",
    "OPENCODE_PROMPT_TIMEZONE",
    "OPENCODE_PROMPT_LOCALE",
    "OPENCODE_PROMPT_FLAGS",
    "OPENCODE_PROMPT_CACHE",
    "OPENCODE_PROMPT_CACHE_DIAGNOSTICS",
    "OPENCODE_PROMPT_STRICT",
    "OPENCODE_PROMPT_BUDGET",
    "OPENCODE_PROMPT_CONFIG",
  ]
  const saved = new Map(keys.map((key) => [key, process.env[key]]))
  process.env.PROMPT_SLOTS_DATA_DIR = tempDir()
  for (const key of keys) if (key !== "PROMPT_SLOTS_DATA_DIR") delete process.env[key]
  try {
    return await body()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function start(root: string, options: Record<string, unknown> = {}): Promise<Host> {
  const hooks = new Map<string, Hook>()
  const entries = new Map<string, string>()
  const rpc = new Map<string, RpcHandler>()
  const handler: Host = {
    options,
    hooks,
    entries,
    rpc,
    request: async (name, event) => {
      const hook = hooks.get(name)
      if (!hook) throw new Error(`no hook registered for ${name}`)
      await hook(event as never)
    },
    call: async (method, input) => {
      const run = rpc.get(method)
      if (!run) throw new Error(`no rpc method ${method}`)
      return run(input)
    },
    cleanup: () => Promise.resolve(),
  }

  const empty = () => Promise.resolve({ data: [] })
  const registration = { dispose: () => Promise.resolve() }
  // The registry re-applies its transforms on reload; these tests never install
  // agent or skill slots, so the editor is never invoked.
  const registry = () => ({
    transform: () => Promise.resolve(registration),
    reload: () => Promise.resolve(),
  })

  const ctx = {
    app: { name: "opencode", version: "2.4.3", channel: "stable" },
    location: {
      directory: root,
      workspaceID: "ws_test",
      project: { id: "proj_test", directory: root, canonical: root },
    },
    options,
    model: { list: empty },
    agent: { ...registry(), list: empty },
    skill: { ...registry(), list: empty },
    command: { list: empty },
    provider: { list: empty },
    reference: { list: empty },
    mcp: { list: empty },
    plugin: { list: empty },
    websearch: { providers: empty },
    vcs: { get: () => Promise.resolve({ data: {} }) },
    tool: {
      list: () => Promise.resolve([]),
      hook: (name: string, callback: Hook) => {
        hooks.set(`tool.${name}`, callback)
        return Promise.resolve(registration)
      },
    },
    session: {
      hook: (name: string, callback: Hook) => {
        hooks.set(name, callback)
        return Promise.resolve(registration)
      },
      get: () => Promise.resolve({ location: { directory: root }, projectID: "proj_test" }),
      instructions: {
        entry: {
          put: ({ key, value }: { key: string; value: string }) => {
            entries.set(key, value)
            return Promise.resolve()
          },
          remove: ({ key }: { key: string }) => {
            entries.delete(key)
            return Promise.resolve()
          },
        },
      },
    },
    storage: {
      scan: () => Promise.resolve({ entries: [], next: undefined }),
      set: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          // The usage stream ends immediately; the plugin handles that as "no events".
        },
      }),
    },
    rpc: {
      register: (_definition: unknown, handlers: Record<string, RpcHandler>) => {
        for (const [name, run] of Object.entries(handlers)) rpc.set(name, run)
        return Promise.resolve()
      },
    },
  } as unknown as Plugin.Context

  const cleanup = await prompt.setup(ctx)
  handler.cleanup = async () => {
    await cleanup?.()
  }
  return handler
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    sessionID: "ses_test",
    agent: "build",
    model: { providerID: "test", id: "test-model" },
    system: [] as unknown[],
    messages: [] as Message[],
    ...overrides,
  }
}

describe("plugin wiring", () => {
  test("a tool description slot bound through `slots` is applied", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, "custom.md", "OVERRIDE DESCRIPTION")
      const host = await start(root, { slots: { "tool.read.description": "custom.md" } })
      try {
        const tools = { read: { description: "native", input: { properties: {} } } }
        await host.request("context", request({ tools }))
        // The override names a slot no root provides; walking only the roots
        // would leave the native description untouched.
        expect(tools.read.description).toBe("OVERRIDE DESCRIPTION")
      } finally {
        await host.cleanup()
      }
    })
  })

  test("a tool slot whose target is absent is skipped with a one-time warning", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, ".opencode/prompt-inject/tool.missing.description.md", "NOPE")
      const host = await start(root)
      const errors: string[] = []
      const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errors.push(args.map((value) => String(value)).join(" "))
      })
      try {
        const tools = { read: { description: "native", input: { properties: {} } } }
        await host.request("context", request({ tools }))
        expect(tools.read.description).toBe("native")
        expect(errors.join("\n")).toContain('tool slot target "missing" is not registered')
        expect(errors.filter((line) => line.includes('"missing"')).length).toBe(1)

        // The diagnostic is not repeated for the next request of the session.
        await host.request("context", request({ tools }))
        expect(errors.filter((line) => line.includes('"missing"')).length).toBe(1)
      } finally {
        spy.mockRestore()
        await host.cleanup()
      }
    })
  })

  test("an entry slot is published and removed again when disabled", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, "entry.md", "ENTRY TEXT")
      const host = await start(root, { slots: { "entry.review": "entry.md" } })
      try {
        await host.request("context", request())
        expect(host.entries.get("review")).toBe("ENTRY TEXT")

        host.options.disabled = ["entry.review"]
        await host.request("context", request())
        expect(host.entries.has("review")).toBe(false)
      } finally {
        await host.cleanup()
      }
    })
  })

  test("replace swaps the native system parts for the assembled sections", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, join(".opencode", "prompt-inject", "sections", "role.hbs"), "ASSEMBLED")
      const host = await start(root, {
        sections: [{ id: "role", file: "role.hbs" }],
      })
      try {
        const event = request({ system: [{ type: "text", text: "native" }] })
        await host.request("context", event)
        expect(event.system).toHaveLength(1)
        expect(event.system[0]).toMatchObject({ type: "text", text: "ASSEMBLED" })
      } finally {
        await host.cleanup()
      }
    })
  })

  test("append keeps the native system parts and adds one part per section", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, join(".opencode", "prompt-inject", "sections", "role.hbs"), "ASSEMBLED")
      const host = await start(root, {
        mode: "append",
        sections: [{ id: "role", file: "role.hbs" }],
      })
      try {
        const event = request({ system: [{ type: "text", text: "native" }] })
        await host.request("context", event)
        expect(event.system).toHaveLength(2)
        expect(event.system[0]).toMatchObject({ type: "text", text: "native" })
        expect(event.system[1]).toMatchObject({ type: "text", text: "ASSEMBLED" })
      } finally {
        await host.cleanup()
      }
    })
  })

  test("replace drops the native system parts even when no section contributes", async () => {
    await isolated(async () => {
      const root = tempDir()
      // A configured section whose gate is off contributes nothing, yet the
      // mode still owns the system array.
      const host = await start(root, {
        sections: [{ id: "role", file: "role.hbs", when: ["off"] }],
      })
      try {
        const event = request({ system: [{ type: "text", text: "native" }] })
        await host.request("context", event)
        expect(event.system).toEqual([])
      } finally {
        await host.cleanup()
      }
    })
  })

  test("append leaves the native system parts alone when no section contributes", async () => {
    await isolated(async () => {
      const root = tempDir()
      const host = await start(root, {
        mode: "append",
        sections: [{ id: "role", file: "role.hbs", when: ["off"] }],
      })
      try {
        const event = request({ system: [{ type: "text", text: "native" }] })
        await host.request("context", event)
        expect(event.system).toEqual([{ type: "text", text: "native" }])
      } finally {
        await host.cleanup()
      }
    })
  })

  test("a dynamic section sees the request's own tool set", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(
        root,
        join(".opencode", "prompt-inject", "sections", "probe.hbs"),
        "{{#if runtime.request.tools.byName.websearch}}HAS-WEBSEARCH{{else}}NO-WEBSEARCH{{/if}}",
      )
      const host = await start(root, {
        sections: [{ id: "probe", file: "probe.hbs", scope: "dynamic", cache: "volatile" }],
      })
      try {
        const withTool = request({ tools: { websearch: { description: "Search", input: {} } } })
        await host.request("context", withTool)
        expect(withTool.messages).toHaveLength(1)
        expect(withTool.messages[0]).toMatchObject({
          role: "system",
          content: [{ type: "text", text: "HAS-WEBSEARCH" }],
        })

        const withoutTool = request()
        await host.request("context", withoutTool)
        expect(withoutTool.messages[0]).toMatchObject({
          role: "system",
          content: [{ type: "text", text: "NO-WEBSEARCH" }],
        })
      } finally {
        await host.cleanup()
      }
    })
  })

  test("a tool result slot sees which call it is appending to", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(
        root,
        join(".opencode", "prompt-inject", "tool.read.result.hbs"),
        "{{runtime.toolCall.name}}:{{runtime.toolCall.codemode}}",
      )
      const host = await start(root)
      try {
        const hook = host.hooks.get("tool.execute.after")
        if (!hook) throw new Error("no execute.after hook")
        const event = {
          tool: "read",
          status: "completed",
          result: { content: "OUT" },
          sessionID: "ses_test",
          agent: "build",
          codemode: false,
          info: { name: "read", description: "Read a file", input: {} },
        }
        await hook(event as never)
        expect(event.result.content).toBe("OUT\n\nread:false")
      } finally {
        await host.cleanup()
      }
    })
  })

  test("records a status snapshot the RPC can read", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, join(".opencode", "prompt-inject", "sections", "role.hbs"), "ASSEMBLED")
      const host = await start(root, {
        sections: [
          { id: "role", file: "role.hbs", cache: "immutable" },
          { id: "missing", file: "missing.hbs" },
        ],
      })
      try {
        await host.request("context", request())
        const status = (await host.call("status", { sessionID: "ses_test" })) as {
          sections: Array<{ id: string; tier: string }>
          skipped: Array<{ id: string; reason: string; detail?: string }>
          tokens: number
        }
        expect(status.sections.map((section) => section.id)).toEqual(["role"])
        expect(status.sections[0]?.tier).toBe("immutable")
        expect(status.skipped).toEqual([
          { id: "missing", reason: "file-missing", detail: "file not found: missing.hbs" },
        ])
        expect(status.tokens).toBeGreaterThan(0)
      } finally {
        await host.cleanup()
      }
    })
  })

  test("removes published entries on teardown", async () => {
    await isolated(async () => {
      const root = tempDir()
      writeFile(root, "entry.md", "ENTRY TEXT")
      const host = await start(root, { slots: { "entry.review": "entry.md" } })
      await host.request("context", request())
      expect(host.entries.size).toBe(1)

      await host.cleanup()
      expect(host.entries.size).toBe(0)
    })
  })
})
