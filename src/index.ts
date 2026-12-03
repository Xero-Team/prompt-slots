import { readFileSync } from "node:fs"
import { Message, SystemPart } from "@opencode/ai/effect"
import { Plugin } from "@opencode/plugin"
import { CacheBreakDetector, systemText } from "./cacheBreak"
import { effectiveFlags, mergeOptions, readOptions, validateOptions, type Options } from "./config"
import {
  buildContext,
  instructionSources,
  localeOf,
  readEnvironment,
  resolveGitRepo,
  timezoneOf,
  type ContextInput,
  type RenderContext,
  type Source,
} from "./context"
import { renderFile } from "./content"
import { openSectionCache } from "./durable"
import { effectiveSlots, partialRoots, resolveSlot, searchRoots, type SlotFile } from "./files"
import { report, warn } from "./log"
import { touchedPaths, type RequestMatch } from "./match"
import {
  createRuntime,
  runtimeScope,
  type ForRequestInput,
  type RuntimeSnapshot,
  type ToolDefinition,
} from "./providers"
import { attachRegistry } from "./registry"
import { PromptSlotsRpc } from "./rpc"
import { assembleSections, StrictSectionError, type SectionSegment } from "./sections"
import { isDisabled, type HookName, type ToolMode } from "./slots"
import { buildStatus, emptyStatus, type SessionStatus } from "./status"

/**
 * Injects rendered text into OpenCode at named slot points and assembles the
 * main system prompt from the configured `sections`.
 *
 * The main prompt is section-based: `prompt.config.json` declares an ordered
 * list of named, gated sections, each rendered from a file under `sections/`.
 * Stable sections form the cached system prefix, dynamic sections are appended
 * as a system message at the end of the message history. There is no separate
 * monolithic system template.
 *
 * The remaining slot files live under `<session>/.opencode/prompt-inject/`,
 * `<workspace>/.opencode/prompt-inject/`, and `~/.config/opencode/prompt-inject/`,
 * searched most specific first. The file extension selects the engine, the file
 * name selects the slot. See README.md for the slot table and the script API.
 */

const DROPPED_BY_DEFAULT = ["core/date", "core/environment"]

type RequestHook = Exclude<HookName, "prompt" | "context">
type AnyRequestHook = Exclude<HookName, "prompt">

type EntryPut = Parameters<Plugin.Context["session"]["instructions"]["entry"]["put"]>[0]
/** The branded session id the client APIs expect; the hooks hand us one. */
type SessionID = EntryPut["sessionID"]

type RequestShape = {
  readonly sessionID: SessionID
  readonly agent?: string
  readonly model: { providerID: string; id: string; variant?: string }
  system: SystemPart[]
  messages: Message[]
  tools?: Record<string, { description: string; input: unknown }>
}

/** The request-derived render base. `directory` is always known: it is the session cwd. */
type RenderBase = Pick<ContextInput, "sources" | "project" | "model" | "session"> & { directory: string }

/** Which slot names feed a request-level hook other than the main context. */
const REQUEST_SLOTS: Record<RequestHook, { system: string; tail: string }> = {
  compaction: { system: "compaction.system", tail: "compaction.tail" },
  generate: { system: "generate.system", tail: "generate.tail" },
  title: { system: "title.system", tail: "title.tail" },
}

/** One system part per section, carrying its cache tier and content hash. */
function segmentPart(segment: SectionSegment): SystemPart {
  return {
    type: "text",
    text: segment.text,
    cache: { type: segment.tier === "immutable" ? "persistent" : "ephemeral" },
    metadata: { promptSlots: { id: segment.id, tier: segment.tier, hash: segment.hash } },
  }
}

/**
 * Builds the replacement system array: one part per prefix section, then one
 * part carrying the native instruction sources that hold real session data.
 *
 * One part per section keeps each segment addressable for hashing and diffs,
 * and lets the cache tier reach the provider: immutable sections get a
 * persistent cache hint, stable ones an ephemeral hint. Volatile sections never
 * appear here (they land in the message tail).
 */
function replacement(options: Options, sources: readonly Source[], segments: readonly SectionSegment[]): SystemPart[] {
  // Both lists come from untrusted JSON; a non-array is ignored here and named
  // by `validateOptions`.
  const keepOnly = Array.isArray(options.keepInstructionKeys) ? new Set(options.keepInstructionKeys) : undefined
  const extra = Array.isArray(options.dropInstructionKeys) ? options.dropInstructionKeys : []
  const dropped = new Set([...DROPPED_BY_DEFAULT, ...extra])
  const kept = keepOnly
    ? sources.filter((source) => keepOnly.has(source.key))
    : sources.filter((source) => !dropped.has(source.key))

  const next: SystemPart[] = segments.map(segmentPart)
  if (kept.length > 0) {
    next.push({
      type: "text",
      text: kept.map((source) => source.text).join("\n\n"),
      metadata: { experimental: { instructions: kept } },
    })
  }
  return next
}

/** Combines rendered text with the value the host already had. */
function combine(base: string, text: string, mode: ToolMode): string {
  if (mode === "replace" || base.trim().length === 0) return text
  return mode === "append" ? `${base}\n\n${text}` : `${text}\n\n${base}`
}

/**
 * Overrides one input property's description in place. The request carries a
 * JSON Schema object; a parameter the tool does not declare is left alone so a
 * stale slot file cannot invent an argument.
 */
function applyParameter(input: unknown, parameter: string, text: string, mode: ToolMode): void {
  if (!input || typeof input !== "object") return
  const properties = (input as { properties?: unknown }).properties
  if (!properties || typeof properties !== "object") return

  const target = (properties as Record<string, unknown>)[parameter]
  if (!target || typeof target !== "object") return

  const node = target as { description?: unknown }
  const current = typeof node.description === "string" ? node.description : ""
  node.description = combine(current, text, mode)
}

export default Plugin.define({
  id: "prompt-slots",
  async setup(ctx) {
    const version = ctx.app.version
    const directory = ctx.location.directory
    const projectDirectory = ctx.location.project.directory
    const projectID = ctx.location.project.id

    const settings = (roots: readonly string[]): Options =>
      mergeOptions(readOptions(roots), (ctx.options ?? {}) as Options)

    const runtime = await createRuntime(ctx)
    const memo = await openSectionCache(ctx)
    const detector = new CacheBreakDetector()

    /**
     * Renders one template file under a name. `name` decides the runtime scope
     * (stable prefix vs. full snapshot), so sections can pass their own id and
     * still get the same cache-tier treatment as built-in slots.
     */
    const renderPath = async (
      path: string,
      name: string,
      roots: readonly string[],
      options: Options,
      base: RenderBase,
      dynamicRuntime?: RuntimeSnapshot,
      scopeOverride?: "stable" | "full",
      frozen?: boolean,
    ): Promise<string | undefined> => {
      // System-class slots start the cached prefix, so they never see values
      // that change between requests (usage, message stats, window occupancy).
      const scope = scopeOverride ?? runtimeScope(name)
      const snapshot = scope === "stable" ? runtime.stable : (dynamicRuntime ?? runtime.stable)

      const context: RenderContext = buildContext({
        ...base,
        slot: name,
        file: path,
        version,
        options,
        partialRoots: partialRoots(roots),
        runtime: frozen ? {} : snapshot,
        frozen,
      })
      return renderFile(path, context)
    }

    const renderSlot = async (
      file: SlotFile,
      roots: readonly string[],
      options: Options,
      base: RenderBase,
      dynamicRuntime?: RuntimeSnapshot,
    ): Promise<string | undefined> => renderPath(file.path, file.slot.name, roots, options, base, dynamicRuntime)

    /**
     * Session location, refreshed per request.
     *
     * `ctx.location` describes where this plugin instance loaded, which is not
     * necessarily where the session lives: a session can move. The lookup is
     * cached briefly so tool-driven continuations do not issue an IPC call per
     * step, and a failure falls back to the instance location.
     */
    type SessionLocation = { directory: string; projectDirectory: string; projectID: string }
    const LOCATION_TTL_MS = 5_000
    const MAX_LOCATION_SESSIONS = 20
    const locations = new Map<string, { at: number; value: SessionLocation }>()

    const locationFor = async (sessionID: SessionID): Promise<SessionLocation> => {
      const cached = locations.get(sessionID)
      if (cached && Date.now() - cached.at < LOCATION_TTL_MS) return cached.value

      let value: SessionLocation = { directory, projectDirectory, projectID }
      try {
        const session = await ctx.session.get({ sessionID })
        value = {
          directory: session.location.directory,
          // The project checkout is only known for this instance's project; a
          // session from another project falls back to its own directory.
          projectDirectory: session.projectID === projectID ? projectDirectory : session.location.directory,
          projectID: session.projectID,
        }
      } catch (error) {
        report("session location", error)
      }

      if (!locations.has(sessionID) && locations.size >= MAX_LOCATION_SESSIONS) {
        const oldest = locations.keys().next().value
        if (oldest !== undefined) locations.delete(oldest)
      }
      locations.set(sessionID, { at: Date.now(), value })
      return value
    }

    /**
     * Instruction entries: `entry.<key>` files become `<context key>` blocks on
     * the session, outside the message history. Writes are diffed against the
     * last values this plugin published, so an unchanged entry is not re-sent
     * and a deleted file is removed instead of lingering.
     */
    const publishedEntries = new Map<string, Map<string, string>>()
    const MAX_ENTRY_SESSIONS = 20

    /**
     * Tool-slot targets already reported missing. A slot naming a tool this
     * request does not carry is skipped silently otherwise, which is the exact
     * failure mode of a stale name or of MCP tools hidden behind Code Mode.
     */
    const warnedToolTargets = new Set<string>()
    const MAX_WARNED_TOOL_TARGETS = 50

    const applyEntries = async (
      sessionID: SessionID,
      roots: readonly string[],
      options: Options,
      base: RenderBase & { directory: string },
      dynamicRuntime: RuntimeSnapshot,
    ): Promise<number> => {
      const disabled = options.disabled ?? []
      const desired = new Map<string, string>()

      for (const [name, file] of effectiveSlots(roots, options.slots, base.directory)) {
        if (file.slot.kind !== "entry") continue
        if (isDisabled(name, disabled)) continue
        const text = await renderSlot(file, roots, options, base, dynamicRuntime)
        if (text !== undefined) desired.set(file.slot.key, text)
      }

      const previous = publishedEntries.get(sessionID) ?? new Map<string, string>()

      for (const key of [...previous.keys()]) {
        if (desired.has(key)) continue
        await ctx.session.instructions.entry.remove({ sessionID, key })
        previous.delete(key)
      }

      for (const [key, value] of desired) {
        if (previous.get(key) === value) continue
        await ctx.session.instructions.entry.put({ sessionID, key, value })
        previous.set(key, value)
      }

      if (previous.size === 0) {
        publishedEntries.delete(sessionID)
      } else {
        if (!publishedEntries.has(sessionID) && publishedEntries.size >= MAX_ENTRY_SESSIONS) {
          const oldest = publishedEntries.keys().next().value
          if (oldest !== undefined) publishedEntries.delete(oldest)
        }
        publishedEntries.set(sessionID, previous)
      }
      return desired.size
    }

    /** Last assembled request per session, for the RPC status call. */
    const statuses = new Map<string, SessionStatus>()
    const MAX_STATUS_SESSIONS = 10

    const statusFor = (sessionID: string): SessionStatus =>
      statuses.get(sessionID) ?? emptyStatus(sessionID, directory, "replace")

    const applyRequest = async (hook: AnyRequestHook, event: RequestShape): Promise<void> => {
      const origin = await locationFor(event.sessionID)
      const sources = instructionSources(event.system)
      const native = readEnvironment(sources)
      const cwd = native.cwd ?? origin.directory
      const workspaceRoot = native.workspaceRoot ?? origin.projectDirectory
      const roots = searchRoots(cwd, workspaceRoot)
      const options = settings(roots)
      const disabled = options.disabled ?? []

      const base: RenderBase = {
        sources,
        directory: cwd,
        project: { directory: workspaceRoot, id: origin.projectID },
        model: event.model,
        session: { id: event.sessionID, agent: event.agent ?? "unknown" },
      }

      const requestInfo: ForRequestInput = {
        sessionID: event.sessionID,
        agent: event.agent,
        model: event.model,
        messages: event.messages,
        tools: event.tools,
      }
      const dynamicRuntime = runtime.forRequest(requestInfo)

      // Filled by the context branch; recorded after tool descriptions are
      // patched so the detector sees the payload actually sent to the model.
      type Detection = { systemText: string; sectionHashes: Record<string, string> }
      let detection: Detection | undefined

      const read = async (name: string): Promise<string | undefined> => {
        if (isDisabled(name, disabled)) return undefined
        const file = resolveSlot(name, roots, options.slots, cwd)
        if (!file) return undefined
        return renderSlot(file, roots, options, base, dynamicRuntime)
      }

      if (hook === "context") {
        // Structural problems are reported once per message; a malformed
        // section must not silently alter the whole prompt.
        for (const problem of validateOptions(options)) {
          report(`config ${problem.path}`, new Error(problem.message))
        }

        // The main prompt is assembled entirely from named sections. Immutable
        // and stable sections form the cached system prefix; volatile sections
        // land at the end of the message history.
        const match: RequestMatch = {
          tools: Object.keys(event.tools ?? {}),
          model: `${event.model.providerID}/${event.model.id}`,
          ...(event.agent !== undefined ? { agent: event.agent } : {}),
          paths: touchedPaths(event.messages, cwd),
        }

        const sections = await assembleSections({
          options,
          roots,
          base: cwd,
          memo,
          match,
          influence: {
            version,
            locale: localeOf(options),
            // Must match what `buildContext` resolves, or a cached stable
            // section keeps text rendered under a different zone/repo state.
            timezone: timezoneOf(options),
            flags: effectiveFlags(options),
            model: {
              id: event.model.id,
              provider: event.model.providerID,
              variant: event.model.variant ?? "default",
            },
            session: { id: event.sessionID, agent: event.agent ?? "unknown" },
            env: { cwd, workspaceRoot, isGitRepo: resolveGitRepo(cwd, native) },
          },
          readSource: (path) => {
            try {
              return readFileSync(path, "utf8")
            } catch {
              return undefined
            }
          },
          render: (request) =>
            renderPath(
              request.path,
              request.id,
              roots,
              options,
              base,
              dynamicRuntime,
              request.scope === "dynamic" ? "full" : "stable",
              request.frozen,
            ),
          report,
        })

        // `replace` means replace: when no section renders, the host's system
        // parts go away as well, leaving only the instruction sources the
        // replacement keeps. Leaving the native prompt in place would silently
        // ignore the configured mode.
        if ((options.mode ?? "replace") === "append") {
          for (const segment of sections.segments) event.system.push(segmentPart(segment))
        } else {
          event.system.splice(0, event.system.length, ...replacement(options, sources, sections.segments))
        }
        if (sections.dynamic !== undefined) event.messages.push(Message.system(sections.dynamic))
        detection = {
          // The prefix the detector compares is the whole system array after
          // replacement/appending, native sources included: a changed
          // `AGENTS.md` is a real prefix change, not a server-side miss.
          systemText: systemText(event.system),
          sectionHashes: Object.fromEntries(sections.audits.map((a) => [a.id, a.hash])),
        }

        let entries = publishedEntries.get(event.sessionID)?.size ?? 0
        try {
          entries = await applyEntries(event.sessionID, roots, options, base, dynamicRuntime)
        } catch (error) {
          report("entry", error)
        }

        if (statuses.size >= MAX_STATUS_SESSIONS && !statuses.has(event.sessionID)) {
          const oldest = statuses.keys().next().value
          if (oldest !== undefined) statuses.delete(oldest)
        }
        const compaction = detector.lastCompaction(event.sessionID)
        statuses.set(
          event.sessionID,
          buildStatus({
            sessionID: event.sessionID,
            directory: cwd,
            mode: options.mode ?? "replace",
            audits: sections.audits,
            skipped: sections.skipped,
            entries,
            usage: runtime.usageFor(event.sessionID),
            pricing: runtime.pricingFor(event.model),
            ...(sections.budget !== undefined
              ? { budget: { limit: sections.budget.limit, used: sections.budget.used } }
              : {}),
            diagnosis: detector.last(event.sessionID),
            ...(compaction !== undefined
              ? { compaction: { before: compaction.before, after: compaction.after, retained: compaction.retained } }
              : {}),
          }),
        )
      } else {
        const slots = REQUEST_SLOTS[hook]
        const text = await read(slots.system)
        if (text !== undefined) event.system.push(SystemPart.make(text))
        const tail = await read(slots.tail)
        if (tail !== undefined) event.messages.push(Message.system(tail))
      }

      // Tool descriptions and parameter descriptions are part of the request
      // payload, so they are set here rather than through a registry transform:
      // a transform updates the tool registry, but the model request still
      // carries the captured definition.
      if (event.tools) {
        for (const [name, file] of effectiveSlots(roots, options.slots, cwd)) {
          if (file.slot.kind !== "pattern" || file.slot.group !== "tool") continue
          if (file.slot.field === "result") continue
          if (isDisabled(name, disabled)) continue

          const tool = event.tools[file.slot.target]
          if (!tool) {
            if (!warnedToolTargets.has(file.slot.target)) {
              if (warnedToolTargets.size >= MAX_WARNED_TOOL_TARGETS) {
                const oldest = warnedToolTargets.values().next().value
                if (oldest !== undefined) warnedToolTargets.delete(oldest)
              }
              warnedToolTargets.add(file.slot.target)
              const registered = Array.isArray(runtime.stable.tools) && runtime.stable.tools.includes(file.slot.target)
              warn(
                registered
                  ? `tool slot target "${file.slot.target}" is registered but not in this request ` +
                      "(agent permissions, or MCP Code Mode); slot skipped"
                  : `tool slot target "${file.slot.target}" is not registered; slot skipped`,
              )
            }
            continue
          }

          const text = await renderSlot(file, roots, options, base, dynamicRuntime)
          if (text === undefined) continue

          const mode: ToolMode = file.slot.mode ?? "replace"
          if (file.slot.field === "description") {
            tool.description = combine(tool.description, text, mode)
          } else if (file.slot.parameter) {
            applyParameter(tool.input, file.slot.parameter, text, mode)
          }
        }
      }

      // Record the prefix that will be sent, with the tool descriptions already
      // patched, aligned with the previous step's usage carried by this request.
      if (detection && options.cacheDiagnostics !== false && hook === "context") {
        const tools: Record<string, ToolDefinition> = {}
        for (const [name, tool] of Object.entries(event.tools ?? {})) {
          tools[name] = { description: tool.description, input: tool.input }
        }
        detector.record(event.sessionID, {
          ...detection,
          tools,
          model: event.model,
          usage: runtime.usageFor(event.sessionID),
        })
      }
    }

    /** Runs one request hook, reporting a single line per distinct failure. */
    const requestHook = async (hook: AnyRequestHook, event: RequestShape): Promise<void> => {
      try {
        await applyRequest(hook, event)
      } catch (error) {
        // Under `strict`, a section fault is meant to reject the model request;
        // the host surfaces the message, so do not swallow it here.
        if (error instanceof StrictSectionError) throw error
        report(hook, error)
      }
    }

    await ctx.session.hook("context", (event) => requestHook("context", event))
    await ctx.session.hook("compaction", (event) => {
      detector.notifyCompaction(event.sessionID)
      memo.clear()
      return requestHook("compaction", event)
    })
    await ctx.session.hook("generate", (event) => requestHook("generate", event))
    await ctx.session.hook("title", (event) => requestHook("title", event))

    await ctx.session.hook("prompt", async (event) => {
      try {
        const origin = await locationFor(event.sessionID)
        const roots = searchRoots(origin.directory, origin.projectDirectory)
        const options = settings(roots)
        if (isDisabled("prompt", options.disabled ?? [])) return

        const file = resolveSlot("prompt", roots, options.slots, origin.directory)
        if (!file) return

        const dynamicRuntime = runtime.forRequest({ sessionID: event.sessionID })
        const text = await renderSlot(
          file,
          roots,
          options,
          {
            sources: [],
            directory: origin.directory,
            project: { directory: origin.projectDirectory, id: origin.projectID },
            session: { id: event.sessionID, agent: "unknown" },
          },
          dynamicRuntime,
        )
        if (text === undefined) return

        // Appending only adds length at the end, so existing mention offsets stay valid.
        event.prompt.text = event.prompt.text.length > 0 ? `${event.prompt.text}\n\n${text}` : text
      } catch (error) {
        report("prompt", error)
      }
    })

    const roots = () => searchRoots(directory, projectDirectory)

    await ctx.tool.hook("execute.after", async (event) => {
      try {
        if (event.status !== "completed") return

        const origin = await locationFor(event.sessionID)
        const requestRoots = searchRoots(origin.directory, origin.projectDirectory)
        const options = settings(requestRoots)
        const name = `tool.${event.tool}.result`
        if (isDisabled(name, options.disabled ?? [])) return

        const file = resolveSlot(name, requestRoots, options.slots, origin.directory)
        if (!file) return

        const dynamicRuntime = runtime.forRequest({
          sessionID: event.sessionID,
          agent: String(event.agent),
          tool: {
            name: event.tool,
            codemode: event.codemode,
            ...(event.info ? { description: event.info.description } : {}),
          },
        })
        const text = await renderSlot(
          file,
          requestRoots,
          options,
          {
            sources: [],
            directory: origin.directory,
            project: { directory: origin.projectDirectory, id: origin.projectID },
            session: { id: event.sessionID, agent: String(event.agent) },
          },
          dynamicRuntime,
        )
        if (text === undefined) return

        const current = event.result.content
        event.result =
          typeof current === "string"
            ? { ...event.result, content: `${current}\n\n${text}` }
            : { ...event.result, content: [...(current ?? []), { type: "text", text }] }
      } catch (error) {
        report("tool result", error)
      }
    })

    const registry = await attachRegistry(ctx, {
      version,
      directory,
      projectID,
      roots,
      options: () => settings(roots()),
      runtime: runtime.stable,
    })
    registry.start()

    await ctx.rpc.register(PromptSlotsRpc, {
      status: (input) => Promise.resolve(statusFor((input as { sessionID: string }).sessionID)),
    })

    return () => {
      registry.stop()
      runtime.stop()
      detector.reset()
      memo.clear()

      // Best-effort: leave no `<context>` blocks behind from a plugin that is
      // being unloaded. Errors are irrelevant during teardown.
      for (const [sessionID, entries] of publishedEntries) {
        for (const key of entries.keys()) {
          void ctx.session.instructions.entry.remove({ sessionID, key }).catch(() => undefined)
        }
      }
      publishedEntries.clear()
      statuses.clear()
      locations.clear()
    }
  },
})
