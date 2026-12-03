import { spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { RenderContext } from "../src/context"
import type { RuntimeSnapshot } from "../src/providers"
import { buildContext } from "../src/context"

/** Creates a throwaway directory that belongs to one test. */
export function tempDir(prefix = "prompt-slots-"): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Writes a file below `root`, creating parent directories. Returns its path. */
export function writeFile(root: string, name: string, content: string): string {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** Runs `body` with environment variables set, restoring the previous values afterwards. */
export function withEnv(vars: Record<string, string | undefined>, body: () => void): void {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    body()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** Runs `body` while swallowing `console.error`, for tests that assert on failure handling. */
export function withoutConsoleErrors(body: () => void): void {
  const spy = spyOn(console, "error").mockImplementation(() => undefined)
  try {
    body()
  } finally {
    spy.mockRestore()
  }
}

/** A render context with every platform-dependent field pinned. */
export function context(partialRoots: string[] = [], runtime: RuntimeSnapshot = {}): RenderContext {
  return buildContext({
    slot: "prompt",
    file: "/tmp/prompt.hbs",
    sources: [],
    directory: "/tmp/project",
    project: { directory: "/tmp/project", id: "proj_test" },
    model: { providerID: "test", id: "test-model" },
    session: { id: "ses_test", agent: "build" },
    version: "0.0.0",
    options: { timezone: "UTC", locale: "en-US" },
    partialRoots,
    runtime,
  })
}
