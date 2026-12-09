import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  formatSessionStatusBar,
  formatTodayStatusBar,
  localDateKey,
  parseClaudeJsonlContent,
  parseDshSessionJson
} from './parsers'
import type { MonitorSnapshot } from './protocol'
import * as main from './worker'

test('parseClaudeJsonlContent deduplicates message.id and computes TPS and today totals', () => {
  const today = new Date()
  const y = today.getFullYear()
  const m = String(today.getMonth() + 1).padStart(2, '0')
  const d = String(today.getDate()).padStart(2, '0')
  const todayDate = `${y}-${m}-${d}`

  const lines = [
    JSON.stringify({
      type: 'api-request',
      timestamp: `${todayDate}T08:00:00.000Z`,
      sessionId: 'sess-1',
      cwd: 'D:\\projects\\demo'
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: `${todayDate}T08:00:01.000Z`,
      sessionId: 'sess-1',
      cwd: 'D:\\projects\\demo',
      message: {
        id: 'msg-1',
        model: 'deepseek-v4-pro',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 3000,
          output_tokens: 150,
          output_tokens_details: { thinking_tokens: 50 }
        }
      }
    }),
    // Duplicate content-block line with same message.id must not double count.
    JSON.stringify({
      type: 'assistant',
      timestamp: `${todayDate}T08:00:01.200Z`,
      sessionId: 'sess-1',
      cwd: 'D:\\projects\\demo',
      message: {
        id: 'msg-1',
        model: 'deepseek-v4-pro',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 3000,
          output_tokens: 150,
          output_tokens_details: { thinking_tokens: 50 }
        }
      }
    })
  ].join('\n')

  const parsed = parseClaudeJsonlContent(lines, {
    fallbackSessionId: 'sess-1',
    mtimeMs: Date.now(),
    todayKey: localDateKey(Date.parse(`${todayDate}T08:00:01.200Z`)),
    claudeContextWindow: 200_000
  })

  assert.ok(parsed)
  assert.equal(parsed.tokens.input, 1000)
  assert.equal(parsed.tokens.output, 150)
  assert.equal(parsed.tokens.cacheRead, 3000)
  assert.equal(parsed.tokens.cacheWrite, 200)
  assert.equal(parsed.tokens.thinking, 50)
  assert.equal(parsed.tokens.total, 4350)
  assert.equal(parsed.contextUsed, 4200)
  assert.equal(parsed.lastTurnTps, 125)
  assert.equal(parsed.todayTokens.total, 4350)
})

test('parseDshSessionJson extracts DeepSeek Harness tokenUsage and contextPressure', () => {
  const sample = JSON.stringify({
    version: 7,
    record: {
      identity: { createdAt: 1796690620268, cwd: 'D:\\projects\\chat' },
      rows: {
        tokenUsage: {
          ver: 2,
          val: {
            totals: { uncachedInputTokens: 1200, outputTokens: 800, cacheReadTokens: 18000, cacheWriteTokens: 0 },
            last: {
              turn: 5,
              step: 2,
              buckets: { uncachedInputTokens: 300, outputTokens: 200, cacheReadTokens: 9000, cacheWriteTokens: 0 }
            }
          }
        },
        contextPressure: { ver: 5, val: { surfaceTokens: 9500, pressureTokens: 9800, contextWindow: 1048576 } },
        modelSelection: { ver: 3, val: { lastUsed: { model: 'deepseek-flash' } } },
        workingDirectory: { ver: 1, val: 'D:\\projects\\chat' },
        title: { ver: 1, val: '测试 DSH 会话' }
      }
    }
  })

  const parsed = parseDshSessionJson(sample, { fallbackSessionId: 'dsh-1', mtimeMs: 1796690630000 })
  assert.ok(parsed)
  assert.equal(parsed.totals.total, 20000)
  assert.equal(parsed.contextUsed, 9800)
  assert.equal(parsed.contextWindow, 1048576)
  assert.equal(parsed.model, 'deepseek-flash')
  assert.equal(parsed.title, '测试 DSH 会话')
})

test('formatSessionStatusBar and formatTodayStatusBar emit compact single-line labels', () => {
  const snap: MonitorSnapshot = {
    focusedWorkspace: { id: 'ws-1', name: 'chat', path: 'D:\\projects\\chat', branch: 'main' },
    activeSession: {
      sessionId: 's-1',
      agent: 'claude',
      title: 'demo',
      model: 'glm-5.4',
      cwd: 'D:\\projects\\chat',
      running: false,
      updatedAt: Date.now(),
      tokens: { input: 2000, output: 500, cacheRead: 160000, cacheWrite: 0, thinking: 0, total: 162500 },
      todayTokens: { input: 2000, output: 500, cacheRead: 160000, cacheWrite: 0, thinking: 0, total: 162500 },
      contextUsed: 162000,
      contextWindow: 200000,
      lastTurnTps: 88.5,
      avgTps: 80.1,
      lastTurnDurationMs: 2500,
      lastTurnOutputTokens: 221,
      recentTurns: []
    },
    workspaceToday: {
      dateKey: '2026-12-09',
      sessionCount: 1,
      tokens: { input: 2000, output: 500, cacheRead: 160000, cacheWrite: 0, thinking: 0, total: 162500 }
    },
    globalToday: {
      dateKey: '2026-12-09',
      sessionCount: 1,
      tokens: { input: 2000, output: 500, cacheRead: 160000, cacheWrite: 0, thinking: 0, total: 162500 }
    },
    recentWorkspaceSessions: [],
    updatedAt: Date.now(),
    contextWarningPercent: 80,
    refreshIntervalSeconds: 5,
    scanError: null
  }

  const sb = formatSessionStatusBar(snap)
  assert.equal(sb.text, '88.5 t/s · 163k · 81%')
  assert.equal(sb.tone, 'warning')
  const tb = formatTodayStatusBar(snap)
  assert.equal(tb.text, '今日 163k')
})

test('worker scans focused workspace sessions and updates status bar items', async () => {
  const tempHome = await mkdtemp(join(tmpdir(), 'orca-session-tokens-'))
  const prevHome = process.env.ORCA_SESSION_TOKENS_HOME
  process.env.ORCA_SESSION_TOKENS_HOME = tempHome

  try {
    const claudeProj = join(tempHome, '.claude', 'projects', 'd--projects-chat')
    await mkdir(claudeProj, { recursive: true })
    const nowIso = new Date().toISOString()
    const reqIso = new Date(Date.now() - 1500).toISOString()
    await writeFile(
      join(claudeProj, 'cc-1.jsonl'),
      [
        JSON.stringify({ type: 'api-request', timestamp: reqIso, sessionId: 'cc-1', cwd: 'D:\\projects\\chat' }),
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          sessionId: 'cc-1',
          cwd: 'D:\\projects\\chat',
          message: {
            id: 'm1',
            model: 'deepseek-flash',
            usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 4500, output_tokens: 150 }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-chat',
          branch: 'main',
          displayName: 'chat',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            { id: 'ws-chat', kind: 'folder', name: 'chat', path: 'D:\\projects\\chat', branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'agents.list': {
          agents: [{ terminalId: 't1', title: 'Claude', agent: 'claude', state: 'waiting', stateStartedAt: Date.now(), sessionId: 'cc-1' }]
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'agy-1',
              agent: 'antigravity',
              title: 'Chat',
              workspaceId: 'ws-chat',
              hostId: 'local',
              branch: null,
              createdAt: null,
              updatedAt: Date.now() + 1000,
              messageCount: 5,
              totalTokens: 0,
              running: true
            }
          ],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const snap = await worker.request('monitor.get')
    assert.equal(snap.activeSession?.sessionId, 'cc-1')
    assert.equal(snap.activeSession?.tokens.total, 5150)
    assert.equal(snap.workspaceToday.tokens.total, 5150)

    const cmdMsg = await worker.command('session-tokens.refresh')
    assert.match(String(cmdMsg), /claude \(deepseek-flash\)/)

    const updates = host.callsOf('statusBar.update') as Array<{ id: string; text?: string }>
    assert.ok(updates.some((u) => u.id === 'session' && u.text?.includes('100 t/s')))
    assert.ok(updates.some((u) => u.id === 'today' && u.text === '今日 5.2k'))
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    if (prevHome === undefined) delete process.env.ORCA_SESSION_TOKENS_HOME
    else process.env.ORCA_SESSION_TOKENS_HOME = prevHome
    await rm(tempHome, { recursive: true, force: true })
  }
})
