import { describe, expect, test } from "bun:test"
import type { Message } from "@opencode/ai/effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { collectDynamic, type DynamicInput, type ModelView, type UsageInfo } from "../src/providers"

/**
 * Replays a real `opencode session export` (a 150-message, 134-step agent
 * conversation) one message at a time, turning the persisted transcript into
 * the request-level `Message[]` that `runtime.*` providers consume.
 *
 * The fixture keeps the exported JSON shape, each assistant step's real token
 * usage (including `cache.read`), and the message/part type sequence. Reasoning
 * text, tool output, and user text are redacted so no transcript content is
 * committed. This is the regression source for the metrics we care about:
 * context-window growth and cache hit ratio over a long conversation.
 */

type ExportedMessage = {
  type: string
  text?: string
  tokens?: UsageInfo
  content?: Array<{ type: string; name?: string; status?: string }>
}

type Export = {
  info: { id: string; title: string; model: { id: string; providerID: string; variant: string }; tokens: UsageInfo }
  messages: ExportedMessage[]
}

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "session-export.json"), "utf8")) as Export

/** The exported model, plus a realistic context limit for occupancy checks. */
const models: readonly ModelView[] = [
  {
    id: fixture.info.model.id,
    modelID: fixture.info.model.id,
    providerID: fixture.info.model.providerID,
    name: fixture.info.model.id,
    status: "active",
    enabled: true,
    limit: { context: 200_000, output: 8_192 },
  },
]

/** A request-level message with just the fields `messageStats` reads. */
function toRequestMessage(message: ExportedMessage): Message {
  const text = message.type === "user" ? (message.text ?? "") : ""
  return {
    role: message.type === "user" ? "user" : "assistant",
    content: [{ type: "text", text }],
  } as unknown as Message
}

/** Tracks the transcript window while walking the export in order. */
type ReplayState = {
  messages: Message[]
  steps: number
  toolResults: number
  lastUsage: UsageInfo | undefined
}

function replay(messages: readonly ExportedMessage[], until?: number): ReplayState {
  const state: ReplayState = { messages: [], steps: 0, toolResults: 0, lastUsage: undefined }
  const limit = until ?? messages.length
  for (const message of messages.slice(0, limit)) {
    if (message.type === "user") state.messages.push(toRequestMessage(message))
    else if (message.type === "assistant") {
      // Each assistant step becomes a response plus one tool message per completed
      // tool call, mirroring how a multi-tool turn appears in the next request.
      state.messages.push(toRequestMessage(message))
      state.steps += 1
      state.lastUsage = message.tokens
      for (const part of message.content ?? []) {
        if (part.type === "tool" && part.status === "completed") {
          state.toolResults += 1
          state.messages.push({ role: "tool", content: [{ type: "text", text: "" }] } as unknown as Message)
        }
      }
    }
  }
  return state
}

/** The three dynamic views, always present after `collectDynamic`. */
type Views = {
  usage: Record<string, unknown>
  window: Record<string, unknown>
  messages: Record<string, unknown>
}

function snapshot(state: ReplayState): Views {
  const input: DynamicInput = {
    request: {
      sessionID: fixture.info.id,
      model: { providerID: fixture.info.model.providerID, id: fixture.info.model.id },
      messages: state.messages,
      usage: state.lastUsage,
    },
    models,
  }
  const flat = collectDynamic(input)
  return {
    usage: (flat.usage ?? {}) as Record<string, unknown>,
    window: (flat.window ?? {}) as Record<string, unknown>,
    messages: (flat.messages ?? {}) as Record<string, unknown>,
  }
}

describe("long-conversation replay", () => {
  test("the fixture is a real long export with per-step usage", () => {
    expect(fixture.messages.length).toBeGreaterThan(100)
    const steps = fixture.messages.filter((m) => m.type === "assistant")
    expect(steps.length).toBeGreaterThan(100)
    expect(steps.every((m) => m.tokens !== undefined)).toBe(true)
    // Every token block has the full shape the providers rely on.
    expect(steps.every((m) => typeof m.tokens?.cache.read === "number")).toBe(true)
  })

  test("message structure grows monotonically as the transcript is replayed", () => {
    const checkpoints = [1, 30, 75, 120, 150]
    let previousTotal = 0
    let previousTools = 0
    for (const at of checkpoints) {
      const view = snapshot(replay(fixture.messages, at))
      const total = view.messages.total as number
      const tools = view.messages.toolCount as number
      expect(total).toBeGreaterThanOrEqual(previousTotal)
      expect(tools).toBeGreaterThanOrEqual(previousTools)
      expect(view.messages.toolRatio as number).toBeGreaterThanOrEqual(0)
      expect(view.messages.toolRatio as number).toBeLessThanOrEqual(1)
      previousTotal = total
      previousTools = tools
    }
    const final = snapshot(replay(fixture.messages))
    expect(final.messages.total as number).toBeGreaterThan(200)
    expect(final.messages.toolCount as number).toBeGreaterThan(100)
    expect(final.messages.byRole).toBeDefined()
  })

  test("context-window occupancy rises with prompt tokens across the conversation", () => {
    const early = snapshot(replay(fixture.messages, 30)).window
    const late = snapshot(replay(fixture.messages)).window
    expect(early.limit).toBe(200_000)
    expect(late.used as number).toBeGreaterThan(early.used as number)
    expect(late.ratio as number).toBeGreaterThan(early.ratio as number)
    expect(late.remaining as number).toBeLessThan(early.remaining as number)
    expect(late.ratio as number).toBeLessThanOrEqual(1)
  })

  test("cache hit ratio stays within [0,1] on every real step", () => {
    const ratios: number[] = []
    for (const message of fixture.messages) {
      if (message.type !== "assistant" || !message.tokens) continue
      const view = snapshot({
        messages: [toRequestMessage(message)],
        steps: 1,
        toolResults: 0,
        lastUsage: message.tokens,
      })
      const ratio = view.usage.cacheHitRatio as number
      expect(ratio).toBeGreaterThanOrEqual(0)
      expect(ratio).toBeLessThanOrEqual(1)
      ratios.push(ratio)
    }
    expect(ratios.length).toBeGreaterThan(100)
    // Cached tokens accumulate over a long session: later steps read far more
    // from cache than the first step does.
    expect(ratios[ratios.length - 1] as number).toBeGreaterThan(ratios[0] as number)
  })

  test("prompt size equals input + cache.read, not input alone", () => {
    const lastStep = [...fixture.messages].reverse().find((m) => m.type === "assistant" && m.tokens)
    const tokens = lastStep?.tokens as UsageInfo
    const view = snapshot({ messages: [], steps: 1, toolResults: 0, lastUsage: tokens })
    expect(view.usage.prompt).toBe(tokens.input + tokens.cache.read)
    expect(view.usage.generated).toBe(tokens.output + tokens.reasoning)
    expect(view.window.used).toBe(tokens.input + tokens.cache.read)
  })
})
