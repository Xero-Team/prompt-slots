import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { PromptSlotsRpc } from "./rpc"
import type { SessionStatus } from "./status"

/**
 * TUI part: reports what the last assembled request carried.
 *
 * The TUI runs in a different process from the plugin server, so it reads the
 * assembler's snapshot through the `status` RPC instead of shared memory.
 * `/slots` asks for it on demand: the snapshot is per session and only changes
 * when a request is assembled, so pulling it when the dialog opens is enough.
 */

/** JSON Schema outputs arrive as `unknown`; the server validates them against the same shape. */
const asStatus = (value: unknown): SessionStatus => value as SessionStatus

function tokens(value: number): string {
  return value < 1000 ? String(value) : `${Math.round(value / 100) / 10}k`
}

/** Keeps a sub-cent estimate from collapsing to "$0.00". */
function usd(value: number): string {
  if (value === 0) return "$0"
  return value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(4)}`
}

/** The dialog's first line: size, cost, and whether the prefix still caches. */
function summary(status: SessionStatus): string {
  const count = status.sections.length
  const parts = [count === 1 ? "1 section" : `${count} sections`, `${tokens(status.tokens)} tok`]
  const skipped = status.skipped?.length ?? 0
  if (skipped > 0) parts.push(`${skipped} skipped`)
  if (status.cache) parts.push(`${Math.round(status.cache.hitRatio * 100)}% cache`)
  if (status.cost) parts.push(usd(status.cost.total))
  if (status.budget) parts.push(`${tokens(status.budget.used)}/${tokens(status.budget.limit)} budget`)
  if (status.break) parts.push("cache break")
  if (status.compaction) parts.push("after compaction")
  return parts.join(" · ")
}

/** The dialog body: the summary line, then one line per section and skip. */
function details(status: SessionStatus): string {
  const lines = [summary(status), status.directory]

  const width = Math.max(2, ...status.sections.map((section) => section.id.length))
  for (const section of status.sections) {
    const id = section.id.padEnd(width)
    const tier = section.tier.padEnd(9)
    const size = tokens(section.tokens).padStart(6)
    lines.push(`${id}  ${tier} ${size} tok  ${section.cached ? "cached" : "fresh"}`)
  }
  if (status.sections.length === 0) lines.push("no request assembled yet")

  const skipped = status.skipped ?? []
  if (skipped.length > 0) {
    lines.push("")
    const skipWidth = Math.max(2, ...skipped.map((entry) => entry.id.length))
    for (const entry of skipped) {
      const detail = entry.detail !== undefined ? `  ${entry.detail}` : ""
      lines.push(`- ${entry.id.padEnd(skipWidth)}  ${entry.reason}${detail}`)
    }
  }

  if (status.cache) lines.push(`cache ${tokens(status.cache.read)} of ${tokens(status.cache.prompt)} prompt tokens`)
  if (status.cost) {
    const cost = status.cost
    lines.push(
      `cost ${usd(cost.total)} ` +
        `(input ${usd(cost.input)}, output ${usd(cost.output)}, ` +
        `cache read ${usd(cost.cacheRead)}, write ${usd(cost.cacheWrite)})`,
    )
  }
  if (status.budget) {
    lines.push(`budget ${tokens(status.budget.used)} of ${tokens(status.budget.limit)} prefix tokens`)
  }
  if (status.break) lines.push(`prefix broke at frame ${status.break.frame}: ${status.break.reason}`)
  if (status.compaction) {
    const percent = Math.round(status.compaction.retained * 100)
    lines.push(
      `after compaction: ${tokens(status.compaction.before)} → ${tokens(status.compaction.after)} cache read (${percent}% retained)`,
    )
  }
  if (status.entries > 0) lines.push(`${status.entries} instruction entries published`)

  return lines.join("\n")
}

/** `/slots` and the palette entry: the snapshot for the session on screen. */
async function showStatus(context: Context): Promise<void> {
  const route = context.ui.router.current()
  if (route.type !== "session") {
    context.ui.toast.show({ message: "Open a session to inspect its prompt sections." })
    return
  }

  let status: SessionStatus
  try {
    status = asStatus(await context.client.rpc(PromptSlotsRpc).status({ sessionID: route.sessionID }))
  } catch {
    context.ui.toast.show({ variant: "error", message: "prompt-slots is not serving requests." })
    return
  }

  await context.ui.dialog.alert({ title: "Prompt slots", message: details(status) })
}

export default Plugin.define({
  id: "prompt-slots.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "prompt-slots.status",
          title: "Show prompt slots",
          description: "Sections, token estimate, and cache state of the last request",
          group: "Prompt slots",
          palette: true,
          slash: { name: "slots" },
          run: () => showStatus(context),
        },
      ],
    }))
  },
})
