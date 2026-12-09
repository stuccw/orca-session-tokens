import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  Grid,
  Heading,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import { formatCompactTokens, formatDurationMs, formatTps } from './parsers'
import type { MonitorSnapshot, SessionSnapshot, TurnMetrics } from './protocol'

const monitorSnapshot = atom<MonitorSnapshot | null>(null)
const isRefreshing = atom(false)
const actionError = atom<string | null>(null)

function agentDisplayName(agent: string): string {
  switch (agent) {
    case 'claude':
      return 'Claude Code'
    case 'dsh':
      return 'DeepSeek Harness'
    case 'codex':
      return 'Codex'
    case 'zcode':
      return 'ZCode'
    default:
      return agent
  }
}

function cacheHitPercent(s: SessionSnapshot): string {
  const promptTotal = s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite
  if (promptTotal <= 0) return '--'
  return `${Math.round((s.tokens.cacheRead / promptTotal) * 100)}%`
}

function contextPercent(s: SessionSnapshot): number | null {
  if (s.contextUsed === null || !s.contextWindow || s.contextWindow <= 0) return null
  return Math.min(100, Math.round((s.contextUsed / s.contextWindow) * 100))
}

function formatClock(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

async function loadInitial(): Promise<void> {
  try {
    const next = await plugin.request('monitor.get')
    set(monitorSnapshot, next)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  }
}

async function refreshNow(): Promise<void> {
  if (read(isRefreshing)) return
  set(isRefreshing, true)
  set(actionError, null)
  try {
    const next = await plugin.request('monitor.refresh')
    set(monitorSnapshot, next)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(isRefreshing, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('monitor.changed', (next) => {
      set(monitorSnapshot, next)
    })
  )
  void loadInitial()
}

function MetricCell(props: { label: string; value: string; sub?: string; tone?: Tone }) {
  return (
    <Box padding="xs" radius="sm" background="muted">
      <Stack gap="none">
        <Text muted size="xs" truncate>
          {props.label}
        </Text>
        <Text size="sm" weight="semibold" tone={props.tone} truncate>
          {props.value}
        </Text>
        {props.sub ? (
          <Text muted size="xs" truncate>
            {props.sub}
          </Text>
        ) : null}
      </Stack>
    </Box>
  )
}

function TurnItemRow(props: { turn: TurnMetrics }) {
  const { turn } = props
  return (
    <Box padding="xs" radius="sm" border>
      <Stack gap="none">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            {formatClock(turn.timestamp)}
          </Text>
          <Text size="xs" weight="semibold" tone={turn.tps !== null ? 'accent' : 'neutral'}>
            {formatTps(turn.tps)}
          </Text>
        </Row>
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted truncate>
            输出 {formatCompactTokens(turn.outputTokens)} · {formatDurationMs(turn.durationMs)}
          </Text>
          {turn.model ? (
            <Text size="xs" muted truncate>
              {turn.model}
            </Text>
          ) : null}
        </Row>
      </Stack>
    </Box>
  )
}

function SessionItemRow(props: { session: SessionSnapshot; isActive: boolean }) {
  const { session, isActive } = props
  const tpsText = formatTps(session.lastTurnTps ?? session.avgTps)
  const ctxPct = contextPercent(session)
  return (
    <Box padding="xs" radius="sm" border={isActive ? 'accent' : true}>
      <Stack gap="none">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" weight="semibold" truncate>
            {agentDisplayName(session.agent)}
            {session.model ? ` · ${session.model}` : ''}
          </Text>
          <Text size="xs" weight="semibold" tone={isActive ? 'accent' : 'neutral'}>
            {formatCompactTokens(session.tokens.total)}
          </Text>
        </Row>
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted truncate>
            {session.title ?? session.sessionId}
          </Text>
          <Text size="xs" muted>
            {tpsText}
            {ctxPct !== null ? ` · ${ctxPct}%` : ''}
          </Text>
        </Row>
      </Stack>
    </Box>
  )
}

export default function Panel() {
  const snap = read(monitorSnapshot)
  const refreshing = read(isRefreshing)
  const err = read(actionError)

  const active = snap?.activeSession ?? null
  const ws = snap?.focusedWorkspace ?? null
  const ctxPct = active ? contextPercent(active) : null
  const highContext = snap !== null && ctxPct !== null && ctxPct >= snap.contextWarningPercent

  const statusBadge = !active
    ? { label: '无会话', tone: 'neutral' as const }
    : active.running
      ? { label: '运行中', tone: 'accent' as const }
      : highContext
        ? { label: '上下文偏高', tone: 'warning' as const }
        : { label: '已就绪', tone: 'success' as const }

  const recentTurns = active?.recentTurns ?? []
  const workspaceSessions = snap?.recentWorkspaceSessions ?? []

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Heading>Session Tokens</Heading>
          <Button size="xs" variant="outline" icon="refresh" disabled={refreshing} onPress={refreshNow}>
            {refreshing ? '刷新中...' : '刷新'}
          </Button>
        </Row>
        <Row gap="xs" align="center" wrap>
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
          {ws ? (
            <Text muted size="xs" truncate>
              工作区：{ws.name}
            </Text>
          ) : null}
        </Row>
      </Stack>

      {err ? (
        <Callout tone="danger" title="读取失败" icon="error">
          {err}
        </Callout>
      ) : null}

      {snap?.scanError ? (
        <Callout tone="warning" title="本地日志扫描提示" icon="warning">
          {snap.scanError}
        </Callout>
      ) : null}

      {snap === null ? (
        <Row gap="xs" align="center">
          <Spinner label="正在扫描会话 Token" />
          <Text muted size="sm">
            正在扫描本地会话日志...
          </Text>
        </Row>
      ) : (
        <>
          {active ? (
            <Card title={agentDisplayName(active.agent)}>
              <Stack gap="sm">
                <Stack gap="none">
                  {active.model ? (
                    <Text size="xs" weight="medium" tone="accent" truncate>
                      模型：{active.model}
                    </Text>
                  ) : null}
                  {active.title ? (
                    <Text muted size="xs" truncate>
                      {active.title}
                    </Text>
                  ) : null}
                  <Row gap="xs" align="center" wrap>
                    <Text muted size="xs">
                      更新于 <RelativeTime at={active.updatedAt} format="short" muted />
                    </Text>
                    {active.running ? <Badge tone="accent">活跃</Badge> : null}
                  </Row>
                </Stack>

                <Grid columns={2} gap="xs">
                  <MetricCell
                    label="最近轮速度"
                    value={formatTps(active.lastTurnTps ?? active.avgTps)}
                    sub={
                      active.lastTurnOutputTokens !== null
                        ? `${formatCompactTokens(active.lastTurnOutputTokens)} tok · ${formatDurationMs(active.lastTurnDurationMs)}`
                        : undefined
                    }
                    tone="accent"
                  />
                  <MetricCell
                    label="会话总 Token"
                    value={formatCompactTokens(active.tokens.total)}
                    sub={`今日 +${formatCompactTokens(active.todayTokens.total)}`}
                  />
                </Grid>

                {ctxPct !== null && active.contextUsed !== null && active.contextWindow ? (
                  <Stack gap="xs">
                    <Row justify="between" align="center" gap="xs">
                      <Text muted size="xs">
                        当前上下文
                      </Text>
                      <Text size="xs" tone={highContext ? 'warning' : 'neutral'} weight="semibold">
                        {ctxPct}%
                      </Text>
                    </Row>
                    <Progress label="上下文占用" labelHidden value={ctxPct} />
                    <Text muted size="xs">
                      {formatCompactTokens(active.contextUsed)} / {formatCompactTokens(active.contextWindow)}
                    </Text>
                  </Stack>
                ) : null}

                <Separator />

                <Grid columns={2} gap="xs">
                  <MetricCell label="平均 TPS" value={formatTps(active.avgTps)} />
                  <MetricCell
                    label="缓存读取"
                    value={formatCompactTokens(active.tokens.cacheRead)}
                    sub={`命中率 ${cacheHitPercent(active)}`}
                  />
                  <MetricCell label="输入 (未命中)" value={formatCompactTokens(active.tokens.input)} />
                  <MetricCell
                    label="输出"
                    value={formatCompactTokens(active.tokens.output)}
                    sub={
                      active.tokens.thinking > 0
                        ? `含思考 ${formatCompactTokens(active.tokens.thinking)}`
                        : undefined
                    }
                  />
                  <MetricCell label="缓存写入" value={formatCompactTokens(active.tokens.cacheWrite)} />
                  <MetricCell label="今日会话增量" value={formatCompactTokens(active.todayTokens.total)} />
                </Grid>

                {recentTurns.length > 0 ? (
                  <>
                    <Separator />
                    <Text size="xs" weight="medium">
                      最近步骤速率
                    </Text>
                    <Stack gap="xs">
                      {recentTurns.map((t) => (
                        <TurnItemRow key={t.id} turn={t} />
                      ))}
                    </Stack>
                  </>
                ) : null}
              </Stack>
            </Card>
          ) : (
            <EmptyState
              icon="activity"
              title="当前工作区暂无可观测 CLI 会话"
              description={
                ws
                  ? `工作区「${ws.name}」尚未检测到 Claude Code / DeepSeek Harness / Codex 会话记录。`
                  : '打开一个工作区并运行 Claude Code 或 DeepSeek Harness 后将自动显示。'
              }
            />
          )}

          <Card
            title={`今日总体用量`}
            description={ws ? `${snap.workspaceToday.dateKey} · 工作区 ${ws.name}` : `${snap.workspaceToday.dateKey} · 全机`}
          >
            <Grid columns={2} gap="xs">
              <MetricCell
                label="工作区今日"
                value={formatCompactTokens(snap.workspaceToday.tokens.total)}
                sub={`${snap.workspaceToday.sessionCount} 个会话`}
                tone="accent"
              />
              <MetricCell
                label="全机今日"
                value={formatCompactTokens(snap.globalToday.tokens.total)}
                sub={`${snap.globalToday.sessionCount} 个会话`}
              />
              <MetricCell label="工作区输入" value={formatCompactTokens(snap.workspaceToday.tokens.input)} />
              <MetricCell label="工作区输出" value={formatCompactTokens(snap.workspaceToday.tokens.output)} />
              <MetricCell label="工作区缓存读" value={formatCompactTokens(snap.workspaceToday.tokens.cacheRead)} />
              <MetricCell label="工作区缓存写" value={formatCompactTokens(snap.workspaceToday.tokens.cacheWrite)} />
            </Grid>
          </Card>

          {workspaceSessions.length > 0 ? (
            <Card title="当前工作区近期会话" description={`共 ${workspaceSessions.length} 个会话`}>
              <Stack gap="xs">
                {workspaceSessions.map((s) => (
                  <SessionItemRow
                    key={`${s.agent}:${s.sessionId}`}
                    session={s}
                    isActive={active?.sessionId === s.sessionId && active?.agent === s.agent}
                  />
                ))}
              </Stack>
            </Card>
          ) : null}
        </>
      )}

      <Text muted size="xs">
        数据纯本地读取自 Claude Code、DeepSeek Harness 与 Orca 会话索引。可在「Settings → Plugins → Session Tokens」调整刷新周期与告警阈值。
      </Text>
    </Stack>
  )
}
