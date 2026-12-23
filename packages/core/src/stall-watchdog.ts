import type { StallInfo, StallOutcome } from './agent-runtime-types.js'
import type { StallThresholds } from './provider-stall.js'

const DEFAULT_WATCHDOG_INTERVAL_MS = 5_000

export interface StallWatchdogOptions {
  thresholds: StallThresholds
  /** Tick interval (default 5 s). */
  intervalMs?: number
  /** True once the watched attempt was aborted; the watchdog then stays quiet. */
  isAborted: () => boolean
  /** The provider has been silent for `thresholds.warnMs`. */
  onStall: (stall: StallInfo) => void
  /** Every reported stall ends exactly once, with its outcome set. */
  onStallEnd: (stall: StallInfo) => void
  /** The provider has been silent for `thresholds.abortMs`; the attempt has to be cancelled. */
  onAbort: (error: string, idleMs: number) => void
}

export interface StallWatchdog {
  recordActivity(): void
  toolCallStarted(toolCallId: string): void
  toolCallEnded(toolCallId: string): void
  /** Ends the watch. A stall still open at that point never recovered. */
  stop(): void
}

/**
 * Detects silently dead provider streams (e.g. zombie websocket-cached
 * sockets, halted SSE readers behind dropped HTTP/2 streams). pi-ai's
 * parseSSE/parseWebSocket never throw on idle, so without this a run blocks
 * forever with no error and no log line. Shared by chat turns and background
 * tasks.
 *
 * The clock is paused while tool calls execute: tools run locally between
 * provider requests and are bounded by their own timeouts. Counting them
 * would report long shell commands as provider stalls and the hard abort
 * would kill them.
 */
export function startStallWatchdog(options: StallWatchdogOptions): StallWatchdog {
  const { warnMs, abortMs } = options.thresholds
  const runningToolCalls = new Set<string>()
  let lastActivityAt = Date.now()
  let stalledSince: number | null = null

  const openStall = (now: number): void => {
    if (stalledSince !== null) return
    stalledSince = lastActivityAt
    options.onStall({ startedAt: new Date(stalledSince).toISOString(), durationMs: now - stalledSince })
  }

  const closeStall = (now: number, outcome: StallOutcome): void => {
    if (stalledSince === null) return
    const startedAt = stalledSince
    stalledSince = null
    options.onStallEnd({
      startedAt: new Date(startedAt).toISOString(),
      resolvedAt: new Date(now).toISOString(),
      durationMs: now - startedAt,
      outcome,
    })
  }

  const timer = setInterval(() => {
    if (options.isAborted() || runningToolCalls.size > 0) return
    const now = Date.now()
    const idleMs = now - lastActivityAt

    if (idleMs >= abortMs) {
      // A hard abort always reports a stall, even when the warn threshold
      // never fired (e.g. warn >= abort in a custom config).
      openStall(now)
      closeStall(now, 'aborted')
      options.onAbort(
        `Provider stopped responding after ${Math.round(idleMs / 1000)}s. `
        + `Connection aborted — please retry.`,
        idleMs,
      )
      return
    }

    if (idleMs >= warnMs) openStall(now)
    // Never tick coarser than the warn threshold, otherwise a low threshold
    // would only fire on the next (much later) tick.
  }, Math.max(1, Math.min(options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS, warnMs)))

  return {
    recordActivity: () => {
      const now = Date.now()
      closeStall(now, 'recovered')
      lastActivityAt = now
    },
    toolCallStarted: toolCallId => { runningToolCalls.add(toolCallId) },
    toolCallEnded: toolCallId => { runningToolCalls.delete(toolCallId) },
    stop: () => {
      clearInterval(timer)
      closeStall(Date.now(), 'aborted')
    },
  }
}
