/**
 * Shared terminal-focus detection.
 *
 * Focus suppression prefers the terminal's own focus/blur reporting (reliable
 * on Wayland/KDE) and falls back to the platform detectors, failing open when
 * focus cannot be determined. The renderer is passed in structurally so this
 * module stays independent of both host API generations.
 */
import { readFileSync } from "node:fs"
import { isLinux, isMacOS, runCommand, safe } from "./platform"
import type { FocusRenderer, FocusTracker, NotificationsConfig } from "./types"

type TerminalProcessMap = Record<string, string | null>

/**
 * Focus probes should answer in tens of milliseconds. A hung `osascript`,
 * `xdotool`, `xprop` or `ps` must not stall notification delivery, so probes
 * are killed well before the generic command budget.
 */
export const FOCUS_PROBE_TIMEOUT_MS = 2_000

const probeOptions = { timeoutMs: FOCUS_PROBE_TIMEOUT_MS }

const MACOS_TERMINAL_PROCESS_NAMES: TerminalProcessMap = {
  ghostty: "Ghostty",
  kitty: "kitty",
  iterm: "iTerm2",
  iterm2: "iTerm2",
  wezterm: "WezTerm",
  alacritty: "Alacritty",
  terminal: "Terminal",
  apple_terminal: "Terminal",
  hyper: "Hyper",
  warp: "Warp",
  vscode: "Code",
  "vscode-insiders": "Code - Insiders",
}

const LINUX_TERMINAL_PROCESS_NAMES: TerminalProcessMap = {
  ghostty: "ghostty",
  kitty: "kitty",
  iterm: null,
  iterm2: null,
  wezterm: "wezterm-gui",
  alacritty: "alacritty",
  terminal: null,
  apple_terminal: null,
  hyper: "hyper",
  warp: null,
  vscode: "code",
  "vscode-insiders": "code-insiders",
}

const detectTerminalViaPsMacOS = async (): Promise<string | null> => {
  const knownNames = new Set(
    Object.values(MACOS_TERMINAL_PROCESS_NAMES).filter((value): value is string => value !== null),
  )
  let pid = process.ppid
  while (pid && pid > 1) {
    const output = await runCommand(["ps", "-o", "comm=,ppid=", "-p", String(pid)], probeOptions)
    if (!output) break
    const parts = output.split(/\s+/)
    const comm = parts[0]
    const ppid = parseInt(parts[1])
    if (knownNames.has(comm)) return comm
    if (!ppid || ppid === pid) break
    pid = ppid
  }
  return null
}

const detectTerminalViaProcLinux = async (): Promise<string | null> => {
  const knownNames = new Set(
    Object.values(LINUX_TERMINAL_PROCESS_NAMES).filter((value): value is string => value !== null),
  )
  let pid = process.ppid
  while (pid && pid > 1) {
    try {
      const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim()
      if (knownNames.has(comm)) return comm
      const ppidStr = readFileSync(`/proc/${pid}/stat`, "utf8").split(/\s+/)[3]
      const ppid = parseInt(ppidStr)
      if (!ppid || ppid === pid) break
      pid = ppid
    } catch {
      break
    }
  }
  return null
}

const detectTerminalProcessName = async (
  config: NotificationsConfig,
): Promise<string | null> => {
  if (config.terminalProcessName) return config.terminalProcessName

  const termProgram = (process.env.TERM_PROGRAM ?? "").toLowerCase()
  const nameMap = isMacOS ? MACOS_TERMINAL_PROCESS_NAMES : LINUX_TERMINAL_PROCESS_NAMES
  if (termProgram && nameMap[termProgram]) return nameMap[termProgram]

  if (isMacOS) return detectTerminalViaPsMacOS()
  if (isLinux) return detectTerminalViaProcLinux()
  return null
}

const detectDisplayServer = (): string => {
  if (process.env.XDG_SESSION_TYPE === "x11") return "x11"
  if (process.env.XDG_SESSION_TYPE === "wayland") return "wayland"
  if (process.env.DISPLAY) return "x11"
  if (process.env.WAYLAND_DISPLAY) return "wayland"
  return "unknown"
}

// Wayland compositors expose no read-only, non-interactive API that reports
// the focused window in a form comparable to a terminal process name. GNOME's
// `x11-display` metadata describes an X11 window, not a process, so comparing
// it to a process name would be guessing from unlike data. Platform focus on
// Wayland is therefore unsupported and stays unknown, leaving the renderer
// focus/blur signal authoritative and the caller's fail-open fallback intact.
const isTerminalFocusedX11 = async (terminalProcessName: string): Promise<boolean> => {
  const winId = await runCommand(["xdotool", "getactivewindow"], probeOptions)
  if (!winId) return false

  const xpropOutput = await runCommand(["xprop", "-id", winId, "_NET_WM_PID"], probeOptions)
  if (!xpropOutput) return false
  const match = xpropOutput.match(/=\s*(\d+)/)
  if (!match) return false
  const winPid = parseInt(match[1])

  try {
    const procName = readFileSync(`/proc/${winPid}/comm`, "utf8").trim()
    return procName === terminalProcessName
  } catch {
    return false
  }
}

const isTerminalFocusedLinux = async (terminalProcessName: string): Promise<boolean> => {
  const displayServer = detectDisplayServer()

  if (displayServer === "x11") return isTerminalFocusedX11(terminalProcessName)
  // Wayland platform focus is unsupported/unknown. Returning false lets the
  // caller fail open (deliver) while the renderer state remains unknown.
  return false
}

const isTerminalFocusedMacOS = async (terminalProcessName: string): Promise<boolean> => {
  const script = `tell application "System Events" to return frontmost of process "${safe(terminalProcessName)}"`
  const result = await runCommand(["osascript", "-e", script], probeOptions)
  return result === "true"
}

/**
 * How long a platform focus probe may be reused. `osascript`/`xdotool` cost
 * tens to hundreds of milliseconds per notification, and focus rarely changes
 * between two notifications, so a short cache removes that latency from the
 * delivery path. The adapters enable it; the tracker default is off so callers
 * that expect a fresh probe per call keep that behavior.
 */
export const FOCUS_PROBE_CACHE_TTL_MS = 250

export interface CreateFocusTrackerOptions {
  renderer?: FocusRenderer
  config: NotificationsConfig
  /** Reuse a platform probe result for this long. `0` (default) disables it. */
  probeCacheTtlMs?: number
}

type RendererFocus = "unknown" | "focused" | "blurred"

interface RendererFocusState {
  status: RendererFocus
}

/**
 * Create the shared focus tracker. The terminal hosting the TUI reports
 * focus/blur directly; that signal is authoritative and is the only reliable
 * signal on Wayland compositors such as KWin. Platform detection is only
 * consulted while the renderer state is still unknown.
 */
export const createFocusTracker = async (
  options: CreateFocusTrackerOptions,
): Promise<FocusTracker> => {
  const { renderer, config } = options
  const probeCacheTtlMs = options.probeCacheTtlMs ?? 0

  // Read through a mutable state object rather than a local `let`: each access
  // yields a fresh union value, so TypeScript does not narrow a post-await
  // check to `never` after the early returns below.
  const focusState: RendererFocusState = { status: "unknown" }
  const readFocus = (): RendererFocus => focusState.status

  let disposed = false
  let focusSubscribed = false
  let blurSubscribed = false
  // Last platform probe result and when it was taken. Only consulted while the
  // renderer has not reported focus, so a real focus/blur event always wins.
  let probeCache: { at: number; focused: boolean } | null = null

  const onRendererFocus = (): void => {
    focusState.status = "focused"
  }
  const onRendererBlur = (): void => {
    focusState.status = "blurred"
  }

  const subscribe = (event: "focus" | "blur", listener: () => void): boolean => {
    const target = renderer
    if (!target || typeof target.on !== "function") return false
    try {
      target.on(event, listener)
      return true
    } catch {
      // A renderer without terminal focus reporting leaves focus unknown.
      return false
    }
  }

  focusSubscribed = subscribe("focus", onRendererFocus)
  if (focusSubscribed) {
    blurSubscribed = subscribe("blur", onRendererBlur)
    if (!blurSubscribed) {
      // A half-installed pair cannot be trusted: drop the focus listener and
      // forget any state it captured so the platform fallback (fail open) is
      // used instead of a partially wired tracker.
      focusSubscribed = false
      focusState.status = "unknown"
      try {
        renderer?.off?.("focus", onRendererFocus)
      } catch {
        // Best-effort cleanup; disposal stays safe even if this throws.
      }
    }
  }

  const terminalProcessName: string | null = await detectTerminalProcessName(config)

  /**
   * Run the platform detector, reusing a recent answer when caching is on.
   * The cache only ever holds the platform verdict; the caller still re-reads
   * renderer focus after the probe so a focus/blur event that arrives meanwhile
   * remains authoritative.
   */
  const detectPlatformFocus = async (processName: string): Promise<boolean> => {
    const now = Date.now()
    if (probeCacheTtlMs > 0 && probeCache && now - probeCache.at < probeCacheTtlMs) {
      return probeCache.focused
    }

    let focused = false
    if (isMacOS) focused = await isTerminalFocusedMacOS(processName)
    else if (isLinux) focused = await isTerminalFocusedLinux(processName)
    else return false

    if (!disposed && probeCacheTtlMs > 0) {
      probeCache = { at: Date.now(), focused }
    }
    return focused
  }

  const isTerminalFocused = async (): Promise<boolean> => {
    if (disposed) return true

    // A positively focused renderer is authoritative and avoids the
    // false-positive/false-negative guessing of the platform detectors.
    const rendererFocus = readFocus()
    if (rendererFocus === "focused") return true
    // A known blur is equally authoritative; never override it with a stale
    // platform guess.
    if (rendererFocus === "blurred") return false
    if (!terminalProcessName) return false

    const platformFocused = await detectPlatformFocus(terminalProcessName)

    // Renderer focus/blur is authoritative, so a focus or blur event that
    // arrived while the platform detector was running must win over the
    // detector's older snapshot. Only fall back to the platform result when
    // renderer state is still unknown (fail open on unknown focus).
    const latestRendererFocus = readFocus()
    if (latestRendererFocus === "focused") return true
    if (latestRendererFocus === "blurred") return false
    return platformFocused
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    probeCache = null
    // Only touch listeners that were actually installed. Cleanup is
    // best-effort and each listener is independent: a throwing `off("focus")`
    // must not prevent `off("blur")` from being attempted.
    if (focusSubscribed) {
      focusSubscribed = false
      try {
        renderer?.off?.("focus", onRendererFocus)
      } catch {
        // Best-effort cleanup.
      }
    }
    if (blurSubscribed) {
      blurSubscribed = false
      try {
        renderer?.off?.("blur", onRendererBlur)
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  return { isTerminalFocused, dispose }
}
