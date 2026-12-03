/**
 * Glob matching for section predicates and tool targets.
 *
 * `*` matches any run of characters; everything else is literal. This is
 * deliberately narrower than a full glob library: segment separators are not
 * special, so `src/*.ts` matches `src/a/b.ts` as well as `src/a.ts`. The
 * patterns in `prompt.config.json` are meant to be readable, not exact.
 *
 * `isDisabled` keeps its own prefix rule; a `tool.*` entry there means "every
 * slot under tool", which is not the same thing as a glob.
 */
export function globMatch(pattern: string, value: string): boolean {
  let source = "^"
  for (const char of pattern) {
    if (char === "*") {
      source += ".*"
      continue
    }
    source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
  }
  return new RegExp(`${source}$`, "s").test(value)
}
