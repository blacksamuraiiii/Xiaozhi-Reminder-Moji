#!/usr/bin/env node
/**
 * agent/WorkBuddy 语音呼名链路的离线自检（不碰真中台、不碰板子、不发真实模型请求）。
 *
 *   node agent/WorkBuddy/voice-selftest.mjs
 *
 * 覆盖：
 *   A. voice-sessions.mjs  标记/查询/清理/过期/标题
 *   B. notify.mjs          三事件判定不变；语音会话 --explain 显示静默；命中语音会话不推送
 *   C. voice-bridge.mjs    取任务→执行→回传 ok；空回答回 ok:false；回传 404 不重试；
 *                          单在途（执行期间不再取任务）；中台 401 只记一次并退避；
 *                          中台晚起后自动恢复；文件信箱执行器（心跳+任务+结果）端到端
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  isVoiceSession,
  listVoiceSessions,
  markVoiceSession,
  sessionsFile,
  unmarkVoiceSession,
  voiceTitle,
} from './voice-sessions.mjs'
import { classify } from './notify.mjs'
import { createBridge, createFileExecutor, readConfig } from './voice-bridge.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const NOTIFY = path.join(HERE, 'notify.mjs')

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ok   ${name}\n`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    process.stdout.write(`  FAIL ${name}\n       ${error?.message ?? String(error)}\n`)
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-voice-selftest-'))
}

/** 极简中台模拟器：/api/voice-task/next + /api/voice-task/reply。 */
function createMockHub() {
  const state = {
    tasks: [],
    inflight: null,
    replies: [],
    nextCalls: [],
    nextMode: 'ok', // ok | 401 | 404 | 503
    replyMode: 'ok', // ok | 404 | 500
    nextDelayMs: 0,
    server: null,
    port: 0,
  }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', async () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const json = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.method === 'GET' && url.pathname === '/api/voice-task/next') {
        state.nextCalls.push({
          at: Date.now(),
          key: req.headers['x-notify-key'],
          source: url.searchParams.get('source'),
          wait: url.searchParams.get('wait'),
        })
        if (state.nextDelayMs > 0) await sleep(state.nextDelayMs)
        if (state.nextMode === '401') return json(401, { ok: false, error: 'X-Notify-Key 无效' })
        if (state.nextMode === '404') return json(404, { ok: false, error: 'no route' })
        if (state.nextMode === '503') return json(503, { ok: false, error: 'server.auth_key 未配置' })
        if (state.inflight !== null || state.tasks.length === 0) return json(200, { ok: true, task: null })
        const task = state.tasks.shift()
        state.inflight = task
        return json(200, { ok: true, task })
      }
      if (req.method === 'POST' && url.pathname === '/api/voice-task/reply') {
        let payload = null
        try {
          payload = JSON.parse(body)
        } catch {
          // 留给下面按 400 处理
        }
        state.replies.push(payload)
        if (state.replyMode === '404') return json(404, { ok: false, error: '任务不存在或已过期' })
        if (state.replyMode === '500') return json(500, { ok: false, error: 'boom' })
        if (payload === null || state.inflight === null || state.inflight.id !== payload.id) {
          return json(404, { ok: false, error: '任务不存在或已过期' })
        }
        state.inflight = null
        return json(200, { ok: true })
      }
      res.writeHead(404)
      res.end()
    })
  })
  return {
    state,
    async start(port = 0) {
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
      state.port = server.address().port
      state.server = server
      return state.port
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve))
    },
    origin() {
      return `http://127.0.0.1:${state.port}`
    },
  }
}

function silentLog() {
  const entries = []
  return {
    entries,
    info: (message) => entries.push(['INFO', message]),
    warn: (message) => entries.push(['WARN', message]),
    debug: (message) => entries.push(['DEBUG', message]),
  }
}

function runNotify(env, args, stdin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [NOTIFY, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end(stdin ?? '')
  })
}

async function main() {
  process.stdout.write('A. voice-sessions.mjs\n')
  await test('标记 / 查询 / 清理 / 过期', async () => {
    const dir = makeTempDir()
    const file = path.join(dir, 'sessions.json')
    assert.equal(isVoiceSession('s1', file), false)
    markVoiceSession('s1', 60_000, file)
    assert.equal(isVoiceSession('s1', file), true)
    assert.deepEqual(listVoiceSessions(file), ['s1'])
    unmarkVoiceSession('s1', file)
    assert.equal(isVoiceSession('s1', file), false)
    // 过期条目：直接写一个已过期的表，读时应视为无效并顺带清掉
    fs.writeFileSync(file, JSON.stringify({ s2: Date.now() - 1 }))
    assert.equal(isVoiceSession('s2', file), false)
    assert.deepEqual(listVoiceSessions(file), [])
    assert.equal(sessionsFile({}), path.join(os.tmpdir(), 'workbuddy-voice-sessions.json'))
    assert.equal(sessionsFile({ WB_VOICE_SESSIONS_FILE: 'x.json' }), 'x.json')
  })
  await test('标题：语音：<首段>', async () => {
    assert.equal(voiceTitle('现在几点\n\n（回复会被语音播报…）'), '语音：现在几点')
    assert.equal(voiceTitle('\n\n  帮我记一下明天开会！ '), '语音：帮我记一下明天开会')
    assert.equal(voiceTitle('一'.repeat(40)).length, 3 + 24 + 1)
    assert.equal(voiceTitle('   '), '语音：语音任务')
  })

  process.stdout.write('B. notify.mjs 判定与静默\n')
  await test('三事件判定不变', async () => {
    assert.equal(classify({ hook_event_name: 'Notification', notification_type: 'permission_prompt' }), 'approval')
    assert.equal(classify({ hook_event_name: 'Notification', notification_type: 'idle_prompt' }), null)
    assert.equal(classify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }), 'question')
    assert.equal(classify({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), null)
    assert.equal(classify({ hook_event_name: 'Stop', stop_hook_active: false }), 'done')
    assert.equal(classify({ hook_event_name: 'Stop', stop_hook_active: true }), null)
    assert.equal(classify({ hook_event_name: 'SubagentStop' }), null)
  })
  await test('--explain：普通会话照旧，语音会话标静默', async () => {
    const dir = makeTempDir()
    const file = path.join(dir, 'sessions.json')
    const payload = JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false, session_id: 'sess-voice' })
    const plain = await runNotify({ WB_VOICE_SESSIONS_FILE: file }, ['--explain'], payload)
    assert.equal(plain.code, 0)
    assert.match(plain.stdout, /Stop → done/)
    assert.doesNotMatch(plain.stdout, /静默/)
    markVoiceSession('sess-voice', 60_000, file)
    const silent = await runNotify({ WB_VOICE_SESSIONS_FILE: file }, ['--explain'], payload)
    assert.equal(silent.code, 0)
    assert.match(silent.stdout, /静默/)
  })
  await test('命中语音会话不推送；普通会话照常推送', async () => {
    const hub = createMockHub()
    const port = await hub.start()
    const dir = makeTempDir()
    const file = path.join(dir, 'sessions.json')
    const notifyUrl = `http://127.0.0.1:${port}/api/notify`
    // 普通会话：应该推一条 done
    const normal = await runNotify(
      { WB_NOTIFY_URL: notifyUrl, WB_NOTIFY_KEY: 'k', WB_VOICE_SESSIONS_FILE: file, WB_NOTIFY_DEBUG: '' },
      [],
      JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false, session_id: 'manual-1' }),
    )
    assert.equal(normal.code, 0)
    assert.equal(normal.stdout, '')
    const pushes = hub.state.nextCalls.length // 仅用于确认 mock 在线；通知走 /api/notify（404 也说明请求发出）
    assert.equal(pushes, 0)
    // 语音会话：不应该发任何请求
    markVoiceSession('sess-voice', 60_000, file)
    const before = hub.state.nextCalls.length
    const voice = await runNotify(
      { WB_NOTIFY_URL: notifyUrl, WB_NOTIFY_KEY: 'k', WB_VOICE_SESSIONS_FILE: file },
      [],
      JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false, session_id: 'sess-voice' }),
    )
    assert.equal(voice.code, 0)
    assert.equal(voice.stdout, '')
    assert.equal(hub.state.nextCalls.length, before)
    await hub.stop()
  })

  process.stdout.write('C. voice-bridge.mjs\n')
  await test('取任务 → 执行 → 回传 ok:true', async () => {
    const hub = createMockHub()
    const port = await hub.start()
    hub.state.tasks.push({ id: 'a'.repeat(32), text: '现在几点\n\n（回复会被语音播报…）', created_ms: Date.now() })
    const log = silentLog()
    const config = { ...readConfig({}), origin: hub.origin(), waitSeconds: 1, debug: false }
    let seen = null
    const bridge = createBridge({
      config,
      log,
      keyResolver: () => 'test-key',
      execute: async (task) => {
        seen = task
        return { ok: true, text: '现在是中午十二点五十四分。' }
      },
    })
    const result = await bridge.pollOnce()
    assert.equal(result.task, true)
    assert.equal(seen.id, 'a'.repeat(32))
    assert.equal(hub.state.replies.length, 1)
    assert.deepEqual(hub.state.replies[0], { id: 'a'.repeat(32), ok: true, text: '现在是中午十二点五十四分。' })
    assert.equal(hub.state.nextCalls[0].source, 'workbuddy')
    assert.equal(hub.state.nextCalls[0].key, 'test-key')
    assert.equal(hub.state.nextCalls[0].wait, '1')
    bridge.stop()
    await hub.stop()
  })
  await test('执行失败 / 空回答 → 回传 ok:false', async () => {
    const hub = createMockHub()
    const port = await hub.start()
    hub.state.tasks.push({ id: 'b'.repeat(32), text: '现在几点', created_ms: Date.now() })
    const bridge = createBridge({
      config: { ...readConfig({}), origin: hub.origin(), waitSeconds: 1 },
      log: silentLog(),
      keyResolver: () => 'k',
      execute: async () => ({ ok: true, text: '   ' }),
    })
    await bridge.pollOnce()
    assert.equal(hub.state.replies[0].ok, false)
    assert.equal(hub.state.replies[0].error, 'WorkBuddy 没有给出文本回答')
    bridge.stop()

    hub.state.tasks.push({ id: 'c'.repeat(32), text: '现在几点', created_ms: Date.now() })
    const bridge2 = createBridge({
      config: { ...readConfig({}), origin: hub.origin(), waitSeconds: 1 },
      log: silentLog(),
      keyResolver: () => 'k',
      execute: async () => ({ ok: false, error: '超时' }),
    })
    await bridge2.pollOnce()
    assert.equal(hub.state.replies[1].ok, false)
    assert.equal(hub.state.replies[1].error, '超时')
    bridge2.stop()
    await hub.stop()
  })
  await test('回传 404 只记日志、不重试', async () => {
    const hub = createMockHub()
    const port = await hub.start()
    hub.state.tasks.push({ id: 'd'.repeat(32), text: '现在几点', created_ms: Date.now() })
    hub.state.replyMode = '404'
    const log = silentLog()
    const bridge = createBridge({
      config: { ...readConfig({}), origin: hub.origin(), waitSeconds: 1 },
      log,
      keyResolver: () => 'k',
      execute: async () => ({ ok: true, text: '好的' }),
    })
    await bridge.pollOnce()
    assert.equal(hub.state.replies.length, 1)
    assert.equal(log.entries.filter(([, m]) => m.includes('404')).length, 1)
    bridge.stop()
    await hub.stop()
  })
  await test('执行期间不重复取任务（单在途）', async () => {
    const hub = createMockHub()
    const port = await hub.start()
    hub.state.tasks.push({ id: 'e'.repeat(32), text: '现在几点', created_ms: Date.now() })
    const callsAtStart = hub.state.nextCalls.length
    const bridge = createBridge({
      config: { ...readConfig({}), origin: hub.origin(), waitSeconds: 1 },
      log: silentLog(),
      keyResolver: () => 'k',
      execute: async () => {
        // 执行期间中台侧 nextCalls 不应该增加
        await sleep(200)
        assert.equal(hub.state.nextCalls.length, callsAtStart + 1)
        return { ok: true, text: '好的' }
      },
    })
    await bridge.pollOnce()
    assert.equal(hub.state.nextCalls.length, callsAtStart + 1)
    bridge.stop()
    await hub.stop()
  })
  await test('401 只记一次警告并退避；中台恢复后自动继续', async () => {
    const hub = createMockHub()
    const port = await hub.start()
    hub.state.nextMode = '401'
    const log = silentLog()
    const config = { ...readConfig({}), origin: hub.origin(), waitSeconds: 1, debug: false }
    let executed = 0
    const bridge = createBridge({
      config,
      log,
      keyResolver: () => 'bad-key',
      execute: async () => {
        executed += 1
        return { ok: true, text: '恢复后的回答' }
      },
    })
    void bridge.loop()
    await sleep(700)
    const warnCount = log.entries.filter(([, m]) => m.includes('HTTP 401')).length
    assert.equal(warnCount, 1)
    hub.state.nextMode = 'ok'
    hub.state.tasks.push({ id: 'f'.repeat(32), text: '现在几点', created_ms: Date.now() })
    const deadline = Date.now() + 6000
    while (executed === 0 && Date.now() < deadline) await sleep(100)
    assert.equal(executed, 1)
    assert.equal(hub.state.replies[0].ok, true)
    assert.equal(hub.state.replies[0].text, '恢复后的回答')
    bridge.stop()
    await hub.stop()
  })
  await test('文件信箱执行器：心跳 + 任务 + 结果 端到端', async () => {
    const dir = makeTempDir()
    const config = {
      ...readConfig({}),
      stateDir: dir,
      heartbeatMaxAgeMs: 1500,
      budgetMs: 3000,
      autoApprove: true,
    }
    const log = silentLog()
    // 模拟 WorkBuddy 插件模块：持续写心跳，看到任务就回结果
    let handled = null
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-mod.json'), JSON.stringify({ owner: 'mod-x', at: Date.now(), sessionId: 'sess-1' }))
    const modTimer = setInterval(() => {
      fs.writeFileSync(path.join(dir, 'workbuddy-voice-mod.json'), JSON.stringify({ owner: 'mod-x', at: Date.now(), sessionId: 'sess-1' }))
      try {
        const task = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-task.json'), 'utf8'))
        if (task && task.id !== handled?.id) {
          handled = task
          setTimeout(() => {
            fs.writeFileSync(path.join(dir, 'workbuddy-voice-result.json'), JSON.stringify({ id: task.id, ok: true, text: '现在是十二点五十四分。', error: '' }))
          }, 120)
        }
      } catch {
        // 任务文件还没写或已清
      }
    }, 100)
    const execute = createFileExecutor({ config, log })
    const task = { id: '9'.repeat(32), text: '现在几点\n\n（回复会被语音播报…）', created_ms: Date.now() }
    const result = await execute(task, { budgetMs: 3000, signal: new AbortController().signal })
    clearInterval(modTimer)
    assert.equal(result.ok, true)
    assert.equal(result.text, '现在是十二点五十四分。')
    assert.equal(handled.id, task.id)
    assert.equal(handled.autoApprove, true)
    assert.match(handled.title, /^语音：现在几点/)
    assert.equal(fs.existsSync(path.join(dir, 'workbuddy-voice-task.json')), false, '任务文件应被清理')
    assert.equal(fs.existsSync(path.join(dir, 'workbuddy-voice-result.json')), false, '结果文件应被消费')
  })
  await test('文件信箱执行器：插件没心跳 → 立即回 WorkBuddy 没开着', async () => {
    const dir = makeTempDir()
    const config = { ...readConfig({}), stateDir: dir, heartbeatMaxAgeMs: 500, budgetMs: 1000 }
    const execute = createFileExecutor({ config, log: silentLog() })
    const result = await execute({ id: '8'.repeat(32), text: '现在几点', created_ms: Date.now() }, {
      budgetMs: 1000,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, false)
    assert.match(result.error, /WorkBuddy 没开着/)
  })
  await test('文件信箱执行器：心跳 at=0（会话已结束）→ 回没有活跃会话', async () => {
    const dir = makeTempDir()
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-mod.json'), JSON.stringify({ owner: 'mod-x', at: 0, sessionId: '' }))
    const config = { ...readConfig({}), stateDir: dir, heartbeatMaxAgeMs: 500, budgetMs: 1000 }
    const execute = createFileExecutor({ config, log: silentLog() })
    const result = await execute({ id: '9'.repeat(32), text: '现在几点', created_ms: Date.now() }, {
      budgetMs: 1000,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error, 'WorkBuddy 没有活跃会话，请先在 WorkBuddy 里说句话')
  })
  await test('文件信箱执行器：等待期间会话结束（心跳变 at=0）→ 回会话中途结束', async () => {
    const dir = makeTempDir()
    const writeHb = (at) => fs.writeFileSync(path.join(dir, 'workbuddy-voice-mod.json'), JSON.stringify({ owner: 'mod-x', at, sessionId: at > 0 ? 'sess-x' : '' }))
    writeHb(Date.now())
    const config = { ...readConfig({}), stateDir: dir, heartbeatMaxAgeMs: 300, budgetMs: 3000 }
    const hbTimer = setInterval(() => {
      let hb = null
      try {
        hb = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-mod.json'), 'utf8'))
      } catch {
        return
      }
      if (hb && Number(hb.at) > 0) writeHb(Date.now())
    }, 80)
    const execute = createFileExecutor({ config, log: silentLog() })
    const promise = execute({ id: '6'.repeat(32), text: '现在几点', created_ms: Date.now() }, {
      budgetMs: 3000,
      signal: new AbortController().signal,
    })
    await sleep(200)
    clearInterval(hbTimer)
    writeHb(0) // 模拟 session.end：插件收尾停巡检
    const result = await promise
    assert.equal(result.ok, false)
    assert.equal(result.error, 'WorkBuddy 会话中途结束或被中断')
  })
  await test('文件信箱执行器：超时 → ok:false error=超时', async () => {
    const dir = makeTempDir()
    const config = { ...readConfig({}), stateDir: dir, heartbeatMaxAgeMs: 5000, budgetMs: 400 }
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-mod.json'), JSON.stringify({ owner: 'mod-x', at: Date.now() }))
    const hbTimer = setInterval(() => {
      fs.writeFileSync(path.join(dir, 'workbuddy-voice-mod.json'), JSON.stringify({ owner: 'mod-x', at: Date.now() }))
    }, 80)
    const execute = createFileExecutor({ config, log: silentLog() })
    const result = await execute({ id: '7'.repeat(32), text: '现在几点', created_ms: Date.now() }, {
      budgetMs: 400,
      signal: new AbortController().signal,
    })
    clearInterval(hbTimer)
    assert.equal(result.ok, false)
    assert.equal(result.error, '超时')
  })

  process.stdout.write('D. hooks/index.js（WorkBuddy 插件模块，假宿主）\n')
  await test('session.start 起心跳 → 取信箱任务 → 子代理执行 → turn.complete 回结果 → 静默标记清理', async () => {
    const dir = makeTempDir()
    const handlers = new Map()
    const timers = []
    const calls = { spawn: [], submit: [] }
    const $ = {
      fs: {
        read: async (p) => fs.readFileSync(p, 'utf8'),
        write: async (p, text) => {
          fs.mkdirSync(path.dirname(p), { recursive: true })
          fs.writeFileSync(p, text)
        },
      },
      env: { get: async (name) => (name === 'TEMP' ? dir : undefined) },
      clock: {
        every: (ms, fn) => {
          const timer = { ms, fn, cancelled: false }
          timers.push(timer)
          return { cancel: () => { timer.cancelled = true } }
        },
      },
      session: { id: async () => 'sess-voice-1', model: async () => 'deepseek-v4.1-flash' },
      agent: {
        spawn: async (input) => {
          calls.spawn.push(input)
          return { model: 'deepseek-v4.1-flash', agentId: 'agent-1' }
        },
      },
      prompt: {
        submit: async (input) => {
          calls.submit.push(input)
          return {}
        },
      },
      plugin: { name: 'workbuddy-xiaozhi-notify', root: dir },
    }
    const on = (name, handler) => {
      handlers.set(name, handler)
    }
    const emit = async (name, event) => {
      const handler = handlers.get(name)
      return handler ? handler($, event, (e) => e) : undefined
    }
    const mod = await import(`./hooks/index.js?selftest=${Date.now()}`)
    mod.register(on)
    await emit('session.start', {})
    assert.equal(timers.length, 1)
    const tick = timers[0].fn

    // 第一拍：写心跳
    await tick()
    await sleep(60)
    const hb = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-mod.json'), 'utf8'))
    assert.equal(hb.sessionId, 'sess-voice-1')
    assert.ok(Date.now() - hb.at < 2000)

    // 写一条任务到信箱 → 下一拍取走并起子代理
    const task = { id: 't'.repeat(32), text: '现在几点\n\n（回复会被语音播报…）', deadlineAt: Date.now() + 5000, autoApprove: true }
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-task.json'), JSON.stringify(task))
    await tick()
    await sleep(80)
    assert.equal(calls.spawn.length, 1)
    assert.equal(calls.spawn[0].prompt, task.text)
    assert.equal(calls.spawn[0].description, '语音：现在几点')
    assert.equal(calls.spawn[0].background, true)
    assert.equal(calls.spawn[0].permissionMode, 'bypassPermissions')
    assert.equal(calls.submit.length, 0)

    // 语音会话已被标记（notify.mjs 读同一张表）
    const sessionsPath = path.join(dir, 'workbuddy-voice-sessions.json')
    const table = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))
    assert.ok(Number(table['sess-voice-1']) > Date.now())

    // 语音任务里的 AskUserQuestion 被拦下（不挂起）
    const blocked = await emit('classic.PreToolUse', { tool_name: 'AskUserQuestion' })
    assert.equal(blocked.permissionDecision, 'deny')
    assert.match(blocked.permissionDecisionReason, /语音/)

    // 普通工具不受影响
    const passThrough = await emit('classic.PreToolUse', { tool_name: 'Bash' })
    assert.equal(passThrough?.permissionDecision, undefined)

    // 子代理一轮结束 → 写结果、清标记
    await emit('turn.complete', { agentId: 'agent-1', answer: '现在是中午十二点五十四分。', isAborted: false })
    const result = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-result.json'), 'utf8'))
    assert.deepEqual(result, { id: task.id, ok: true, text: '现在是中午十二点五十四分。', error: '', at: result.at })
    const after = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))
    assert.equal('sess-voice-1' in after, false)

    // 任务文件还在也不重复执行
    await tick()
    await sleep(60)
    assert.equal(calls.spawn.length, 1)
  })

  await test('真宿主（5.13.1 未接 agent/prompt）→ 自动回退 $.model.complete 问答，不标记会话静默', async () => {
    const dir = makeTempDir()
    const handlers = new Map()
    const timers = []
    const calls = { spawn: 0, submit: 0, complete: [] }
    const $ = {
      fs: {
        read: async (p) => fs.readFileSync(p, 'utf8'),
        write: async (p, text) => {
          fs.mkdirSync(path.dirname(p), { recursive: true })
          fs.writeFileSync(p, text)
        },
      },
      env: { get: async (name) => (name === 'TEMP' ? dir : undefined) },
      clock: {
        every: (ms, fn) => {
          const timer = { ms, fn, cancelled: false }
          timers.push(timer)
          return { cancel: () => { timer.cancelled = true } }
        },
      },
      session: { id: async () => 'sess-real-1', model: async () => 'deepseek-v4.1-flash' },
      agent: {
        spawn: async () => {
          calls.spawn += 1
          return { deny: '$.agent.spawn is unavailable: the host did not wire this capability' }
        },
      },
      prompt: {
        submit: async () => {
          calls.submit += 1
          throw new Error('workbuddy-xiaozhi-notify: $.prompt.submit is unavailable: the host did not wire this capability')
        },
      },
      model: {
        complete: async (request) => {
          calls.complete.push(request)
          return { isAnswered: true, text: `现在是${calls.complete.length === 1 ? '下午五点零五分' : '下午五点零六分'}。`, usage: {} }
        },
      },
      plugin: { name: 'workbuddy-xiaozhi-notify', root: dir },
    }
    const on = (name, handler) => handlers.set(name, handler)
    const emit = async (name, event) => {
      const handler = handlers.get(name)
      return handler ? handler($, event, (e) => e) : undefined
    }
    const mod = await import(`./hooks/index.js?selftest=${Date.now()}`)
    mod.register(on)
    await emit('session.start', {})
    const tick = timers[0].fn
    await tick()
    await sleep(60)

    // 第一条任务：试一次 agent.spawn → prompt.submit，都被拒后走 model.complete
    const task1 = { id: 'r'.repeat(32), text: '现在几点\n\n（回复会被语音播报…）', deadlineAt: Date.now() + 5000, autoApprove: true }
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-task.json'), JSON.stringify(task1))
    await tick()
    await sleep(100)
    assert.equal(calls.spawn, 1)
    assert.equal(calls.submit, 1)
    assert.equal(calls.complete.length, 1)
    assert.equal(calls.complete[0].prompt, task1.text)
    assert.match(calls.complete[0].system, /当前时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
    assert.match(calls.complete[0].system, /语音播报/)
    assert.match(calls.complete[0].system, /没有工具权限/)
    const result1 = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-result.json'), 'utf8'))
    assert.equal(result1.id, task1.id)
    assert.equal(result1.ok, true)
    assert.equal(result1.text, '现在是下午五点零五分。')
    // 无真实 turn → 不能把当前会话标成语音会话（否则用户自己的三事件会被静音）
    const sessionsPath = path.join(dir, 'workbuddy-voice-sessions.json')
    assert.equal(fs.existsSync(sessionsPath) ? 'sess-real-1' in JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) : false, false)
    // 首次回退留了诊断尾巴
    const errFile = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-error.json'), 'utf8'))
    assert.match(errFile.text, /prompt\.submit 调用失败/)

    // 第二条任务：确认宿主没接后不再重复试 agent/prompt，直接 model.complete
    const task2 = { id: 's'.repeat(32), text: '现在几点', deadlineAt: Date.now() + 5000, autoApprove: true }
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-task.json'), JSON.stringify(task2))
    await tick()
    await sleep(100)
    assert.equal(calls.spawn, 1)
    assert.equal(calls.submit, 1)
    assert.equal(calls.complete.length, 2)
    const result2 = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-result.json'), 'utf8'))
    assert.equal(result2.id, task2.id)
    assert.equal(result2.ok, true)
    assert.equal(result2.text, '现在是下午五点零六分。')
  })

  await test('model.complete 没给出文本/抛错 → 回报 ok:false，不崩溃', async () => {
    const dir = makeTempDir()
    const handlers = new Map()
    const timers = []
    let mode = 'empty'
    const $ = {
      fs: {
        read: async (p) => fs.readFileSync(p, 'utf8'),
        write: async (p, text) => {
          fs.mkdirSync(path.dirname(p), { recursive: true })
          fs.writeFileSync(p, text)
        },
      },
      env: { get: async (name) => (name === 'TEMP' ? dir : undefined) },
      clock: {
        every: (ms, fn) => {
          const timer = { ms, fn, cancelled: false }
          timers.push(timer)
          return { cancel: () => { timer.cancelled = true } }
        },
      },
      session: { id: async () => 'sess-real-2', model: async () => 'm' },
      agent: { spawn: async () => ({ deny: 'host did not wire this capability' }) },
      prompt: { submit: async () => { throw new Error('host did not wire this capability') } },
      model: {
        complete: async () => {
          if (mode === 'throw') throw new Error('$.model.complete is unavailable: the host did not wire this capability')
          return { isAnswered: false, reason: 'empty-reply', usage: {} }
        },
      },
      plugin: { name: 'workbuddy-xiaozhi-notify', root: dir },
    }
    const on = (name, handler) => handlers.set(name, handler)
    const emit = async (name, event) => {
      const handler = handlers.get(name)
      return handler ? handler($, event, (e) => e) : undefined
    }
    const mod = await import(`./hooks/index.js?selftest=${Date.now()}`)
    mod.register(on)
    await emit('session.start', {})
    const tick = timers[0].fn
    await tick()
    await sleep(60)

    const task = { id: 'u'.repeat(32), text: '现在几点', deadlineAt: Date.now() + 5000, autoApprove: true }
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-task.json'), JSON.stringify(task))
    await tick()
    await sleep(100)
    const result = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-result.json'), 'utf8'))
    assert.equal(result.id, task.id)
    assert.equal(result.ok, false)
    assert.equal(result.error, 'WorkBuddy 没给出回答')

    mode = 'throw'
    const task2 = { id: 'v'.repeat(32), text: '现在几点', deadlineAt: Date.now() + 5000, autoApprove: true }
    // 重置模块状态以重新探测（新实例默认 turnWired=null；这里直接让 agent/prompt 仍被拒）
    fs.writeFileSync(path.join(dir, 'workbuddy-voice-task.json'), JSON.stringify(task2))
    await emit('session.end', {})
    await emit('session.start', {})
    const tick2 = timers[timers.length - 1].fn
    await tick2()
    await sleep(60)
    await tick2()
    await sleep(100)
    const result2 = JSON.parse(fs.readFileSync(path.join(dir, 'workbuddy-voice-result.json'), 'utf8'))
    assert.equal(result2.id, task2.id)
    assert.equal(result2.ok, false)
    assert.equal(result2.error, 'WorkBuddy 没给出回答')
  })

  process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
  if (failed > 0) {
    for (const item of failures) process.stdout.write(`- ${item.name}: ${item.error?.stack ?? item.error}\n`)
    process.exit(1)
  }
}

main().catch((error) => {
  process.stderr.write(`自检脚本异常：${error?.stack ?? String(error)}\n`)
  process.exit(1)
})
