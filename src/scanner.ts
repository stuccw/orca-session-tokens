import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import {
  addTokenBreakdowns,
  type DshParsedRaw,
  emptyTokenBreakdown,
  localDateKey,
  MAX_RECENT_TURNS,
  MAX_STEP_DURATION_MS,
  MIN_STEP_DURATION_MS,
  parseClaudeJsonlContent,
  parseDshSessionJson,
  subtractTokenBreakdowns
} from './parsers'
import type { SessionSnapshot, TokenBreakdown, TurnMetrics } from './protocol'

type FileCacheEntry<T> = {
  mtimeMs: number
  size: number
  parsed: T | null
}

export type DshDailyBaselineMap = Record<
  string,
  {
    dateKey: string
    baseline: TokenBreakdown
  }
>

type DshLiveTracker = {
  lastTurnKey: string | null
  lastObservedAt: number
  activeTurnStartAt: number | null
  recentTurns: TurnMetrics[]
}

export type ScanLocalSessionsResult = {
  claudeSessions: SessionSnapshot[]
  dshSessions: SessionSnapshot[]
  dshBaselinesChanged: boolean
  dshBaselines: DshDailyBaselineMap
}

async function safeReaddir(dirPath: string) {
  try {
    return await readdir(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
}

export class LocalSessionScanner {
  private readonly claudeCache = new Map<string, FileCacheEntry<SessionSnapshot>>()
  private readonly dshCache = new Map<string, FileCacheEntry<DshParsedRaw>>()
  private readonly dshTrackers = new Map<string, DshLiveTracker>()
  private dshBaselines: DshDailyBaselineMap = {}
  private readonly getHomeDir: () => string

  constructor(getHomeDir: () => string = () => process.env.ORCA_SESSION_TOKENS_HOME?.trim() || homedir()) {
    this.getHomeDir = getHomeDir
  }

  seedDshBaselines(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const next: DshDailyBaselineMap = {}
    for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const rec = entry as Record<string, unknown>
      if (typeof rec.dateKey !== 'string' || !rec.baseline || typeof rec.baseline !== 'object') continue
      const b = rec.baseline as Record<string, unknown>
      next[id] = {
        dateKey: rec.dateKey,
        baseline: {
          input: typeof b.input === 'number' ? b.input : 0,
          output: typeof b.output === 'number' ? b.output : 0,
          cacheRead: typeof b.cacheRead === 'number' ? b.cacheRead : 0,
          cacheWrite: typeof b.cacheWrite === 'number' ? b.cacheWrite : 0,
          thinking: typeof b.thinking === 'number' ? b.thinking : 0,
          total: typeof b.total === 'number' ? b.total : 0
        }
      }
    }
    this.dshBaselines = next
  }

  noteDshAgentActivity(sessionId: string, state: string, stateStartedAt: number): void {
    if (!sessionId) return
    const tracker = this.dshTrackers.get(sessionId) ?? {
      lastTurnKey: null,
      lastObservedAt: 0,
      activeTurnStartAt: null,
      recentTurns: []
    }
    if (state === 'working') {
      tracker.activeTurnStartAt = stateStartedAt
    }
    this.dshTrackers.set(sessionId, tracker)
  }

  private async scanClaudeFiles(todayKey: string, claudeContextWindow: number): Promise<SessionSnapshot[]> {
    const projectsDir = join(this.getHomeDir(), '.claude', 'projects')
    const projectDirs = await safeReaddir(projectsDir)
    const results: SessionSnapshot[] = []
    const seenPaths = new Set<string>()

    for (const dirEntry of projectDirs) {
      if (!dirEntry.isDirectory()) continue
      const subDir = join(projectsDir, dirEntry.name)
      const entries = await safeReaddir(subDir)
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
        const fullPath = join(subDir, entry.name)
        seenPaths.add(fullPath)
        try {
          const st = await stat(fullPath)
          const cached = this.claudeCache.get(fullPath)
          if (
            cached &&
            cached.mtimeMs === st.mtimeMs &&
            cached.size === st.size &&
            cached.parsed?.contextWindow === claudeContextWindow
          ) {
            if (cached.parsed) results.push(cached.parsed)
            continue
          }
          const content = await readFile(fullPath, 'utf8')
          const fallbackId = basename(entry.name, '.jsonl')
          const parsed = parseClaudeJsonlContent(content, {
            fallbackSessionId: fallbackId,
            mtimeMs: st.mtimeMs,
            todayKey,
            claudeContextWindow
          })
          this.claudeCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, parsed })
          if (parsed) results.push(parsed)
        } catch {
          // Ignore transient read errors on actively rotating files.
        }
      }
    }

    for (const cachedPath of this.claudeCache.keys()) {
      if (!seenPaths.has(cachedPath)) {
        this.claudeCache.delete(cachedPath)
      }
    }
    return results
  }

  private async scanDshFiles(todayKey: string): Promise<{
    sessions: SessionSnapshot[]
    baselinesChanged: boolean
  }> {
    const sessionsDir = join(this.getHomeDir(), '.dsh', 'storages', 'session_projcache', 'sessions')
    const entries = await safeReaddir(sessionsDir)
    const sessions: SessionSnapshot[] = []
    const seenPaths = new Set<string>()
    let baselinesChanged = false

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const fullPath = join(sessionsDir, entry.name)
      seenPaths.add(fullPath)
      let raw: DshParsedRaw | null = null
      try {
        const st = await stat(fullPath)
        const cached = this.dshCache.get(fullPath)
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          raw = cached.parsed
        } else {
          const content = await readFile(fullPath, 'utf8')
          raw = parseDshSessionJson(content, {
            fallbackSessionId: basename(entry.name, '.json'),
            mtimeMs: st.mtimeMs
          })
          this.dshCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, parsed: raw })
        }
      } catch {
        continue
      }

      if (!raw || raw.totals.total === 0) continue

      const existingBaseline = this.dshBaselines[raw.sessionId]
      let todayTokens: TokenBreakdown
      if (raw.createdAt !== null && localDateKey(raw.createdAt) === todayKey) {
        todayTokens = raw.totals
      } else if (existingBaseline && existingBaseline.dateKey === todayKey) {
        todayTokens = subtractTokenBreakdowns(raw.totals, existingBaseline.baseline)
      } else {
        // First observation on todayKey for an older session: anchor baseline at current total
        // if file was modified before today, otherwise attribute incremental updates from here.
        const anchor =
          localDateKey(raw.updatedAt) === todayKey ? emptyTokenBreakdown() : raw.totals
        this.dshBaselines[raw.sessionId] = { dateKey: todayKey, baseline: anchor }
        baselinesChanged = true
        todayTokens = subtractTokenBreakdowns(raw.totals, anchor)
      }

      const tracker = this.dshTrackers.get(raw.sessionId) ?? {
        lastTurnKey: raw.lastTurnKey,
        lastObservedAt: raw.updatedAt,
        activeTurnStartAt: null,
        recentTurns: []
      }

      if (raw.lastTurnKey && raw.lastTurnKey !== tracker.lastTurnKey && raw.lastOutputTokens > 0) {
        const startAt =
          tracker.activeTurnStartAt !== null && raw.updatedAt >= tracker.activeTurnStartAt
            ? tracker.activeTurnStartAt
            : tracker.lastObservedAt > 0 && raw.updatedAt > tracker.lastObservedAt
              ? tracker.lastObservedAt
              : null
        const durationMs = startAt !== null ? raw.updatedAt - startAt : null
        const validDuration =
          durationMs !== null && durationMs >= MIN_STEP_DURATION_MS && durationMs <= MAX_STEP_DURATION_MS
            ? durationMs
            : null
        const tps =
          validDuration !== null
            ? Math.round((raw.lastOutputTokens / (validDuration / 1000)) * 10) / 10
            : null

        tracker.recentTurns = [
          {
            id: raw.lastTurnKey,
            timestamp: raw.updatedAt,
            model: raw.model,
            outputTokens: raw.lastOutputTokens,
            inputTokens: raw.lastInputTokens,
            cacheReadTokens: raw.lastCacheReadTokens,
            durationMs: validDuration,
            tps
          },
          ...tracker.recentTurns
        ].slice(0, MAX_RECENT_TURNS)
        tracker.lastTurnKey = raw.lastTurnKey
        tracker.lastObservedAt = raw.updatedAt
        tracker.activeTurnStartAt = null
      } else if (!this.dshTrackers.has(raw.sessionId)) {
        tracker.lastTurnKey = raw.lastTurnKey
        tracker.lastObservedAt = raw.updatedAt
      }
      this.dshTrackers.set(raw.sessionId, tracker)

      const timedTurns = tracker.recentTurns.filter((t) => t.durationMs !== null && t.tps !== null)
      const avgTps =
        timedTurns.length > 0
          ? (() => {
              const outSum = timedTurns.reduce((s, t) => s + t.outputTokens, 0)
              const durSum = timedTurns.reduce((s, t) => s + (t.durationMs ?? 0), 0)
              return durSum > 0 ? Math.round((outSum / (durSum / 1000)) * 10) / 10 : null
            })()
          : null
      const latestTurn = tracker.recentTurns[0] ?? null

      sessions.push({
        sessionId: raw.sessionId,
        agent: 'dsh',
        title: raw.title,
        model: raw.model,
        cwd: raw.cwd,
        running: false,
        updatedAt: raw.updatedAt,
        tokens: raw.totals,
        todayTokens,
        contextUsed: raw.contextUsed,
        contextWindow: raw.contextWindow,
        lastTurnTps: latestTurn?.tps ?? null,
        avgTps,
        lastTurnDurationMs: latestTurn?.durationMs ?? null,
        lastTurnOutputTokens: raw.lastOutputTokens > 0 ? raw.lastOutputTokens : null,
        recentTurns: tracker.recentTurns
      })
    }

    for (const cachedPath of this.dshCache.keys()) {
      if (!seenPaths.has(cachedPath)) {
        this.dshCache.delete(cachedPath)
      }
    }

    // Prune stale baselines from previous days.
    for (const [id, entry] of Object.entries(this.dshBaselines)) {
      if (entry.dateKey !== todayKey) {
        delete this.dshBaselines[id]
        baselinesChanged = true
      }
    }

    return { sessions, baselinesChanged }
  }

  async scanAll(options: { todayKey: string; claudeContextWindow: number }): Promise<ScanLocalSessionsResult> {
    const [claudeSessions, dshRes] = await Promise.all([
      this.scanClaudeFiles(options.todayKey, options.claudeContextWindow),
      this.scanDshFiles(options.todayKey)
    ])
    return {
      claudeSessions,
      dshSessions: dshRes.sessions,
      dshBaselinesChanged: dshRes.baselinesChanged,
      dshBaselines: this.dshBaselines
    }
  }
}

export function sumTodayBreakdowns(sessions: SessionSnapshot[]): {
  sessionCount: number
  tokens: TokenBreakdown
} {
  let total = emptyTokenBreakdown()
  let count = 0
  for (const s of sessions) {
    if (s.todayTokens.total > 0) {
      count += 1
      total = addTokenBreakdowns(total, s.todayTokens)
    }
  }
  return { sessionCount: count, tokens: total }
}
