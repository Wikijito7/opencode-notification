import { beforeEach, describe, expect, it } from "bun:test"
import {
  execCalls,
  killedCalls,
  pendingCommandCount,
  releaseCommands,
  resetRuntime,
  runtime,
} from "./runtime-mocks"

const {
  DEFAULT_COMMAND_TIMEOUT_MS,
  extractFilename,
  killInflightCommands,
  runCommand,
  safe,
} = await import("../notifications/shared/platform")

beforeEach(() => {
  // Clear anything a previous test left running before resetting the capture
  // arrays, so kill assertions only see children started by this test.
  killInflightCommands()
  resetRuntime()
})

describe("shared platform command runner", () => {
  it("returns trimmed stdout on success", async () => {
    runtime.commandStdout = "  hello world  "

    await expect(runCommand(["echo", "hello"])).resolves.toBe("hello world")
    expect(execCalls).toEqual([{ file: "echo", args: ["hello"] }])
  })

  it("returns null when the command fails", async () => {
    runtime.commandError = true

    await expect(runCommand(["afplay", "/missing.aiff"])).resolves.toBeNull()
  })

  it("returns null for an empty argv without spawning a process", async () => {
    await expect(runCommand([])).resolves.toBeNull()
    expect(execCalls).toEqual([])
  })

  it("uses a 10s default budget for hung commands and players", () => {
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(10_000)
  })

  it("kills and resolves a command that outlives its timeout", async () => {
    runtime.deferCommands = true

    const result = runCommand(["afplay", "/long.aiff"], { timeoutMs: 5 })

    await expect(result).resolves.toBeNull()
    expect(killedCalls).toEqual([
      { file: "afplay", args: ["/long.aiff"], signal: "SIGTERM" },
    ])

    // The late host callback must not change the already-settled promise.
    releaseCommands()
  })

  it("kills every in-flight command and resolves their promises on teardown", async () => {
    runtime.deferCommands = true

    const first = runCommand(["afplay", "/one.aiff"])
    const second = runCommand(["osascript", "-e", "return true"])
    expect(pendingCommandCount()).toBe(2)

    killInflightCommands()

    await expect(Promise.all([first, second])).resolves.toEqual([null, null])
    expect(killedCalls).toEqual([
      { file: "afplay", args: ["/one.aiff"], signal: "SIGTERM" },
      {
        file: "osascript",
        args: ["-e", "return true"],
        signal: "SIGTERM",
      },
    ])

    releaseCommands()
  })

  it("does not kill commands that already settled", async () => {
    await runCommand(["echo", "done"])

    expect(killedCalls).toEqual([])
    expect(() => killInflightCommands()).not.toThrow()
  })

  it("stops tracking an in-flight command once it completes normally", async () => {
    runtime.deferCommands = true
    const pending = runCommand(["echo", "later"])
    expect(pendingCommandCount()).toBe(1)

    releaseCommands()
    await expect(pending).resolves.toBe("false")

    killInflightCommands()
    expect(killedCalls).toEqual([])
  })
})

describe("shared platform helpers", () => {
  it("escapes AppleScript string literals", () => {
    expect(safe('a "quoted" \\ path\nline')).toBe(
      'a \\"quoted\\" \\\\ path\\nline',
    )
  })

  it("extracts the final path segment", () => {
    expect(extractFilename("/a/b/c.ts")).toBe("c.ts")
    expect(extractFilename("plain")).toBe("plain")
    expect(extractFilename("")).toBe("")
    expect(extractFilename("/a/b/")).toBe("b")
  })
})
