// Shared panel <-> worker contract and telemetry types for Session Tokens.
export {}

export type TokenBreakdown = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  thinking: number
  total: number
}

export type TurnMetrics = {
  id: string
  timestamp: number
  model: string | null
  outputTokens: number
  inputTokens: number
  cacheReadTokens: number
  durationMs: number | null
  tps: number | null
}

export type SessionSnapshot = {
  sessionId: string
  agent: string
  title: string | null
  model: string | null
  cwd: string | null
  running: boolean
  updatedAt: number
  tokens: TokenBreakdown
  todayTokens: TokenBreakdown
  contextUsed: number | null
  contextWindow: number | null
  lastTurnTps: number | null
  avgTps: number | null
  lastTurnDurationMs: number | null
  lastTurnOutputTokens: number | null
  recentTurns: TurnMetrics[]
}

export type WorkspaceSummary = {
  id: string | null
  name: string
  path: string | null
  branch: string | null
}

export type TodaySummary = {
  dateKey: string
  sessionCount: number
  tokens: TokenBreakdown
}

export type MonitorSnapshot = {
  focusedWorkspace: WorkspaceSummary | null
  activeSession: SessionSnapshot | null
  workspaceToday: TodaySummary
  globalToday: TodaySummary
  recentWorkspaceSessions: SessionSnapshot[]
  updatedAt: number
  contextWarningPercent: number
  refreshIntervalSeconds: number
  scanError: string | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the latest telemetry snapshot without forcing a full rescan if fresh. */
    'monitor.get': { output: MonitorSnapshot }
    /** Forces an immediate rescan of active sessions and local transcripts. */
    'monitor.refresh': { output: MonitorSnapshot }
  }

  interface PluginPanelEvents {
    /** Pushed to open panels whenever session tokens or TPS update. */
    'monitor.changed': MonitorSnapshot
  }
}
