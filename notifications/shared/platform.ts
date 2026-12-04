/**
 * Platform primitives shared by the sound player and focus detector.
 *
 * No OpenCode host API is imported here. The module only depends on Node
 * built-ins, which keeps the shared package testable with `bun:test`.
 *
 * Child processes are budgeted: a probe or player that hangs is killed after a
 * timeout, and {@link killInflightCommands} lets plugin teardown stop any
 * process still running (for example a long `afplay`).
 */
import { execFile, type ChildProcess } from "node:child_process"

export const PLATFORM = process.platform
export const isMacOS = PLATFORM === "darwin"
export const isLinux = PLATFORM === "linux"
export const isSupported = isMacOS || isLinux

/**
 * A hung `osascript`/`xdotool`/player must never keep a probe promise pending
 * forever. Focus probes normally answer in tens of milliseconds; the player may
 * legitimately run for a few seconds.
 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000

/** Commands started through {@link runCommand} that have not settled yet. */
interface InflightCommand {
  child: ChildProcess
  /** Resolve the command promise as failed without waiting for the callback. */
  cancel: () => void
}

const inflight = new Set<InflightCommand>()

export interface RunCommandOptions {
  /** Kill the child if it outlives this budget. Defaults to 10s. */
  timeoutMs?: number
}

/** Escape a value for interpolation inside an AppleScript string literal. */
export const safe = (value: string): string =>
  String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")

/** Return the final path segment, or an empty string for an empty path. */
export const extractFilename = (path: string): string =>
  path ? (path.split("/").filter(Boolean).pop() ?? "") : ""

/** Run a command and return trimmed stdout, or `null` when it fails. */
export const runCommand = (
  args: string[],
  options: RunCommandOptions = {},
): Promise<string | null> => {
  if (args.length === 0) return Promise.resolve(null)

  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS

  return new Promise<string | null>((resolve) => {
    let settled = false
    let child: ChildProcess | undefined
    let entry: InflightCommand | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (entry) inflight.delete(entry)
      resolve(value)
    }

    timer = setTimeout(() => {
      // A child that ignored SIGTERM still has its callback resolved by the
      // host; this only guarantees the promise cannot hang on it.
      try {
        child?.kill("SIGTERM")
      } catch {
        // Best-effort termination.
      }
      finish(null)
    }, timeoutMs)
    // Never keep the host process alive just for a notification probe.
    ;(timer as { unref?: () => void }).unref?.()

    try {
      child = execFile(args[0], args.slice(1), { timeout: timeoutMs }, (error, stdout) => {
        finish(error ? null : String(stdout).trim())
      })
      // A synchronous mock callback may already have settled the promise and
      // left no real child to track.
      if (child && !settled) {
        entry = { child, cancel: () => finish(null) }
        inflight.add(entry)
      }
    } catch {
      finish(null)
    }
  })
}

/**
 * Terminate every command started by {@link runCommand} that is still running,
 * resolving its promise as failed.
 *
 * Called during plugin teardown so a sound or focus probe cannot outlive the
 * plugin generation that started it.
 */
export const killInflightCommands = (): void => {
  for (const entry of [...inflight]) {
    try {
      entry.child.kill("SIGTERM")
    } catch {
      // Best-effort termination.
    }
    entry.cancel()
  }
  inflight.clear()
}
