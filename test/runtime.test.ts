import { describe, expect, test } from "bun:test"
import type { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import {
  collectDynamic,
  collectStatic,
  createRuntime,
  PROVIDERS,
  runtimeScope,
  type DynamicProvider,
  type ForRequestInput,
  type ModelView,
  type StaticProvider,
} from "../src/providers"

/** Minimal stand-ins for the host context; providers only reach the fields they declare. */
const models: readonly ModelView[] = [
  {
    id: "anthropic/claude-sonnet-4-5",
    modelID: "claude-sonnet-4-5",
    providerID: "anthropic",
    name: "Claude Sonnet 4.5",
    status: "active",
    enabled: true,
    limit: { context: 200_000, output: 8_192 },
  },
]

const request: ForRequestInput = {
  sessionID: "ses_test",
  agent: "build",
  model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
  messages: [
    { role: "system", content: [{ type: "text", text: "abc" }] },
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "tool", content: [{ type: "text", text: "result" }] },
  ] as unknown as Message[],
}

const dynamicProviders = PROVIDERS.filter((provider): provider is DynamicProvider => provider.dynamic)
function dynamic(path: string): DynamicProvider {
  const provider = dynamicProviders.find((entry) => entry.path === path)
  if (!provider) throw new Error(`missing provider ${path}`)
  return provider
}

const usage = {
  input: 1000,
  output: 200,
  reasoning: 50,
  cache: { read: 800, write: 100 },
}

type UsageEvent = { type: string; data: { sessionID: string; tokens: typeof usage } }

/** A host context implementing only what `createRuntime` touches. */
function hostContext(events: UsageEvent[]): Plugin.Context {
  const empty = (): Promise<{ data: never[] }> => Promise.resolve({ data: [] })
  return {
    app: { name: "opencode", version: "2.2.5", channel: "stable" },
    location: { directory: "/tmp/p", project: { id: "p", directory: "/tmp/p", canonical: "/tmp/p" } },
    model: { list: empty },
    agent: { list: empty },
    skill: { list: empty },
    command: { list: empty },
    provider: { list: empty },
    reference: { list: empty },
    mcp: { list: empty },
    plugin: { list: empty },
    websearch: { providers: empty },
    vcs: { get: () => Promise.resolve({ data: {} }) },
    tool: { list: () => Promise.resolve([]) },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve()
          for (const event of events) yield event
        },
      }),
    },
  } as unknown as Plugin.Context
}

describe("runtime providers", () => {
  test("variable paths are unique and non-empty", () => {
    const paths = PROVIDERS.map((provider) => provider.path)
    expect(new Set(paths).size).toBe(paths.length)
    expect(paths.every((path) => path.length > 0)).toBe(true)
  })

  test("only system-class slots are restricted to the stable snapshot", () => {
    expect(runtimeScope("system")).toBe("stable")
    expect(runtimeScope("system.append")).toBe("stable")
    expect(runtimeScope("compaction.system")).toBe("stable")
    expect(runtimeScope("generate.system")).toBe("stable")
    expect(runtimeScope("title.system")).toBe("stable")
    expect(runtimeScope("tool.read.description")).toBe("stable")
    expect(runtimeScope("agent.build.description")).toBe("stable")
    expect(runtimeScope("skill.review.content")).toBe("stable")
    expect(runtimeScope("tail")).toBe("full")
    expect(runtimeScope("compaction.tail")).toBe("full")
    expect(runtimeScope("prompt")).toBe("full")
    expect(runtimeScope("tool.read.result")).toBe("full")
  })

  test("static collection isolates failures and strips undefined", async () => {
    const input = {
      ctx: {} as never,
      models,
    }
    const snapshot = await collectStatic(input, [
      { path: "good", dynamic: false, collect: () => ({ a: 1, skip: undefined }) },
      {
        path: "bad",
        dynamic: false,
        collect: () => {
          throw new Error("boom")
        },
      },
      { path: "empty", dynamic: false, collect: () => undefined },
    ] as StaticProvider[])

    expect(snapshot.good).toEqual({ a: 1 })
    expect(snapshot.bad).toBeUndefined()
    expect(snapshot.empty).toBeUndefined()
  })

  test("static collection removes functions and cyclic objects", async () => {
    const cyclic: Record<string, unknown> = { name: "x" }
    cyclic.self = cyclic
    const snapshot = await collectStatic({ ctx: {} as never, models }, [
      { path: "unsafe", dynamic: false, collect: () => ({ fn: () => 1, cyclic }) },
    ] as StaticProvider[])

    expect(snapshot.unsafe).toBeUndefined()
  })

  test("usage splits prompt vs generated tokens and keeps the hit ratio in range", () => {
    const usageView = dynamic("usage").collect({ request: { ...request, usage }, models }) as Record<string, unknown>
    expect(usageView.prompt).toBe(1800)
    expect(usageView.generated).toBe(250)
    expect(usageView.cacheHitRatio).toBe(0.4444)
    expect(usageView.cache).toEqual({ read: 800, write: 100 })

    // cache.read is disjoint from input: read/input alone would be 0.8 here and
    // exceeds 1 on most real steps, which is why the ratio uses read/(read+input).
    const highRead = dynamic("usage").collect({
      request: { ...request, usage: { ...usage, cache: { read: 120_000, write: 0 } } },
      models,
    }) as Record<string, unknown>
    expect(highRead.cacheHitRatio as number).toBeLessThanOrEqual(1)

    const messageView = dynamic("messages").collect({ request, models }) as Record<string, unknown>
    expect(messageView.total).toBe(4)
    expect(messageView.toolCount).toBe(1)
    expect(messageView.toolRatio).toBe(0.25)
    expect(messageView.chars).toBe(13)
  })

  test("window occupancy measures the prompt, not generated tokens", () => {
    const withUsage = dynamic("window").collect({ request: { ...request, usage }, models }) as Record<string, unknown>
    expect(withUsage.limit).toBe(200_000)
    expect(withUsage.used).toBe(1800)
    expect(withUsage.remaining).toBe(198_200)
    expect(withUsage.ratio).toBe(0.009)

    const withoutUsage = dynamic("window").collect({ request, models }) as Record<string, unknown>
    expect(withoutUsage.limit).toBe(200_000)
    expect(withoutUsage.used).toBeUndefined()
  })

  test("request tools come from the request payload, not the setup snapshot", () => {
    const view = dynamic("request").collect({
      request: {
        ...request,
        tools: {
          read: { description: "Read a file" },
          websearch: { description: "Search the web", input: { type: "object" } },
        },
      },
      models,
    }) as { tools: { names: string[]; byName: Record<string, unknown> } }

    expect(view.tools.names).toEqual(["read", "websearch"])
    expect(view.tools.byName.websearch).toEqual({ description: "Search the web", input: { type: "object" } })
    // Admission and tool-result hooks carry no request payload.
    expect(dynamic("request").collect({ request, models })).toBeUndefined()
  })

  test("static tool and agent projections carry registry metadata", async () => {
    const providers = PROVIDERS.filter(
      (provider): provider is StaticProvider =>
        !provider.dynamic && (provider.path === "toolCatalog" || provider.path === "agents"),
    )
    const ctx = {
      tool: {
        list: () =>
          Promise.resolve([
            { id: "read", name: "read", description: "Read a file", input: {}, options: { codemode: false } },
            {
              id: "mcp__srv.search",
              name: "search",
              description: "Search",
              input: {},
              options: { namespace: "mcp__srv", permission: "webfetch", codemode: { pinned: true } },
            },
            { id: "plain", name: "plain", description: "Plain", input: {} },
          ]),
      },
      agent: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "build",
                name: "build",
                description: "Build",
                mode: "primary",
                hidden: false,
                permissions: [{ action: "websearch", resource: "*", effect: "deny" }],
              },
            ],
          }),
      },
    } as unknown as Plugin.Context

    const snapshot = await collectStatic({ ctx, models }, providers)
    expect(snapshot.toolCatalog).toEqual([
      { id: "read", name: "read", codemode: false, pinned: false },
      {
        id: "mcp__srv.search",
        name: "search",
        namespace: "mcp__srv",
        permission: "webfetch",
        codemode: true,
        pinned: true,
      },
      { id: "plain", name: "plain", codemode: true, pinned: false },
    ])
    expect(snapshot.agents).toEqual([
      {
        id: "build",
        name: "build",
        description: "Build",
        mode: "primary",
        hidden: false,
        permissions: [{ action: "websearch", resource: "*", effect: "deny" }],
      },
    ])
  })

  test("a tool result request carries the call it belongs to", () => {
    const view = dynamic("toolCall").collect({
      request: { ...request, tool: { name: "read", codemode: false, description: "Read a file" } },
      models,
    })
    expect(view).toEqual({ name: "read", codemode: false, description: "Read a file" })
    // Other requests have no tool-call context.
    expect(dynamic("toolCall").collect({ request, models })).toBeUndefined()
  })

  test("dynamic providers tolerate requests without a model or messages", () => {
    const snapshot = collectDynamic({ request: { sessionID: "ses_x" }, models })
    expect(snapshot.messages).toBeUndefined()
    expect(snapshot.window).toBeUndefined()
    expect(snapshot.usage).toBeUndefined()
  })

  test("dynamic collection skips providers that throw", () => {
    const snapshot = collectDynamic({ request, models }, [
      { path: "safe", dynamic: true, collect: () => 1 },
      {
        path: "unsafe",
        dynamic: true,
        collect: () => {
          throw new Error("boom")
        },
      },
    ] as DynamicProvider[])
    expect(snapshot.safe).toBe(1)
    expect(snapshot.unsafe).toBeUndefined()
  })
})

describe("createRuntime", () => {
  test("a shipped snapshot keeps static values and adds per-request values", async () => {
    const events: UsageEvent[] = [{ type: "session.step.ended", data: { sessionID: "ses_test", tokens: usage } }]

    const runtime = await createRuntime(hostContext(events))
    expect(runtime.stable.app).toEqual({ name: "opencode", version: "2.2.5", channel: "stable" })
    // System-class slots must never carry per-request values.
    expect(runtime.stable.usage).toBeUndefined()
    expect(runtime.stable.messages).toBeUndefined()

    // The subscription is an async generator that yields on a macrotask turn.
    await Bun.sleep(0)
    const full = runtime.forRequest(request)
    expect(full.app).toEqual(runtime.stable.app)
    expect((full.usage as Record<string, unknown>).prompt).toBe(1800)
    expect((full.messages as Record<string, unknown>).total).toBe(4)

    runtime.stop()
  })

  test("usage is bounded, so a long-lived server cannot grow without limit", async () => {
    const events: UsageEvent[] = Array.from({ length: 25 }, (_, index) => ({
      type: "session.step.ended",
      data: { sessionID: `ses_${index}`, tokens: usage },
    }))

    const runtime = await createRuntime(hostContext(events))
    await Bun.sleep(0)

    // The oldest sessions are evicted; the most recent ones stay readable.
    expect(runtime.usageFor("ses_0")).toBeUndefined()
    expect(runtime.usageFor("ses_4")).toBeUndefined()
    expect(runtime.usageFor("ses_5")).toEqual(usage)
    expect(runtime.usageFor("ses_24")).toEqual(usage)

    runtime.stop()
  })
})
