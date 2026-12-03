import { describe, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import {
  buildContext,
  isUsableLocale,
  isUsableTimeZone,
  localeOf,
  readEnvironment,
  resolveGitRepo,
  timezoneOf,
  type Source,
} from "../src/context"
import { tempDir, withEnv } from "./helpers"

/**
 * `env.isGitRepo` feeds a shipped section, so it must reflect the session
 * directory even when the host's environment source is absent: the probe is the
 * only answer a preview or a request without native instructions has.
 */

function environment(...lines: string[]): Source[] {
  return [{ key: "core/environment", text: lines.join("\n") }]
}

function contextAt(directory: string, frozen = false) {
  return buildContext({
    slot: "environment",
    file: join(directory, "environment.hbs"),
    sources: [],
    directory,
    version: "0.0.0",
    options: { timezone: "UTC", locale: "en-US" },
    partialRoots: [],
    frozen,
  })
}

describe("readEnvironment", () => {
  test("leaves isGitRepo undefined when the source does not report it", () => {
    expect(readEnvironment([]).isGitRepo).toBeUndefined()
    expect(readEnvironment(environment("Working directory: /tmp/x")).isGitRepo).toBeUndefined()
  })

  test("reads a reported yes/no as a real answer", () => {
    expect(readEnvironment(environment("Is directory a git repo: Yes")).isGitRepo).toBe(true)
    expect(readEnvironment(environment("Is directory a git repo: no")).isGitRepo).toBe(false)
  })

  test("trims the values it picks out of the source", () => {
    const native = readEnvironment(environment("Working directory:  /a/b ", "Workspace root folder: /a"))
    expect(native.cwd).toBe("/a/b")
    expect(native.workspaceRoot).toBe("/a")
  })
})

describe("resolveGitRepo", () => {
  test("probes the directory when the host did not report a value", () => {
    const root = tempDir()
    mkdirSync(join(root, ".git"))
    expect(resolveGitRepo(root, {})).toBe(true)
    // A nested session directory resolves through its ancestors.
    expect(resolveGitRepo(join(root, "nested"), {})).toBe(true)
    expect(resolveGitRepo(tempDir(), {})).toBe(false)
  })

  test("a reported value wins over the probe", () => {
    const root = tempDir()
    mkdirSync(join(root, ".git"))
    expect(resolveGitRepo(root, { isGitRepo: false })).toBe(false)
  })
})

describe("buildContext env", () => {
  test("probes git for a request without an environment source", () => {
    const root = tempDir()
    mkdirSync(join(root, ".git"))
    const context = contextAt(root)
    expect(context.env.cwd).toBe(root)
    expect(context.env.isGitRepo).toBe(true)
  })

  test("a frozen context never reports a repo", () => {
    const root = tempDir()
    mkdirSync(join(root, ".git"))
    const context = contextAt(root, true)
    expect(context.env.cwd).toBe("/frozen")
    expect(context.env.isGitRepo).toBe(false)
  })
})

describe("timezoneOf", () => {
  test("the environment override wins over config, config over the host zone", () => {
    withEnv({ OPENCODE_PROMPT_TIMEZONE: undefined }, () => {
      expect(timezoneOf({ timezone: "Asia/Tokyo" })).toBe("Asia/Tokyo")
      expect(timezoneOf({}).length).toBeGreaterThan(0)
    })
    withEnv({ OPENCODE_PROMPT_TIMEZONE: "Europe/Paris" }, () => {
      expect(timezoneOf({ timezone: "Asia/Tokyo" })).toBe("Europe/Paris")
    })
  })

  test("an unreadable zone falls back to the host zone", () => {
    withEnv({ OPENCODE_PROMPT_TIMEZONE: undefined }, () => {
      const host = Intl.DateTimeFormat().resolvedOptions().timeZone
      expect(timezoneOf({ timezone: "  " })).toBe(host)
      expect(timezoneOf({ timezone: 42 as unknown as string })).toBe(host)
    })
  })

  test("a zone Intl cannot build a formatter for loses to the host zone", () => {
    withEnv({ OPENCODE_PROMPT_TIMEZONE: undefined }, () => {
      const host = Intl.DateTimeFormat().resolvedOptions().timeZone
      // `now.human` interpolates the zone name, so a bogus one would print as if
      // it were in effect while every formatter silently used the host zone.
      expect(timezoneOf({ timezone: "Mars/Olympus_Mons" })).toBe(host)
      expect(isUsableTimeZone("Asia/Tokyo")).toBe(true)
      expect(isUsableTimeZone("Mars/Olympus_Mons")).toBe(false)
    })
  })
})

describe("localeOf", () => {
  test("keeps a usable locale and falls back to en-US", () => {
    expect(localeOf({ locale: "zh-CN" })).toBe("zh-CN")
    expect(localeOf({})).toBe("en-US")
    expect(localeOf({ locale: "" })).toBe("en-US")
    expect(localeOf({ locale: 42 as unknown as string })).toBe("en-US")
  })

  test("a malformed BCP 47 tag falls back to en-US", () => {
    // `Intl.DateTimeFormat("not a locale")` throws, so the weekday formatter
    // would be missing while `env.locale` still advertised the bad tag.
    expect(localeOf({ locale: "not a locale" })).toBe("en-US")
    expect(localeOf({ locale: "en_US" })).toBe("en-US")
    expect(isUsableLocale("de-DE")).toBe(true)
    expect(isUsableLocale("en_US")).toBe(false)
  })
})
