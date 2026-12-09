import { assert, mockHost, mount, test } from 'orca/testing'
import type { MonitorSnapshot } from './protocol'
import * as panel from './panel'

function makeSnapshot(overrides: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    focusedWorkspace: { id: 'ws-1', name: 'chat', path: 'D:\\projects\\chat', branch: 'main' },
    activeSession: {
      sessionId: 'cc-1',
      agent: 'claude',
      title: 'Fix balance plugin',
      model: 'deepseek-flash',
      cwd: 'D:\\projects\\chat',
      running: false,
      updatedAt: Date.now(),
      tokens: { input: 2000, output: 600, cacheRead: 18000, cacheWrite: 400, thinking: 120, total: 21000 },
      todayTokens: { input: 2000, output: 600, cacheRead: 18000, cacheWrite: 400, thinking: 120, total: 21000 },
      contextUsed: 20400,
      contextWindow: 200000,
      lastTurnTps: 112.4,
      avgTps: 98.5,
      lastTurnDurationMs: 1850,
      lastTurnOutputTokens: 208,
      recentTurns: [
        {
          id: 't1',
          timestamp: Date.now(),
          model: 'deepseek-flash',
          outputTokens: 208,
          inputTokens: 500,
          cacheReadTokens: 18000,
          durationMs: 1850,
          tps: 112.4
        }
      ]
    },
    workspaceToday: {
      dateKey: '2026-12-09',
      sessionCount: 1,
      tokens: { input: 2000, output: 600, cacheRead: 18000, cacheWrite: 400, thinking: 120, total: 21000 }
    },
    globalToday: {
      dateKey: '2026-12-09',
      sessionCount: 2,
      tokens: { input: 3000, output: 900, cacheRead: 26000, cacheWrite: 400, thinking: 120, total: 30300 }
    },
    recentWorkspaceSessions: [],
    updatedAt: Date.now(),
    contextWarningPercent: 80,
    refreshIntervalSeconds: 5,
    scanError: null,
    ...overrides
  }
}

test('panel renders active session TPS, tokens, today summary, and live updates', async () => {
  const initial = makeSnapshot()
  const host = mockHost({
    requests: {
      'monitor.get': () => initial,
      'monitor.refresh': () =>
        makeSnapshot({
          activeSession: {
            ...initial.activeSession!,
            lastTurnTps: 140.2,
            running: true
          }
        })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /112 t\/s/ }))
  assert.ok(view.find({ text: /1 个会话/ }))
  assert.ok(view.find({ text: /2 个会话/ }))

  await view.press({ text: '刷新' })
  assert.ok(view.find({ text: /140 t\/s/ }))
  assert.ok(view.find({ text: /运行中/ }))

  await view.post('monitor.changed', makeSnapshot({ activeSession: null }))
  assert.ok(view.find({ text: /当前工作区暂无可观测 CLI 会话/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])

  await view.unmount()
})
