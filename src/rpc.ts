import { Rpc } from "@opencode/plugin/rpc"

/**
 * The server→TUI contract for prompt-slots.
 *
 * The TUI runs in a separate process, so it cannot read the assembler's state
 * directly. `status` returns the last assembled request for one session: the
 * section list with tiers and hashes, the sections that were skipped and why,
 * the estimated token total, the published entry count, the cache hit ratio the
 * request carried, and the most recent cache-break diagnosis.
 *
 * The shape is JSON Schema so external clients can call it too.
 */
const section = {
  type: "object",
  properties: {
    id: { type: "string" },
    tier: { type: "string" },
    scope: { type: "string" },
    chars: { type: "number" },
    tokens: { type: "number" },
    hash: { type: "string" },
    cached: { type: "boolean" },
  },
  required: ["id", "tier", "scope", "chars", "tokens", "hash", "cached"],
  additionalProperties: false,
} as const

const skip = {
  type: "object",
  properties: {
    id: { type: "string" },
    reason: { type: "string" },
    detail: { type: "string" },
  },
  required: ["id", "reason"],
  additionalProperties: false,
} as const

const status = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    directory: { type: "string" },
    mode: { type: "string" },
    sections: { type: "array", items: section },
    skipped: { type: "array", items: skip },
    tokens: { type: "number" },
    entries: { type: "number" },
    cache: {
      type: "object",
      properties: {
        read: { type: "number" },
        prompt: { type: "number" },
        hitRatio: { type: "number" },
      },
      required: ["read", "prompt", "hitRatio"],
      additionalProperties: false,
    },
    cost: {
      type: "object",
      properties: {
        input: { type: "number" },
        output: { type: "number" },
        cacheRead: { type: "number" },
        cacheWrite: { type: "number" },
        total: { type: "number" },
      },
      required: ["input", "output", "cacheRead", "cacheWrite", "total"],
      additionalProperties: false,
    },
    budget: {
      type: "object",
      properties: {
        limit: { type: "number" },
        used: { type: "number" },
      },
      required: ["limit", "used"],
      additionalProperties: false,
    },
    break: {
      type: "object",
      properties: {
        frame: { type: "number" },
        tokenDrop: { type: "number" },
        reason: { type: "string" },
      },
      required: ["frame", "tokenDrop", "reason"],
      additionalProperties: false,
    },
    compaction: {
      type: "object",
      properties: {
        before: { type: "number" },
        after: { type: "number" },
        retained: { type: "number" },
      },
      required: ["before", "after", "retained"],
      additionalProperties: false,
    },
  },
  required: ["sessionID", "directory", "mode", "sections", "tokens", "entries"],
  additionalProperties: false,
} as const

export const PromptSlotsRpc = Rpc.define({
  id: "prompt-slots",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: status,
    },
  },
  events: {},
})
