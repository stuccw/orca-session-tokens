import type { MonitorSnapshot, SessionSnapshot, TodaySummary, TokenBreakdown, TurnMetrics } from './protocol'

export const DEFAULT_REFRESH_SECONDS = 5
export const MIN_REFRESH_SECONDS = 2
export const MAX_REFRESH_SECONDS = 300
export const DEFAULT_CONTEXT_WARNING_PERCENT = 80
export const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200_000

export const MIN_STEP_DURATION_MS = 50
export const MAX_STEP_DURATION_MS = 600_000
export const MAX_RECENT_TURNS = 8
export const MAX_WORKSPACE_SESSIONS = 12
export const MAX_STATUS_TEXT_LENGTH = 64
export const MAX_TOOLTIP_LENGTH = 256

export function emptyTokenBreakdown(): TokenBreakdown {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    thinking: 0,
    total: 0
  }
}

export function addTokenBreakdowns(a: TokenBreakdown, b: TokenBreakdown): TokenBreakdown {
  const input = a.input + b.input
  const output = a.output + b.output
  const cacheRead = a.cacheRead + b.cacheRead
  const cacheWrite = a.cacheWrite + b.cacheWrite
  const thinking = a.thinking + b.thinking
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
    total: input + output + cacheRead + cacheWrite
  }
}

export function subtractTokenBreakdowns(current: TokenBreakdown, baseline: TokenBreakdown): TokenBreakdown {
  const input = Math.max(0, current.input - baseline.input)
  const output = Math.max(0, current.output - baseline.output)
  const cacheRead = Math.max(0, current.cacheRead - baseline.cacheRead)
  const cacheWrite = Math.max(0, current.cacheWrite - baseline.cacheWrite)
  const thinking = Math.max(0, current.thinking - baseline.thinking)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
    total: input + output + cacheRead + cacheWrite
  }
}

export function localDateKey(ms: number = Date.now()): string {
  const d = new Date(ms)
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function normalizeFsPath(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const forward = trimmed.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!forward) return null
  return /^[A-Za-z]:/.test(forward) || process.platform === 'win32' ? forward.toLowerCase() : forward
}

export function pathsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeFsPath(a)
  const nb = normalizeFsPath(b)
  return na !== null && nb !== null && na === nb
}

function asNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function computeTps(outputTokens: number, durationMs: number | null): number | null {
  if (outputTokens <= 0 || durationMs === null) return null
  if (durationMs < MIN_STEP_DURATION_MS || durationMs > MAX_STEP_DURATION_MS) return null
  return Math.round((outputTokens / (durationMs / 1000)) * 10) / 10
}

function truncateSingleLine(text: string, maxLength: number): string {
  const single = text.replace(/[\r\n\t]+/g, ' ').trim()
  return single.length <= maxLength ? single : `${single.slice(0, maxLength - 1)}…`
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens < 1_000) return String(Math.round(tokens))
  if (tokens < 1_000_000) {
    const k = tokens / 1_000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
  }
  const m = tokens / 1_000_000
  return `${m >= 100 ? Math.round(m) : m.toFixed(2).replace(/\.?0+$/, '')}M`
}

export function formatTps(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return '-- t/s'
  return `${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} t/s`
}

export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '--'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  return `${(ms / 1_000).toFixed(2)}s`
}

type ClaudeTurnRecord = {
  id: string
  requestTs: number | null
  completionTs: number
  model: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  thinkingTokens: number
}

/** Parses one Claude Code JSONL transcript, deduplicating multi-block assistant records by message.id. */
export function parseClaudeJsonlContent(
  content: string,
  options: { fallbackSessionId: string; mtimeMs: number; todayKey: string; claudeContextWindow: number }
): SessionSnapshot | null {
  const lines = content.split(/\r?\n/)
  let sessionId = options.fallbackSessionId
  let cwd: string | null = null
  let title: string | null = null
  let lastRequestTs: number | null = null
  let lastTurnOrder = 0
  const turnsById = new Map<string, ClaudeTurnRecord>()
  const turnOrder: string[] = []

  for (const line of lines) {
    if (!line.trim()) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
      sessionId = obj.sessionId.trim()
    }
    if (typeof obj.cwd === 'string' && obj.cwd.trim()) {
      cwd = obj.cwd.trim()
    }
    if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) {
      title = obj.aiTitle.trim()
    } else if (obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      title = obj.customTitle.trim()
    }

    const ts = parseTimestampMs(obj.timestamp)
    if (obj.type === 'api-request' || obj.type === 'user') {
      if (ts !== null) {
        lastRequestTs = ts
      }
      continue
    }

    if (obj.type !== 'assistant') continue
    const msg = obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : null
    if (!msg) continue
    const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : null
    if (model === '<synthetic>') continue

    const usage = msg.usage && typeof msg.usage === 'object' ? (msg.usage as Record<string, unknown>) : null
    if (!usage) continue

    const inputTokens = asNonNegInt(usage.input_tokens)
    const outputTokens = asNonNegInt(usage.output_tokens)
    const cacheReadTokens = asNonNegInt(usage.cache_read_input_tokens)
    const cacheWriteTokens = asNonNegInt(usage.cache_creation_input_tokens)
    const details =
      usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
        ? (usage.output_tokens_details as Record<string, unknown>)
        : null
    const thinkingTokens = details ? asNonNegInt(details.thinking_tokens) : 0

    if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) continue

    const completionTs = ts ?? options.mtimeMs
    const msgId = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : `turn-${++lastTurnOrder}`
    const existing = turnsById.get(msgId)
    if (!existing) {
      turnOrder.push(msgId)
      turnsById.set(msgId, {
        id: msgId,
        requestTs: lastRequestTs,
        completionTs,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        thinkingTokens
      })
    } else {
      existing.completionTs = Math.max(existing.completionTs, completionTs)
      existing.model = model ?? existing.model
      existing.inputTokens = Math.max(existing.inputTokens, inputTokens)
      existing.outputTokens = Math.max(existing.outputTokens, outputTokens)
      existing.cacheReadTokens = Math.max(existing.cacheReadTokens, cacheReadTokens)
      existing.cacheWriteTokens = Math.max(existing.cacheWriteTokens, cacheWriteTokens)
      existing.thinkingTokens = Math.max(existing.thinkingTokens, thinkingTokens)
    }
  }

  if (turnOrder.length === 0) return null

  let tokens = emptyTokenBreakdown()
  let todayTokens = emptyTokenBreakdown()
  let latestModel: string | null = null
  let latestTs = 0
  let latestContextUsed: number | null = null
  let timedOutputSum = 0
  let timedDurationSum = 0
  const recentTurns: TurnMetrics[] = []

  for (let i = 0; i < turnOrder.length; i += 1) {
    const turn = turnsById.get(turnOrder[i])!
    const stepBreakdown: TokenBreakdown = {
      input: turn.inputTokens,
      output: turn.outputTokens,
      cacheRead: turn.cacheReadTokens,
      cacheWrite: turn.cacheWriteTokens,
      thinking: turn.thinkingTokens,
      total: turn.inputTokens + turn.outputTokens + turn.cacheReadTokens + turn.cacheWriteTokens
    }
    tokens = addTokenBreakdowns(tokens, stepBreakdown)
    if (localDateKey(turn.completionTs) === options.todayKey) {
      todayTokens = addTokenBreakdowns(todayTokens, stepBreakdown)
    }

    const durationMs =
      turn.requestTs !== null && turn.completionTs >= turn.requestTs ? turn.completionTs - turn.requestTs : null
    const tps = computeTps(turn.outputTokens, durationMs)
    if (tps !== null && durationMs !== null) {
      timedOutputSum += turn.outputTokens
      timedDurationSum += durationMs
    }

    if (turn.model) latestModel = turn.model
    latestTs = Math.max(latestTs, turn.completionTs)
    latestContextUsed = turn.inputTokens + turn.cacheReadTokens + turn.cacheWriteTokens

    recentTurns.push({
      id: turn.id,
      timestamp: turn.completionTs,
      model: turn.model,
      outputTokens: turn.outputTokens,
      inputTokens: turn.inputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      durationMs: tps !== null ? durationMs : null,
      tps
    })
  }

  const lastTurn = recentTurns[recentTurns.length - 1]
  const avgTps =
    timedOutputSum > 0 && timedDurationSum > 0
      ? Math.round((timedOutputSum / (timedDurationSum / 1000)) * 10) / 10
      : null

  return {
    sessionId,
    agent: 'claude',
    title,
    model: latestModel,
    cwd,
    running: false,
    updatedAt: latestTs || options.mtimeMs,
    tokens,
    todayTokens,
    contextUsed: latestContextUsed,
    contextWindow: options.claudeContextWindow,
    lastTurnTps: lastTurn?.tps ?? null,
    avgTps,
    lastTurnDurationMs: lastTurn?.durationMs ?? null,
    lastTurnOutputTokens: lastTurn?.outputTokens ?? null,
    recentTurns: recentTurns.slice(-MAX_RECENT_TURNS).reverse()
  }
}

export type DshParsedRaw = {
  sessionId: string
  title: string | null
  model: string | null
  cwd: string | null
  createdAt: number | null
  updatedAt: number
  totals: TokenBreakdown
  lastTurnKey: string | null
  lastOutputTokens: number
  lastInputTokens: number
  lastCacheReadTokens: number
  contextUsed: number | null
  contextWindow: number | null
}

/** Parses one DeepSeek Harness session_projcache JSON file. */
export function parseDshSessionJson(
  content: string,
  options: { fallbackSessionId: string; mtimeMs: number }
): DshParsedRaw | null {
  let root: Record<string, unknown>
  try {
    root = JSON.parse(content) as Record<string, unknown>
  } catch {
    return null
  }
  const record = root.record && typeof root.record === 'object' ? (root.record as Record<string, unknown>) : null
  if (!record) return null
  const rows = record.rows && typeof record.rows === 'object' ? (record.rows as Record<string, unknown>) : null
  if (!rows) return null

  const identity =
    record.identity && typeof record.identity === 'object' ? (record.identity as Record<string, unknown>) : null
  const createdAt = identity ? parseTimestampMs(identity.createdAt) : null

  const readRowVal = (key: string): Record<string, unknown> | unknown => {
    const row = rows[key]
    if (row && typeof row === 'object' && 'val' in row) {
      return (row as { val: unknown }).val
    }
    return undefined
  }

  const tokenUsageVal = readRowVal('tokenUsage')
  if (!tokenUsageVal || typeof tokenUsageVal !== 'object') return null
  const tu = tokenUsageVal as Record<string, unknown>
  const totalsObj = tu.totals && typeof tu.totals === 'object' ? (tu.totals as Record<string, unknown>) : null
  if (!totalsObj) return null

  const input = asNonNegInt(totalsObj.uncachedInputTokens)
  const output = asNonNegInt(totalsObj.outputTokens)
  const cacheRead = asNonNegInt(totalsObj.cacheReadTokens)
  const cacheWrite = asNonNegInt(totalsObj.cacheWriteTokens)
  const totals: TokenBreakdown = {
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking: 0,
    total: input + output + cacheRead + cacheWrite
  }

  const lastObj = tu.last && typeof tu.last === 'object' ? (tu.last as Record<string, unknown>) : null
  const lastBuckets =
    lastObj?.buckets && typeof lastObj.buckets === 'object' ? (lastObj.buckets as Record<string, unknown>) : null
  const lastTurnKey =
    lastObj && typeof lastObj.turn === 'number' && typeof lastObj.step === 'number'
      ? `${lastObj.turn}:${lastObj.step}`
      : null

  const cpVal = readRowVal('contextPressure')
  const cp = cpVal && typeof cpVal === 'object' ? (cpVal as Record<string, unknown>) : null
  const contextUsed = cp ? asNonNegInt(cp.pressureTokens) || asNonNegInt(cp.surfaceTokens) || null : null
  const contextWindow = cp ? asNonNegInt(cp.contextWindow) || null : null

  const modelVal = readRowVal('modelSelection')
  const ms = modelVal && typeof modelVal === 'object' ? (modelVal as Record<string, unknown>) : null
  const lastUsed = ms?.lastUsed && typeof ms.lastUsed === 'object' ? (ms.lastUsed as Record<string, unknown>) : null
  const model = typeof lastUsed?.model === 'string' && lastUsed.model.trim() ? lastUsed.model.trim() : null

  const cwdVal = readRowVal('workingDirectory')
  const identityCwd = typeof identity?.cwd === 'string' && identity.cwd.trim() ? identity.cwd.trim() : null
  const cwd = typeof cwdVal === 'string' && cwdVal.trim() ? cwdVal.trim() : identityCwd

  const titleVal = readRowVal('title')
  const title = typeof titleVal === 'string' && titleVal.trim() ? titleVal.trim() : null

  return {
    sessionId: options.fallbackSessionId,
    title,
    model,
    cwd,
    createdAt,
    updatedAt: options.mtimeMs,
    totals,
    lastTurnKey,
    lastOutputTokens: lastBuckets ? asNonNegInt(lastBuckets.outputTokens) : 0,
    lastInputTokens: lastBuckets ? asNonNegInt(lastBuckets.uncachedInputTokens) : 0,
    lastCacheReadTokens: lastBuckets ? asNonNegInt(lastBuckets.cacheReadTokens) : 0,
    contextUsed,
    contextWindow
  }
}

export function formatSessionStatusBar(snapshot: MonitorSnapshot): {
  id: 'session'
  text: string
  icon: 'zap'
  tone: 'neutral' | 'accent' | 'warning'
  tooltip: string
  visible: boolean
} {
  const s = snapshot.activeSession
  if (!s) {
    return {
      id: 'session',
      text: 'TPS --',
      icon: 'zap',
      tone: 'neutral',
      tooltip: truncateSingleLine('当前工作区暂无可观测会话（支持 Claude Code / DeepSeek Harness / Codex）· 点击刷新', MAX_TOOLTIP_LENGTH),
      visible: true
    }
  }

  const measuredTps = s.lastTurnTps ?? s.avgTps
  const tpsText = formatTps(measuredTps)
  const totalText = formatCompactTokens(s.tokens.total)
  const ctxPercent =
    s.contextUsed !== null && s.contextWindow && s.contextWindow > 0
      ? Math.min(100, Math.round((s.contextUsed / s.contextWindow) * 100))
      : null

  const textParts: string[] = []
  if (measuredTps !== null) {
    textParts.push(tpsText)
  }
  textParts.push(totalText)
  if (ctxPercent !== null) {
    textParts.push(`${ctxPercent}%`)
  } else if (measuredTps === null && s.model) {
    textParts.push(s.model)
  }

  const isHighContext = ctxPercent !== null && ctxPercent >= snapshot.contextWarningPercent
  const tone: 'neutral' | 'accent' | 'warning' = isHighContext ? 'warning' : s.running ? 'accent' : 'neutral'

  const tooltipParts = [
    `${s.agent}${s.model ? ` (${s.model})` : ''}`,
    `TPS: ${tpsText}`,
    `会话总计: ${formatCompactTokens(s.tokens.total)} (入 ${formatCompactTokens(s.tokens.input)} / 出 ${formatCompactTokens(s.tokens.output)} / 缓存 ${formatCompactTokens(s.tokens.cacheRead)})`
  ]
  if (s.contextUsed !== null && s.contextWindow) {
    tooltipParts.push(`上下文: ${formatCompactTokens(s.contextUsed)}/${formatCompactTokens(s.contextWindow)} (${ctxPercent ?? 0}%)`)
  }
  tooltipParts.push('点击刷新')

  return {
    id: 'session',
    text: truncateSingleLine(textParts.join(' · '), MAX_STATUS_TEXT_LENGTH),
    icon: 'zap',
    tone,
    tooltip: truncateSingleLine(tooltipParts.join(' | '), MAX_TOOLTIP_LENGTH),
    visible: true
  }
}

export function formatTodayStatusBar(snapshot: MonitorSnapshot): {
  id: 'today'
  text: string
  icon: 'activity'
  tone: 'neutral'
  tooltip: string
  visible: boolean
} {
  const wsToday = snapshot.workspaceToday
  const glToday = snapshot.globalToday
  const wsName = snapshot.focusedWorkspace?.name ?? '当前工作区'

  const text = snapshot.focusedWorkspace
    ? `今日 ${formatCompactTokens(wsToday.tokens.total)}`
    : `今日 ${formatCompactTokens(glToday.tokens.total)}`

  const tooltipParts = [
    `${wsName} 今日(${wsToday.dateKey}): ${formatCompactTokens(wsToday.tokens.total)} (${wsToday.sessionCount} 会话)`,
    `入 ${formatCompactTokens(wsToday.tokens.input)} / 出 ${formatCompactTokens(wsToday.tokens.output)} / 缓存 ${formatCompactTokens(wsToday.tokens.cacheRead)}`,
    `全机今日: ${formatCompactTokens(glToday.tokens.total)} (${glToday.sessionCount} 会话)`,
    '点击刷新'
  ]

  return {
    id: 'today',
    text: truncateSingleLine(text, MAX_STATUS_TEXT_LENGTH),
    icon: 'activity',
    tone: 'neutral',
    tooltip: truncateSingleLine(tooltipParts.join(' | '), MAX_TOOLTIP_LENGTH),
    visible: true
  }
}
