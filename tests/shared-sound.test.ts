import { beforeEach, describe, expect, it } from "bun:test"
import {
  execCalls,
  FAKE_HOME,
  resetRuntime,
  runtime,
} from "./runtime-mocks"

const { DEFAULTS } = await import("../notifications/shared/config")
const { resolveSoundPath, playSound, playConfiguredSound } = await import(
  "../notifications/shared/sound"
)

beforeEach(() => {
  resetRuntime()
  console.warn = () => {}
})

describe("shared sound resolution", () => {
  it("uses an existing absolute path as-is", () => {
    const path = "/Users/assert-ape/custom/alert.aiff"
    runtime.existingPaths.add(path)

    expect(resolveSoundPath(path)).toBe(path)
  })

  it("expands ~/ to the home directory", () => {
    const expanded = `${FAKE_HOME}/Sounds/chime.aiff`
    runtime.existingPaths.add(expanded)

    expect(resolveSoundPath("~/Sounds/chime.aiff")).toBe(expanded)
  })

  it("resolves system sound stems on macOS", () => {
    const path = "/System/Library/Sounds/Glass.aiff"
    runtime.existingPaths.add(path)

    expect(resolveSoundPath("Glass")).toBe(path)
  })

  it("retries a missing absolute path as a basename stem", () => {
    const path = "/System/Library/Sounds/Funk.aiff"
    runtime.existingPaths.add(path)

    expect(resolveSoundPath("/missing/custom/Funk.aiff")).toBe(path)
  })

  it("uses the platform fallback when the configured stem is missing", () => {
    const fallback = "/System/Library/Sounds/Glass.aiff"
    runtime.existingPaths.add(fallback)

    expect(resolveSoundPath("Nope")).toBe(fallback)
  })

  it("returns null when neither the sound nor a fallback exists", () => {
    expect(resolveSoundPath("Nope")).toBeNull()
  })

  it("plays through the mocked platform player only", async () => {
    const path = "/System/Library/Sounds/Glass.aiff"

    await playSound(path)

    expect(execCalls).toEqual([{ file: "afplay", args: [path] }])
  })

  it("honours soundEnabled in playConfiguredSound", async () => {
    const path = "/System/Library/Sounds/Glass.aiff"
    runtime.existingPaths.add(path)
    const config = {
      ...DEFAULTS,
      soundEnabled: true,
      sounds: { ...DEFAULTS.sounds, idle: "Glass" },
    }

    await playConfiguredSound(config, "idle")
    expect(execCalls).toEqual([{ file: "afplay", args: [path] }])

    execCalls.length = 0
    await playConfiguredSound({ ...config, soundEnabled: false }, "idle")
    expect(execCalls).toEqual([])
  })

  it("caches a resolved path so later filesystem changes are ignored", () => {
    const path = "/Users/assert-ape/custom/cached.aiff"
    runtime.existingPaths.add(path)
    const cache = new Map<string, string | null>()

    expect(resolveSoundPath(path, cache)).toBe(path)

    // Removing the file after the first lookup proves the cache is consulted
    // instead of running existsSync again.
    runtime.existingPaths.delete(path)
    expect(resolveSoundPath(path, cache)).toBe(path)
    expect(cache.get(path)).toBe(path)
  })

  it("caches a negative result so a missing sound stays silent", () => {
    const cache = new Map<string, string | null>()

    expect(resolveSoundPath("Missing", cache)).toBeNull()
    expect(cache.get("Missing")).toBeNull()

    // A fallback that appears later must not bypass the cached miss.
    runtime.existingPaths.add("/System/Library/Sounds/Glass.aiff")
    expect(resolveSoundPath("Missing", cache)).toBeNull()
  })

  it("resolves each distinct configured value only once", () => {
    const first = "/System/Library/Sounds/Glass.aiff"
    const second = "/System/Library/Sounds/Funk.aiff"
    runtime.existingPaths.add(first)
    runtime.existingPaths.add(second)
    const cache = new Map<string, string | null>()

    expect(resolveSoundPath("Glass", cache)).toBe(first)
    expect(resolveSoundPath("Funk", cache)).toBe(second)
    expect([...cache.keys()]).toEqual(["Glass", "Funk"])
  })

  it("passes the cache through playConfiguredSound", async () => {
    const path = `${FAKE_HOME}/Sounds/cached-idle.aiff`
    runtime.existingPaths.add(path)
    const config = {
      ...DEFAULTS,
      soundEnabled: true,
      sounds: { ...DEFAULTS.sounds, idle: `~/Sounds/cached-idle.aiff` },
    }
    const cache = new Map<string, string | null>()

    await playConfiguredSound(config, "idle", cache)
    runtime.existingPaths.delete(path)
    await playConfiguredSound(config, "idle", cache)

    expect(execCalls).toEqual([
      { file: "afplay", args: [path] },
      { file: "afplay", args: [path] },
    ])
  })
})
