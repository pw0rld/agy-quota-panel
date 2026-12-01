// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Report } from './usage.ts'

export type TransportMode = 'auto' | 'orca-terminal' | 'ssh' | 'local-command'

export interface PanelOptions {
  transport: TransportMode
  command: string
  workspaceMatch: string
  sshTarget: string
  refreshMinutes: number
  warnBelow: number
}

/** Everything the panel draws, kept by the worker in storage under STATE_KEY. */
export interface QuotaState {
  report: Report | null
  /** When the worker last finished a successful report read (ms since epoch). Preserved on error. */
  checkedAt: number | null
  /** When the latest refresh attempt failed (ms since epoch), or null when healthy. */
  errorAt?: number | null
  /** Why the last read failed; the previous report stays on screen. */
  error: string | null
  refreshing: boolean
  /** Where the read ran, such as the workspace name or SSH target, for the panel footer. */
  source: string | null
}

export const STATE_KEY = 'quota-state'

declare module 'orca' {
  interface PluginRequests {
    /** The last known state; starts a read when it is older than the refresh interval. */
    'quota.get': { output: QuotaState }
    /** Reads quota now, unless a read is already running, and answers when it ends. */
    'quota.refresh': { output: QuotaState }
  }
  interface PluginPanelEvents {
    'quota.changed': QuotaState
  }
}
