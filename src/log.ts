const PREFIX = "[prompt-slots]"

/** Writes one diagnostic line to stderr, with the plugin prefix. */
export function warn(message: string, error?: unknown): void {
  if (error === undefined) console.error(`${PREFIX} ${message}`)
  else console.error(`${PREFIX} ${message}`, error)
}

/**
 * Diagnostics already printed, bounded so a long-lived service cannot grow
 * this set for every failing slot and session it has ever seen. The oldest
 * key is dropped first, which only means a very old failure may print twice.
 */
const MAX_REPORTED = 256
const reported = new Set<string>()

/**
 * Reports a hook failure once per scope and message. A broken slot file would
 * otherwise print on every model request of the session.
 */
export function report(scope: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const key = `${scope}:${message}`
  if (reported.has(key)) return
  if (reported.size >= MAX_REPORTED) {
    const oldest = reported.values().next().value
    if (oldest !== undefined) reported.delete(oldest)
  }
  reported.add(key)
  console.error(`${PREFIX} ${scope} failed: ${message}`)
}
