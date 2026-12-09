import type { OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_CLAUDE_CONTEXT_WINDOW,
  DEFAULT_CONTEXT_WARNING_PERCENT,
  DEFAULT_REFRESH_SECONDS,
  emptyTokenBreakdown,
  formatCompactTokens,
  formatSessionStatusBar,
  formatTodayStatusBar,
  formatTps,
  localDateKey,
  MAX_REFRESH_SECONDS,
  MAX_WORKSPACE_SESSIONS,
  MIN_REFRESH_SECONDS,
  normalizeFsPath,
  pathsMatch
} from './parsers'
import type { MonitorSnapshot, SessionSnapshot, TodaySummary, WorkspaceSummary } from './protocol'
import { LocalSessionScanner, sumTodayBreakdowns } from './scanner'

const DSH_BASELINES_STORAGE_KEY = 'dsh.dailyBaselines.v1'
const REFRESH_COMMAND_ID = 'session-tokens.refresh'
const IDLE_POLL_SECONDS = 30

type PluginSettingsValues = {
  refreshIntervalSeconds: number
  contextWarningPercent: number
  claudeContextWindow: number
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, Math.round(raw)))
}

function sessionMatchesWorkspace(session: SessionSnapshot, wsPath: string | null): boolean {
  if (!wsPath || !session.cwd) return false
  if (pathsMatch(session.cwd, wsPath)) return true
  const normWs = normalizeFsPath(wsPath)
  const normCwd = normalizeFsPath(session.cwd)
  if (!normWs || !normCwd) return false
  return normCwd.startsWith(`${normWs}/`)
}

function defaultSnapshot(): MonitorSnapshot {
  const today = localDateKey()
  const emptyToday: TodaySummary = { dateKey: today, sessionCount: 0, tokens: emptyTokenBreakdown() }
  return {
    focusedWorkspace: null,
    activeSession: null,
    workspaceToday: emptyToday,
    globalToday: emptyToday,
    recentWorkspaceSessions: [],
    updatedAt: Date.now(),
    contextWarningPercent: DEFAULT_CONTEXT_WARNING_PERCENT,
    refreshIntervalSeconds: DEFAULT_REFRESH_SECONDS,
    scanError: null
  }
}

let activeStop: (() => void) | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeStop?.()

  const scanner = new LocalSessionScanner()
  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let inFlightScan: Promise<MonitorSnapshot> | null = null
  let openPanelCount = 0
  let snapshot: MonitorSnapshot = defaultSnapshot()

  function clearPollTimer(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  function scheduleNextPoll(hasWorkingAgent: boolean): void {
    clearPollTimer()
    if (disposed) return
    const seconds =
      hasWorkingAgent || openPanelCount > 0
        ? snapshot.refreshIntervalSeconds
        : Math.max(snapshot.refreshIntervalSeconds, IDLE_POLL_SECONDS)
    const handle = setTimeout(() => {
      pollTimer = null
      if (!disposed) {
        void refreshSnapshot()
      }
    }, seconds * 1000)
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      ;(handle as { unref?: () => void }).unref?.()
    }
    pollTimer = handle
  }

  async function readConfig(): Promise<PluginSettingsValues> {
    try {
      const raw = await orca.settings.get()
      return {
        refreshIntervalSeconds: clampInt(
          raw.refreshIntervalSeconds,
          DEFAULT_REFRESH_SECONDS,
          MIN_REFRESH_SECONDS,
          MAX_REFRESH_SECONDS
        ),
        contextWarningPercent: clampInt(raw.contextWarningPercent, DEFAULT_CONTEXT_WARNING_PERCENT, 50, 99),
        claudeContextWindow: clampInt(raw.claudeContextWindow, DEFAULT_CLAUDE_CONTEXT_WINDOW, 32_000, 2_000_000)
      }
    } catch {
      return {
        refreshIntervalSeconds: DEFAULT_REFRESH_SECONDS,
        contextWarningPercent: DEFAULT_CONTEXT_WARNING_PERCENT,
        claudeContextWindow: DEFAULT_CLAUDE_CONTEXT_WINDOW
      }
    }
  }

  async function syncStatusBar(): Promise<void> {
    if (disposed || !orca.host.has('statusBar.update')) return
    const items = [formatSessionStatusBar(snapshot), formatTodayStatusBar(snapshot)]
    for (const item of items) {
      try {
        await orca.host.call('statusBar.update', item)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        orca.log(`statusBar.update(${item.id}) skipped: ${msg}`)
      }
    }
  }

  async function publishSnapshot(next: MonitorSnapshot, hasWorkingAgent: boolean): Promise<MonitorSnapshot> {
    snapshot = next
    if (!disposed) {
      orca.panels.post('monitor.changed', snapshot)
      await syncStatusBar()
      scheduleNextPoll(hasWorkingAgent)
    }
    return snapshot
  }

  async function readOrcaContext(): Promise<{
    focusedWorkspace: WorkspaceSummary | null
    liveAgents: Array<{
      agent: string | null
      state: string
      stateStartedAt: number
      sessionId: string | null
    }>
    historySessions: Array<{
      sessionId: string
      agent: string
      title: string
      workspaceId: string | null
      updatedAt: number
      totalTokens: number
      running: boolean
    }>
    workspacePathById: Map<string, { path: string; name: string; branch: string | null }>
  }> {
    const workspacePathById = new Map<string, { path: string; name: string; branch: string | null }>()

    const [ctxRes, wsListRes, agentsRes, histRes] = await Promise.allSettled([
      orca.host.has('workspace.readContext') ? orca.host.call('workspace.readContext') : Promise.resolve(null),
      orca.host.has('workspace.list') ? orca.host.call('workspace.list') : Promise.resolve({ workspaces: [] }),
      orca.host.has('agents.list') ? orca.host.call('agents.list') : Promise.resolve({ agents: [] }),
      orca.host.has('agent.listSessions')
        ? orca.host.call('agent.listSessions', { limit: 100 })
        : Promise.resolve({ sessions: [] })
    ])

    if (wsListRes.status === 'fulfilled' && wsListRes.value?.workspaces) {
      for (const ws of wsListRes.value.workspaces) {
        workspacePathById.set(ws.id, { path: ws.path, name: ws.name, branch: ws.branch })
      }
    }

    let focusedWorkspace: WorkspaceSummary | null = null
    if (ctxRes.status === 'fulfilled' && ctxRes.value) {
      const ctx = ctxRes.value
      const wsMeta = ctx.workspaceId ? workspacePathById.get(ctx.workspaceId) : undefined
      focusedWorkspace = {
        id: ctx.workspaceId ?? null,
        name: wsMeta?.name ?? ctx.displayName,
        path: wsMeta?.path ?? null,
        branch: ctx.branch || wsMeta?.branch || null
      }
    }

    const liveAgents =
      agentsRes.status === 'fulfilled' && agentsRes.value?.agents
        ? agentsRes.value.agents.map((a) => ({
            agent: a.agent ?? null,
            state: a.state,
            stateStartedAt: a.stateStartedAt,
            sessionId: a.sessionId ?? null
          }))
        : []

    const historySessions =
      histRes.status === 'fulfilled' && histRes.value?.sessions
        ? histRes.value.sessions.map((s) => ({
            sessionId: s.sessionId,
            agent: s.agent,
            title: s.title,
            workspaceId: s.workspaceId,
            updatedAt: s.updatedAt,
            totalTokens: s.totalTokens,
            running: s.running
          }))
        : []

    return { focusedWorkspace, liveAgents, historySessions, workspacePathById }
  }

  async function refreshSnapshot(): Promise<MonitorSnapshot> {
    if (inFlightScan) return inFlightScan

    const task = (async (): Promise<MonitorSnapshot> => {
      const todayKey = localDateKey()
      const [config, orcaContext] = await Promise.all([readConfig(), readOrcaContext()])
      if (disposed) return snapshot

      for (const live of orcaContext.liveAgents) {
        if (live.agent === 'dsh' && live.sessionId) {
          scanner.noteDshAgentActivity(live.sessionId, live.state, live.stateStartedAt)
        }
      }

      let scanError: string | null = null
      let allLocalSessions: SessionSnapshot[] = []
      try {
        const scanned = await scanner.scanAll({
          todayKey,
          claudeContextWindow: config.claudeContextWindow
        })
        allLocalSessions = [...scanned.claudeSessions, ...scanned.dshSessions]
        if (scanned.dshBaselinesChanged) {
          await orca.storage.set(DSH_BASELINES_STORAGE_KEY, scanned.dshBaselines).catch(() => void 0)
        }
      } catch (error) {
        scanError = error instanceof Error ? error.message : String(error)
      }

      if (disposed) return snapshot

      const localById = new Map<string, SessionSnapshot>()
      for (const s of allLocalSessions) {
        localById.set(s.sessionId, s)
      }

      const liveSessionIds = new Set<string>()
      const liveAgentKinds = new Set<string>()
      let hasWorkingAgent = false
      for (const live of orcaContext.liveAgents) {
        if (live.state === 'working') hasWorkingAgent = true
        if (live.sessionId) liveSessionIds.add(live.sessionId)
        if (live.agent) liveAgentKinds.add(live.agent)
      }

      // Supplement non-Claude/non-DSH Orca-tracked sessions (e.g. codex, zcode, opencode)
      // plus running status & missing titles from Orca's history index.
      for (const hist of orcaContext.historySessions) {
        const existing = localById.get(hist.sessionId)
        if (existing) {
          existing.running = existing.running || hist.running || liveSessionIds.has(hist.sessionId)
          if (!existing.title && hist.title) existing.title = hist.title
          continue
        }
        if (hist.totalTokens <= 0) continue
        const wsMeta = hist.workspaceId ? orcaContext.workspacePathById.get(hist.workspaceId) : undefined
        const isToday = localDateKey(hist.updatedAt) === todayKey
        const fallbackBreakdown = {
          input: hist.totalTokens,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          thinking: 0,
          total: hist.totalTokens
        }
        allLocalSessions.push({
          sessionId: hist.sessionId,
          agent: hist.agent,
          title: hist.title || null,
          model: null,
          cwd: wsMeta?.path ?? null,
          running: hist.running || liveSessionIds.has(hist.sessionId),
          updatedAt: hist.updatedAt,
          tokens: fallbackBreakdown,
          todayTokens: isToday ? fallbackBreakdown : emptyTokenBreakdown(),
          contextUsed: null,
          contextWindow: null,
          lastTurnTps: null,
          avgTps: null,
          lastTurnDurationMs: null,
          lastTurnOutputTokens: null,
          recentTurns: []
        })
      }

      for (const s of allLocalSessions) {
        if (liveSessionIds.has(s.sessionId)) {
          s.running = true
        }
      }

      allLocalSessions.sort((a, b) => Number(b.running) - Number(a.running) || b.updatedAt - a.updatedAt)

      const wsPath = orcaContext.focusedWorkspace?.path ?? null
      const workspaceSessions = wsPath
        ? allLocalSessions.filter((s) => sessionMatchesWorkspace(s, wsPath))
        : []

      const activeSession =
        workspaceSessions.find((s) => liveSessionIds.has(s.sessionId)) ??
        workspaceSessions.find((s) => s.running) ??
        workspaceSessions.find((s) => liveAgentKinds.has(s.agent)) ??
        workspaceSessions[0] ??
        (wsPath ? null : allLocalSessions[0] ?? null)

      const wsTodaySum = sumTodayBreakdowns(workspaceSessions)
      const globalTodaySum = sumTodayBreakdowns(allLocalSessions)

      return publishSnapshot(
        {
          focusedWorkspace: orcaContext.focusedWorkspace,
          activeSession,
          workspaceToday: {
            dateKey: todayKey,
            sessionCount: wsTodaySum.sessionCount,
            tokens: wsTodaySum.tokens
          },
          globalToday: {
            dateKey: todayKey,
            sessionCount: globalTodaySum.sessionCount,
            tokens: globalTodaySum.tokens
          },
          recentWorkspaceSessions: workspaceSessions.slice(0, MAX_WORKSPACE_SESSIONS),
          updatedAt: Date.now(),
          contextWarningPercent: config.contextWarningPercent,
          refreshIntervalSeconds: config.refreshIntervalSeconds,
          scanError
        },
        hasWorkingAgent
      )
    })()

    inFlightScan = task
    try {
      return await task
    } finally {
      if (inFlightScan === task) {
        inFlightScan = null
      }
    }
  }

  const storedBaselines = await orca.storage.get(DSH_BASELINES_STORAGE_KEY).catch(() => null)
  scanner.seedDshBaselines(storedBaselines)

  const disposables = [
    orca.panels.handle('monitor.get', async (_input, context) => {
      openPanelCount = Math.max(1, openPanelCount)
      if (!context.signal.aborted) {
        context.signal.addEventListener(
          'abort',
          () => {
            openPanelCount = Math.max(0, openPanelCount - 1)
          },
          { once: true }
        )
      }
      if (Date.now() - snapshot.updatedAt > snapshot.refreshIntervalSeconds * 1000) {
        return refreshSnapshot()
      }
      return snapshot
    }),

    orca.panels.handle('monitor.refresh', async () => refreshSnapshot()),

    orca.commands.register(REFRESH_COMMAND_ID, async () => {
      const next = await refreshSnapshot()
      const active = next.activeSession
      if (!active) {
        return `今日全机总用量: ${formatCompactTokens(next.globalToday.tokens.total)}（当前工作区暂无可观测会话）`
      }
      return `${active.agent}${active.model ? ` (${active.model})` : ''} · ${formatTps(active.lastTurnTps ?? active.avgTps)} · 会话 ${formatCompactTokens(active.tokens.total)} · 工作区今日 ${formatCompactTokens(next.workspaceToday.tokens.total)}`
    }),

    orca.events.on('workspace.changed', () => {
      if (!disposed) void refreshSnapshot()
    }),

    orca.events.on('agent.status.changed', (payload) => {
      if (disposed) return
      if (payload.sessionId && payload.mainAgent?.stateStartedAt) {
        scanner.noteDshAgentActivity(payload.sessionId, payload.state, payload.mainAgent.stateStartedAt)
      }
      void refreshSnapshot()
    }),

    orca.settings.onDidChange(() => {
      if (!disposed) void refreshSnapshot()
    })
  ]

  activeStop = () => {
    disposed = true
    clearPollTimer()
    for (const d of disposables) {
      d.dispose()
    }
  }

  await refreshSnapshot()
}

export async function deactivate(): Promise<void> {
  activeStop?.()
  activeStop = null
}
