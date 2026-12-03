import type { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import { report } from "./log"

/**
 * Projects the read-only half of `Plugin.Context` into a JSON-safe `runtime`
 * object that every template can read.
 *
 * The table is the single extension point: adding a variable means adding one
 * `Provider` entry, with no change to `RenderContext`, the render engines, or
 * the slot grammar. Providers are split into static and dynamic ones:
 *
 * - Static providers run once during `setup`. Their values start the model
 *   request, so they are deliberately stable to keep the prompt-cache prefix
 *   intact. They receive `ctx`, but never a request.
 * - Dynamic providers run once per request, purely in memory (no `ctx` calls),
 *   and are merged only for tail-class slots. See `runtimeScope`.
 *
 * Every `collect` must return a plain-JSON projection. Credentials, provider
 * headers/bodies, skill and reference contents, PTY output, functions, and any
 * raw retrieved or external data are intentionally excluded: everything under
 * `runtime` reaches the model request and may be logged or shared.
 */

/**
 * Token usage of one completed assistant step. `cache.read` counts tokens
 * served from the prompt cache and is disjoint from `input`, so the prompt
 * size for that step is `input + cache.read` rather than `input` alone.
 */
export type UsageInfo = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export type ModelRef = { providerID: string; id: string; variant?: string }

/**
 * One tool as the request carries it: the description and the JSON Schema of
 * its input. Both are part of the cached prefix, so `cacheBreak` fingerprints
 * them together rather than the description alone.
 */
export type ToolDefinition = {
  description: string
  input?: unknown
}

/** The call a `tool.*.result` slot is rendering for. */
export type ToolCallInfo = {
  /** Effective tool name, including a Code Mode child tool's own name. */
  name: string
  /** True when a Code Mode script made the call. */
  codemode: boolean
  description?: string
}

/** USD per million tokens, from one of the model's published pricing tiers. */
export type Pricing = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** JSON-safe values. `unknown` keeps template access permissive; `sanitize` enforces it. */
export type RuntimeSnapshot = Record<string, unknown>

/** Safe projection of one model, resolved once at setup. */
export type ModelView = {
  id: string
  modelID: string
  providerID: string
  name: string
  status: string
  enabled: boolean
  limit: { context: number; input?: number; output: number }
}

export type StaticInput = {
  ctx: Plugin.Context
  models: readonly ModelView[]
}

export type RequestInfo = {
  sessionID: string
  agent?: string
  /** Absent for admission and tool-result hooks. */
  model?: ModelRef
  /** Absent for admission and tool-result hooks. */
  messages?: readonly Message[]
  /** Tool definitions this request carries, keyed by effective name. */
  tools?: Readonly<Record<string, ToolDefinition>>
  /** Present for `tool.*.result` slots: the call being rendered for. */
  tool?: ToolCallInfo
  usage?: UsageInfo
}

export type ForRequestInput = Omit<RequestInfo, "usage">

export type DynamicInput = {
  request: RequestInfo
  models: readonly ModelView[]
}

export type StaticProvider = {
  readonly path: string
  readonly dynamic: false
  /** `ctx` is only available here; dynamic providers cannot perform per-request IPC. */
  readonly collect: (input: StaticInput) => unknown
}

export type DynamicProvider = {
  readonly path: string
  readonly dynamic: true
  readonly collect: (input: DynamicInput) => unknown
}

export type Provider = StaticProvider | DynamicProvider

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * JSON round-trip strips functions, `undefined`, symbols, `BigInt`, and cyclic
 * graphs. A provider that returns something unserializable yields no variable
 * instead of leaking a host object into the model request.
 */
function sanitize(value: unknown): unknown {
  if (value === undefined) return undefined
  try {
    return JSON.parse(JSON.stringify(value)) as unknown
  } catch {
    return undefined
  }
}

function messageStats(messages: readonly Message[]): RuntimeSnapshot {
  const byRole: Record<string, number> = {}
  let chars = 0
  for (const message of messages) {
    byRole[message.role] = (byRole[message.role] ?? 0) + 1
    for (const part of message.content) {
      if ("text" in part && typeof part.text === "string") chars += part.text.length
    }
  }
  const total = messages.length
  const toolCount = byRole.tool ?? 0
  return {
    total,
    byRole,
    toolCount,
    toolRatio: total > 0 ? round(toolCount / total, 4) : 0,
    chars,
  }
}

/**
 * The variable table. `ctx.options`, `ctx.credential`, `ctx.integration`,
 * `ctx.experimental.terminal`, and `ctx.rpc` are deliberately absent: they hold
 * plugin options, credentials, PTY content, or live handles that must never be
 * injected. Provider `settings`/`headers`/`body` and skill/reference content
 * are likewise projected away below.
 */
export const PROVIDERS: readonly Provider[] = [
  {
    path: "app",
    dynamic: false,
    collect: ({ ctx }) => ({ name: ctx.app.name, version: ctx.app.version, channel: ctx.app.channel }),
  },
  {
    path: "location",
    dynamic: false,
    collect: ({ ctx }) => ({
      directory: ctx.location.directory,
      workspaceID: ctx.location.workspaceID,
      project: {
        id: ctx.location.project.id,
        directory: ctx.location.project.directory,
        canonical: ctx.location.project.canonical,
      },
    }),
  },
  {
    // Reuses the single `ctx.model.list()` call made by `createRuntime`.
    path: "models",
    dynamic: false,
    collect: ({ models }) => models,
  },
  {
    path: "agents",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.agent.list()
      return data.map((agent) => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        mode: agent.mode,
        hidden: agent.hidden,
        permissions: agent.permissions.map((rule) => ({
          action: rule.action,
          resource: rule.resource,
          effect: rule.effect,
        })),
      }))
    },
  },
  {
    path: "skills",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.skill.list()
      return data.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        autoinvoke: skill.autoinvoke,
      }))
    },
  },
  {
    path: "commands",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.command.list()
      return data.map((command) => ({ name: command.name, description: command.description }))
    },
  },
  {
    path: "providers",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.provider.list()
      // Only identity fields: `settings`, `headers`, and `body` may carry keys.
      return data.map((provider) => ({
        id: provider.id,
        name: provider.name,
        activation: provider.activation,
        canonical: provider.canonical,
      }))
    },
  },
  {
    path: "references",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.reference.list()
      return data.map((reference) => ({
        name: reference.name,
        description: reference.description,
        source: reference.source.type,
      }))
    },
  },
  {
    path: "mcp",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.mcp.list()
      return data.map((server) => ({
        name: server.name,
        status: server.status.status,
        title: server.title,
      }))
    },
  },
  {
    path: "plugins",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.plugin.list()
      return data.map((plugin) => ({
        id: plugin.id,
        source: plugin.source.type,
        state: plugin.state.status,
        features: plugin.features,
      }))
    },
  },
  {
    path: "websearch",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.websearch.providers()
      return data.map((provider) => ({ id: provider.id, name: provider.name }))
    },
  },
  {
    path: "vcs",
    dynamic: false,
    collect: async ({ ctx }) => {
      const { data } = await ctx.vcs.get()
      return { provider: data.provider, branch: data.branch }
    },
  },
  {
    path: "tools",
    dynamic: false,
    collect: async ({ ctx }) => (await ctx.tool.list()).map((tool) => tool.id),
  },
  {
    // Registry metadata that the request payload does not carry: `event.tools`
    // has description and input schema, but not the namespace, permission key,
    // or Code Mode flags. Descriptions stay out of this snapshot because the
    // `execute` tool's description is the whole MCP catalog.
    path: "toolCatalog",
    dynamic: false,
    collect: async ({ ctx }) =>
      (await ctx.tool.list()).map((tool) => {
        const options = tool.options
        const codemode = options?.codemode
        return {
          id: tool.id,
          name: tool.name,
          namespace: options?.namespace,
          permission: options?.permission,
          // Absent means enabled; only an explicit `false` opts out.
          codemode: codemode !== false,
          pinned: options?.pinned === true || (typeof codemode === "object" && codemode?.pinned === true),
        }
      }),
  },
  {
    path: "usage",
    dynamic: true,
    collect: ({ request }) => {
      const usage = request.usage
      if (!usage) return undefined
      const prompt = usage.input + usage.cache.read
      const generated = usage.output + usage.reasoning
      return {
        input: usage.input,
        output: usage.output,
        reasoning: usage.reasoning,
        cache: { read: usage.cache.read, write: usage.cache.write },
        prompt,
        generated,
        // read / (read + input) stays in [0, 1]; read / input can exceed 1.
        cacheHitRatio: prompt > 0 ? round(usage.cache.read / prompt, 4) : 0,
      }
    },
  },
  {
    path: "messages",
    dynamic: true,
    collect: ({ request }) => (request.messages ? messageStats(request.messages) : undefined),
  },
  {
    // What this request can actually call. The static `tools` list is a setup
    // snapshot of registered ids; this one is the request payload, already
    // filtered by agent, permissions and MCP availability. Lives under
    // `runtime.request` so the template path is `runtime.request.tools.*`.
    path: "request",
    dynamic: true,
    collect: ({ request }) => {
      if (!request.tools) return undefined
      return { tools: { names: Object.keys(request.tools).sort(), byName: request.tools } }
    },
  },
  {
    // Only a `tool.*.result` slot has this: which call it is appending to.
    path: "toolCall",
    dynamic: true,
    collect: ({ request }) => request.tool,
  },
  {
    path: "window",
    dynamic: true,
    collect: ({ request, models }) => {
      if (!request.model) return undefined
      const model = models.find(
        (entry) =>
          entry.providerID === request.model?.providerID &&
          (entry.id === request.model?.id || entry.modelID === request.model?.id),
      )
      const limit = model?.limit.context
      // The window is filled by the prompt, not by generated tokens.
      const used = request.usage ? request.usage.input + request.usage.cache.read : undefined
      const usable = limit !== undefined && limit > 0
      return {
        limit,
        used,
        remaining: usable && used !== undefined ? limit - used : undefined,
        ratio: usable && used !== undefined ? round(used / limit, 4) : undefined,
      }
    },
  },
]

const STATIC_PROVIDERS = PROVIDERS.filter((provider): provider is StaticProvider => !provider.dynamic)
const DYNAMIC_PROVIDERS = PROVIDERS.filter((provider): provider is DynamicProvider => provider.dynamic)

/**
 * Slots appended at the end of a request, or into user/tool channels, may see
 * per-request values. Everything that starts a cached prefix (system
 * instructions and tool/agent/skill definitions) sees static values only, so
 * a changing `runtime.usage` can never invalidate the whole prefix.
 */
export function runtimeScope(name: string): "stable" | "full" {
  const tailClass =
    name === "tail" ||
    name.endsWith(".tail") ||
    name === "prompt" ||
    (name.startsWith("tool.") && name.endsWith(".result"))
  return tailClass ? "full" : "stable"
}

/** Collects static providers once, isolating each failure to a single variable. */
export async function collectStatic(
  input: StaticInput,
  providers: readonly StaticProvider[] = STATIC_PROVIDERS,
): Promise<RuntimeSnapshot> {
  const entries = await Promise.all(
    providers.map(async (provider): Promise<readonly [string, unknown]> => {
      try {
        return [provider.path, sanitize(await provider.collect(input))] as const
      } catch (error) {
        report(`runtime provider ${provider.path}`, error)
        return [provider.path, undefined] as const
      }
    }),
  )
  const out: RuntimeSnapshot = {}
  for (const [path, value] of entries) if (value !== undefined) out[path] = value
  return out
}

/** Collects dynamic providers synchronously; none of them may call `ctx`. */
export function collectDynamic(
  input: DynamicInput,
  providers: readonly DynamicProvider[] = DYNAMIC_PROVIDERS,
): RuntimeSnapshot {
  const out: RuntimeSnapshot = {}
  for (const provider of providers) {
    try {
      const value = sanitize(provider.collect(input))
      if (value !== undefined) out[provider.path] = value
    } catch (error) {
      report(`runtime provider ${provider.path}`, error)
    }
  }
  return out
}

type ModelPricingEntry = {
  readonly tier?: { readonly size: number } | undefined
  readonly input: number
  readonly output: number
  readonly cache: { readonly read: number; readonly write: number }
}

type ModelInventory = {
  models: readonly ModelView[]
  /** Keyed by `provider/id` and by `provider/modelID`, the two refs a request carries. */
  pricing: Map<string, Pricing>
}

/**
 * USD per million tokens for one model. A tiered model (one that charges more
 * past a context size) publishes several entries; the untiered one is the
 * standard rate, so it is the honest baseline for an estimate that does not
 * know the request's context size. Falls back to the first tier when every
 * entry is tiered.
 */
function pricingOf(model: { readonly cost: readonly ModelPricingEntry[] }): Pricing | undefined {
  const standard = model.cost.find((entry) => entry.tier === undefined) ?? model.cost[0]
  if (!standard) return undefined
  return {
    input: standard.input,
    output: standard.output,
    cacheRead: standard.cache.read,
    cacheWrite: standard.cache.write,
  }
}

async function readModels(ctx: Plugin.Context): Promise<ModelInventory> {
  const pricing = new Map<string, Pricing>()
  try {
    const { data } = await ctx.model.list()
    const models = data.map((model) => {
      const rates = pricingOf(model)
      if (rates) {
        pricing.set(`${model.providerID}/${model.id}`, rates)
        pricing.set(`${model.providerID}/${model.modelID}`, rates)
      }
      return {
        id: model.id,
        modelID: model.modelID,
        providerID: model.providerID,
        name: model.name,
        status: model.status,
        enabled: model.enabled,
        limit: { context: model.limit.context, input: model.limit.input, output: model.limit.output },
      }
    })
    return { models, pricing }
  } catch (error) {
    report("runtime model list", error)
    return { models: [], pricing }
  }
}

export type Runtime = {
  /** Static snapshot, safe for cache-sensitive system slots. */
  stable: RuntimeSnapshot
  /** Merges static and per-request values for tail-class slots. */
  forRequest: (request: ForRequestInput) => RuntimeSnapshot
  /** Latest completed-step usage for a session; feeds cache-break detection. */
  usageFor: (sessionID: string) => UsageInfo | undefined
  /** Published rates for the model that produced that usage, if any. */
  pricingFor: (model: ModelRef | undefined) => Pricing | undefined
  /** Stops the event subscription. */
  stop: () => void
}

/**
 * Sessions whose latest usage is kept. Usage is only read while assembling a
 * request for one session, so a long-running service must not accumulate an
 * entry for every session it has ever seen.
 */
const MAX_USAGE_SESSIONS = 20

/**
 * Resolves the model inventory once, collects static providers, and tracks the
 * latest token usage per session from the event stream. Dynamic values are
 * therefore one step behind the request being assembled, which is documented
 * in the README rather than hidden.
 */
export async function createRuntime(ctx: Plugin.Context): Promise<Runtime> {
  const { models, pricing } = await readModels(ctx)
  const stable = await collectStatic({ ctx, models })

  const usage = new Map<string, UsageInfo>()
  const controller = new AbortController()

  /** Evicts the least recently updated session, so the map is bounded. */
  const rememberUsage = (sessionID: string, tokens: UsageInfo): void => {
    usage.delete(sessionID)
    if (usage.size >= MAX_USAGE_SESSIONS) {
      const oldest = usage.keys().next().value
      if (oldest !== undefined) usage.delete(oldest)
    }
    usage.set(sessionID, tokens)
  }

  void (async () => {
    for await (const event of ctx.event.subscribe({
      types: ["session.step.ended", "session.usage.updated"],
      signal: controller.signal,
    })) {
      rememberUsage(event.data.sessionID, event.data.tokens)
    }
  })().catch((error: unknown) => {
    if (!controller.signal.aborted) report("runtime usage stream", error)
  })

  return {
    stable,
    forRequest: (request) => ({
      ...stable,
      ...collectDynamic({ request: { ...request, usage: usage.get(request.sessionID) }, models }),
    }),
    usageFor: (sessionID) => usage.get(sessionID),
    // The inventory is keyed by both `provider/id` and `provider/modelID`, which
    // are the two forms a request's `model.id` can take.
    pricingFor: (model) => (model ? pricing.get(`${model.providerID}/${model.id}`) : undefined),
    stop: () => controller.abort(),
  }
}
