#!/usr/bin/env node
/**
 * Deva 语音呼名桥接 —— 常驻侧（长轮询中台 + Deva 内置手机版远程通道投递执行）。
 *
 * 链路（设计见 agent/Deva/README.md「语音呼名转 Deva」节）：
 *   板子「问一下 Deva 现在几点」
 *     → 中台 voice_agents.deva 登记语音任务（source=deva，mode=queue）
 *     → 本进程 GET /api/voice-task/next?source=deva&wait=20 取走
 *     → Deva 手机版远程通道：ws 握手（resume）→ new 独立会话 → send 提交 task.text
 *       → Deva 桌面端跑这一轮，回答明文落盘 ~/.deva/data/chats/<sid>.json
 *     → 本进程轮询落盘，用 notify.mjs 的 classify() 判「这一轮收尾/出现审批卡」
 *       （盘上文件就是 watcher 看到的同一事实源，判定口径与三事件推送完全一致）
 *     → 取末条 assistant 纯文本 POST /api/voice-task/reply，中台 notify_hub 播报（只播一次）
 *
 * 静默（计划书 §4.3）：提交前先把会话 id 写进 %TEMP%\deva-voice-sessions.json
 * （voice-sessions.mjs），watcher 对标记会话不推三事件、只把位点消费到末尾；
 * 任务收尾（stop → 等落盘 → 归档）做完才解除标记，旧轮次不会重放成 done。
 *
 * 审批/提问（§4.4）：远程轮次不是无人值守，ask_user 卡可能出现。缺省（DEVA_VOICE_AUTO_APPROVE
 * 未开）立即 stop 这轮并回 ok:false「需要你授权/选择，请到电脑上确认」；开 autoApprove 则
 * 经 action 帧（k:"ask"，form.q*_text 自由文本应答）替用户作答后继续。
 *
 * 手动用法：
 *   node voice-bridge.mjs --check            配置自检 + 中台探测 + Deva 远程通道 resume 探测
 *   node voice-bridge.mjs --pair "<链接>"    用设置页「复制链接」的配对串配对（2 分钟内有效）
 *   node voice-bridge.mjs --once             取一次任务（按等待秒数），有就执行并回传
 *   node voice-bridge.mjs                    常驻轮询（默认；单实例锁）
 *   node voice-bridge.mjs --stop             停掉正在跑的常驻实例
 *
 * 环境变量（全部有缺省，见 README）：
 *   DEVA_VOICE_ENABLED=0 关闭语音客户端（不影响三事件推送）；
 *   DEVA_NOTIFY_URL / DEVA_NOTIFY_KEY / DEVA_NOTIFY_KEY_FILE / DEVA_NOTIFY_DEBUG 同 notify.mjs；
 *   DEVA_VOICE_WAIT_SECONDS=20（1–25）、DEVA_VOICE_BUDGET_MS=55000、DEVA_VOICE_POLL_MS=1000、
 *   DEVA_VOICE_AUTO_APPROVE=0（缺省关）、DEVA_VOICE_AUTO_APPROVE_TEXT、DEVA_VOICE_PERSONA、
 *   DEVA_VOICE_REMOTE_WS=ws://127.0.0.1:17800/ws、DEVA_VOICE_REMOTE_KEY_FILE、
 *   DEVA_VOICE_SESSIONS_FILE / DEVA_VOICE_STATE_DIR（voice-sessions 与锁文件共用）。
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TAG,
  envStr,
  errorText,
  generateSessionId,
  handshake,
  parsePairString,
  randomHex32,
  readRemoteCredentials,
  sleep,
  writeRemoteCredentials,
} from './voice-remote.mjs'
import { chatsDir, classify, loadSession, messagesOf } from './notify.mjs'
import { markVoiceSession, unmarkVoiceSession } from './voice-sessions.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = 'deva'
/** 仓库约定：本插件住在 <repo>/agent/Deva/，中台配置在 <repo>/xiaozhi-esp32-moji-server/… */
const SIBLING_KEY_FILE = path.resolve(
  HERE,
  '../../xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml',
)
const LOCK_FILE = 'deva-voice-bridge.lock'

function envFlag(env, name, fallback) {
  const value = envStr2(env, name).toLowerCase()
  if (value === '') return fallback
  return !(value === '0' || value === 'false' || value === 'off' || value === 'no')
}

function envStr2(env, name) {
  const value = env[name]
  return typeof value === 'string' ? value.trim() : ''
}

/** 读配置（env 全都有缺省）。 */
export function readConfig(env = process.env) {
  const notifyUrl = envStr2(env, 'DEVA_NOTIFY_URL') || 'http://127.0.0.1:8003/api/notify'
  let origin = 'http://127.0.0.1:8003'
  const baseOverride = envStr2(env, 'DEVA_VOICE_BASE_URL')
  try {
    origin = baseOverride !== '' ? new URL(baseOverride).origin : new URL(notifyUrl).origin
  } catch {
    // 保持缺省
  }
  const rawWait = Number(envStr2(env, 'DEVA_VOICE_WAIT_SECONDS') || '20')
  const waitSeconds = Number.isFinite(rawWait) ? Math.min(25, Math.max(1, Math.round(rawWait))) : 20
  const rawBudget = Number(envStr2(env, 'DEVA_VOICE_BUDGET_MS') || '55000')
  const budgetMs = Number.isFinite(rawBudget) && rawBudget >= 1000 ? rawBudget : 55_000
  const rawPoll = Number(envStr2(env, 'DEVA_VOICE_POLL_MS') || '1000')
  const pollMs = Number.isFinite(rawPoll) && rawPoll >= 200 ? rawPoll : 1000
  // 与 watcher 的轮询间隔同源（DEVA_NOTIFY_POLL_MS）：解除语音会话静默标记前
  // 必须等 watcher 至少跑过一轮并消费到位点（≥ 2 个间隔），否则它会把旧轮次补推成 done。
  const rawWatcherPoll = Number(envStr2(env, 'DEVA_NOTIFY_POLL_MS') || '800')
  const watcherPollMs = Number.isFinite(rawWatcherPoll) && rawWatcherPoll >= 200 ? rawWatcherPoll : 800
  const stateDir = envStr2(env, 'DEVA_VOICE_STATE_DIR') || os.tmpdir()
  return {
    enabled: envFlag(env, 'DEVA_VOICE_ENABLED', true),
    autoApprove: envFlag(env, 'DEVA_VOICE_AUTO_APPROVE', false),
    autoApproveText: envStr2(env, 'DEVA_VOICE_AUTO_APPROVE_TEXT')
      || '（语音任务，用户不在电脑前：请自行做出最稳妥、可逆的选择并继续，不要执行有风险或不可逆的操作。）',
    personaId: envStr2(env, 'DEVA_VOICE_PERSONA'),
    origin,
    wsUrl: envStr2(env, 'DEVA_VOICE_REMOTE_WS') || 'ws://127.0.0.1:17800/ws',
    waitSeconds,
    budgetMs,
    pollMs,
    settleWaitMs: Math.max(600, watcherPollMs * 2),
    replyTimeoutMs: 5000,
    stateDir,
    debug: envStr2(env, 'DEVA_NOTIFY_DEBUG') === '1',
    debugLog: envStr2(env, 'DEVA_NOTIFY_DEBUG_LOG') || path.join(os.tmpdir(), 'deva-voice.log'),
  }
}

/** 从中台 data/.config.yaml 里取 server.auth_key（引号可有可无）。 */
function readAuthKey(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  const match = /^\s*auth_key:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m.exec(text)
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
}

/** 密钥解析：DEVA_NOTIFY_KEY → DEVA_NOTIFY_KEY_FILE → 中台自家配置（与 notify.mjs 一致）。 */
export function resolveKey(env = process.env) {
  const direct = envStr2(env, 'DEVA_NOTIFY_KEY')
  if (direct !== '') return direct
  const candidates = [envStr2(env, 'DEVA_NOTIFY_KEY_FILE'), SIBLING_KEY_FILE].filter((f) => f !== '')
  for (const file of candidates) {
    const key = readAuthKey(file)
    if (key !== '') return key
  }
  return ''
}

/** 调试日志：默认关闭；DEVA_NOTIFY_DEBUG=1 时写 %TEMP%\deva-voice.log（只打摘要，不打密钥）。 */
export function createLogger(config) {
  const write = (level, message) => {
    if (!config.debug) return
    try {
      fs.appendFileSync(config.debugLog, `[${new Date().toISOString()}] ${TAG} ${level} ${message}\n`)
    } catch {
      // 写日志失败不值得传播
    }
  }
  return {
    info: (message) => write('INFO', message),
    warn: (message) => write('WARN', message),
    debug: (message) => write('DEBUG', message),
  }
}

/** 一次 JSON HTTP 请求（node:http / node:https，不引依赖）。 */
export function requestJson(target, { method = 'GET', headers = {}, body, timeoutMs = 10_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = target instanceof URL ? target : new URL(String(target))
    } catch (error) {
      reject(error)
      return
    }
    const lib = url.protocol === 'https:' ? https : http
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const finalHeaders = { Accept: 'application/json', ...headers }
    if (payload !== null) {
      finalHeaders['Content-Type'] = 'application/json; charset=utf-8'
      finalHeaders['Content-Length'] = String(payload.length)
    }
    let settled = false
    let request = null
    let timer = null
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      try {
        request?.destroy(new Error('已停止'))
      } catch {
        // 已关闭
      }
      settle(reject, new Error('已停止'))
    }
    try {
      request = lib.request(url, { method, headers: finalHeaders }, (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          if (text.length < 65_536) text += chunk
        })
        response.on('end', () => {
          let parsed = null
          try {
            parsed = JSON.parse(text)
          } catch {
            // 非 JSON 响应：raw 留给日志
          }
          settle(resolve, { status: response.statusCode ?? 0, body: parsed, raw: text.trim().slice(0, 200) })
        })
        response.on('error', (error) => settle(reject, error))
      })
    } catch (error) {
      settle(reject, error)
      return
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => {
      try {
        request.destroy(new Error(`超时 ${timeoutMs}ms`))
      } catch {
        // 已关闭
      }
    }, timeoutMs)
    request.on('error', (error) => settle(reject, error))
    request.end(payload ?? undefined)
  })
}

/* ────────────────────────── Deva 远程通道执行器 ────────────────────────── */

/**
 * 把一帧（已解密）登记进事件流：waiters 里挑第一个命中的立即返回，否则入队等待者来取。
 * 队列有上限（live history 推送很密），丢弃最老的；卡片帧单独记录到 lastPrompt，不靠队列。
 */
function createFrameStream() {
  const queue = []
  const waiters = []
  let lastPromptView = null
  return {
    push(frame) {
      if (frame?.t === 'prompt' && frame.p?.view?.state === 'open') lastPromptView = frame.p.view
      const index = waiters.findIndex((w) => w.pred(frame))
      if (index >= 0) {
        waiters.splice(index, 1)[0].resolve(frame)
        return
      }
      queue.push(frame)
      if (queue.length > 100) queue.shift()
    },
    rejectAll(error) {
      while (waiters.length > 0) waiters.pop().reject(error)
    },
    wait(pred, timeoutMs, message = '等待帧超时') {
      const index = queue.findIndex((frame) => pred(frame))
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0])
      return new Promise((resolve, reject) => {
        const entry = { pred, resolve: (frame) => { clearTimeout(timer); resolve(frame) }, reject: (error) => { clearTimeout(timer); reject(error) } }
        const timer = setTimeout(() => {
          const at = waiters.indexOf(entry)
          if (at >= 0) {
            waiters.splice(at, 1)
            reject(new Error(message))
          }
        }, timeoutMs)
        waiters.push(entry)
      })
    },
    /** 取当前待答的 ask 卡（本会话）；应答后由调用方清空。 */
    takePromptView(sid) {
      const view = lastPromptView
      lastPromptView = null
      if (view && (view.sessionId === sid || view.member?.sid === sid)) return view
      return null
    },
  }
}

/** 末条 assistant 消息里的正文 text 块（不含【开头 listing），即「本轮最终回答」。 */
function tailAnswerText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant') continue
    const texts = []
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('【')) {
          texts.push(block.text)
        }
      }
    }
    const text = texts.join('\n').trim()
    if (text !== '') return text
  }
  return ''
}

/**
 * 读语音会话落盘，判这一轮的状态：
 *   pending   还没事件（回合进行中/文件还没写）
 *   done      纯文本收尾 → answer 即最终回答
 *   approval  ask_user 带审批卡且未答（卡对象见 promptView）
 *   question  ask_user 普通提问且未答
 * sinceCount 是提交后快照的消息数（classify 的增量位点，与本会话基线对齐）。
 */
export function readTurnState(sessionId, sinceCount) {
  const file = path.join(chatsDir(), `${sessionId}.json`)
  const session = loadSession(file)
  if (session === null) return { kind: 'pending' }
  const messages = messagesOf(session) ?? []
  if (messages.length <= sinceCount) return { kind: 'pending' }
  const kind = classify(session, sinceCount)
  if (kind === null) return { kind: 'pending' }
  return { kind, answer: kind === 'done' ? tailAnswerText(messages) : '', messageCount: messages.length, file }
}

/**
 * 用手机版远程通道跑一轮语音任务：
 * 握手（resume）→ new 独立会话 → send 提交 → 轮询落盘判收尾/审批卡 → 取最终文本。
 * 审批卡：autoApprove 开则 action 帧自由文本应答；关则 stop 本轮、回失败（§4.4）。
 */
export function createVoiceTurnExecutor({ config, log }) {
  const remoteTimeout = Math.max(5000, Math.round(config.budgetMs / 3))

  /** 一次连接 + 新会话 + 提交；返回执行所需的全部句柄。
   *  三段等待（handshake/new/send）都按 deadlineAt 钳制：预算不是名义值，是硬上限。 */
  async function openTurn(text, deadlineAt) {
    const creds = readRemoteCredentials()
    if (creds === null) throw new Error('尚未配对：先在 Deva 设置「Deva 手机版」复制配对串，跑 node voice-bridge.mjs --pair "<链接>"')
    const leftMs = () => deadlineAt - Date.now()
    const waitCap = () => {
      const left = leftMs()
      if (left <= 0) throw new Error('语音任务预算已用完（超时）')
      return Math.min(remoteTimeout, left)
    }
    if (leftMs() <= 0) throw new Error('语音任务预算已用完（超时）')
    const { conn, secure } = await handshake({
      wsUrl: config.wsUrl,
      deviceId: creds.device,
      deviceKey: creds.key,
      kind: 'resume',
      timeoutMs: leftMs(),
    })
    const stream = createFrameStream()
    let broken = false
    conn.on('frame', (frame) => {
      if (frame?.t !== 'x') return
      const opened = secure.open(frame)
      if (opened === null) {
        broken = true
        stream.rejectAll(new Error('加密信道失效（解密失败，需重连重握手）'))
        return
      }
      stream.push(opened)
    })
    const onClose = () => stream.rejectAll(new Error('与 Deva 的连接已断开'))
    conn.on('close', onClose)

    const sid = generateSessionId()
    let marked = false
    try {
      // 新建独立会话（persona 可选；model 由 persona/默认模型决定）
      const newRid = randomHex32()
      conn.send(secure.send({
        t: 'new',
        rid: newRid,
        ...(config.personaId !== '' ? { personaId: config.personaId } : {}),
        sid,
      }))
      await stream.wait(
        (frame) => (frame?.t === 'created' && frame.rid === newRid) || frame?.t === 'err',
        waitCap(),
        '新建会话超时（Deva 没有回应）',
      )
      // 提交前先写静默标记（§4.3）：宿主在 new 时就会落盘会话文件（空消息），标记必须先于
      // 第一条用户消息落盘，watcher 才不会把这轮当普通会话推事件。
      markVoiceSession(sid)
      marked = true
      // send 提交任务文本（cid 关联 sent 回执）
      const cid = randomHex32()
      conn.send(secure.send({ t: 'send', sid, text, cid }))
      const sent = await stream.wait(
        (frame) => (frame?.t === 'sent' && frame.cid === cid) || frame?.t === 'err',
        waitCap(),
        '提交任务超时（Deva 没有回应）',
      )
      if (sent.t === 'err' || sent.ok !== true) {
        throw new Error(`提交被拒：${sent.message ?? sent.code ?? '未知原因'}`)
      }
      // 注册 viewing：之后本会话的进行中内容会主动推（live history / prompt 卡片帧）
      conn.send(secure.send({ t: 'history', sid, limit: 10 }))
      return { conn, secure, stream, sid, isBroken: () => broken, cleanup: () => conn.close() }
    } catch (error) {
      conn.close()
      if (marked) {
        try { unmarkVoiceSession(sid) } catch { /* 忽略 */ }
      }
      throw error
    }
  }

  return async function execute(task, { budgetMs, signal }) {
    const deadlineAt = Date.now() + budgetMs
    let turn = null
    let outcome = null
    /** 回传之后再收尾：归档会话（列表里不留一串「语音：…」）→ 等 watcher 消费到位点 → 解除静默标记（§4.3）。 */
    const finalize = async () => {
      if (turn === null) return
      const { conn, secure, stream, sid } = turn
      try {
        const archiveRid = randomHex32()
        conn.send(secure.send({ t: 'archive', rid: archiveRid, sid, archived: true }))
        await stream.wait((frame) => frame?.t === 'result' && frame.rid === archiveRid, 3000, '').catch(() => {})
        // 必须 ≥ 2 个 watcher 轮询间隔，watcher 才有机会在静默标记下把位点吃到末尾
        await sleep(config.settleWaitMs)
      } catch {
        // 归档失败不影响回传
      }
      conn.close()
      try { unmarkVoiceSession(sid) } catch { /* 忽略 */ }
      turn = null
    }
    try {
      turn = await openTurn(task.text, deadlineAt)
    } catch (error) {
      log.warn(`远程通道连接失败：${errorText(error)}`)
      return { outcome: { ok: false, error: 'Deva 远程通道不可用（未配对或 Deva 未运行）' }, finalize }
    }

    const { conn, secure, stream } = turn
    const sessionId = turn.sid
    const answeredKeys = new Set()
    try {
      // 会话是本进程新建的（sid 随机、无历史），基线恒 0：classify 从第一条消息判起。
      // 不能「读当前文件当基线」——宿主 new 时就落盘，提交后消息立刻写入，读到会漏判。
      const sinceCount = 0
      log.info(`已提交到远程会话 ${sessionId}（基线 ${sinceCount} 条），等这一轮收尾`)

      while (Date.now() < deadlineAt && !signal.aborted) {
        // 加密信道坏了就放弃（本轮已提交到 Deva，继续跑但取不回答案——宁可漏不重播）
        if (turn.isBroken()) {
          log.warn('远程信道失效，本轮取不回回答（Deva 侧会话继续跑完，不影响桌面使用）')
          outcome = { ok: false, error: '远程信道中断' }
          break
        }

        const state = readTurnState(sessionId, sinceCount)
        if (state.kind === 'done') {
          outcome = { ok: true, text: state.answer }
          break
        }
        if (state.kind === 'approval' || state.kind === 'question') {
          const view = stream.takePromptView(sessionId)
          if (config.autoApprove) {
            if (answeredKeys.has(view?.key)) {
              // 已应答过这张卡：不重复发 action；卡片答案落盘后 classify 就不再判审批
            } else if (view?.key && view?.kind === 'ask') {
              const form = {}
              for (let i = 0; i < 5; i += 1) form[`q${i}_text`] = config.autoApproveText
              conn.send(secure.send({ t: 'action', rid: randomHex32(), value: { k: 'ask', key: view.key }, form }))
              // 卡片答案落盘可能滞后，本回合内不再重复应答
              answeredKeys.add(view.key)
              log.warn(`语音会话出现${state.kind === 'approval' ? '审批' : '提问'}卡，autoApprove 已自动应答（key=${view.key}）`)
            } else if (answeredKeys.size === 0) {
              log.warn('语音会话出现卡片但还没收到 prompt 帧（等下一轮轮询再应答）')
            }
          } else {
            log.warn(`语音会话出现${state.kind === 'approval' ? '审批' : '提问'}卡，autoApprove 未开：停止本轮并回失败`)
            conn.send(secure.send({ t: 'stop', sid: sessionId }))
            outcome = { ok: false, error: '需要你授权/选择，请到电脑上确认' }
            break
          }
        }
        await sleep(config.pollMs)
      }

      if (outcome === null) {
        if (signal.aborted || Date.now() >= deadlineAt) {
          // signal 只来自预算计时器（runTaskWithTimeout）；等于是预算耗尽
          log.warn('等待回答超时，停掉这轮会话')
          try { conn.send(secure.send({ t: 'stop', sid: sessionId })) } catch { /* 连接已断 */ }
          outcome = { ok: false, error: '超时' }
        }
      }
    } catch (error) {
      log.warn(`语音任务执行异常：${errorText(error)}`)
      outcome = { ok: false, error: '语音任务执行失败' }
    }

    return { outcome, finalize }
  }
}

/* ────────────────────────── 中台轮询（长轮询 + 回传） ────────────────────────── */

/** 回传最终回答；失败只记一行日志，不重试已取到的任务（宁可漏，不重播）。 */
export async function postReply(config, log, taskId, result) {
  const key = resolveKey()
  if (key === '') {
    log.warn(`任务 ${taskId.slice(0, 8)} 回传跳过：找不到 X-Notify-Key`)
    return
  }
  let payload
  if (result?.ok) {
    const text = String(result.text ?? '').trim().slice(0, 4000)
    payload = text === ''
      ? { id: taskId, ok: false, error: 'Deva 没有给出文本回答' }
      : { id: taskId, ok: true, text }
  } else {
    const error = String(result?.error ?? '').trim().slice(0, 300) || '语音任务未完成'
    payload = { id: taskId, ok: false, error }
  }
  const replyUrl = new URL('/api/voice-task/reply', config.origin)
  try {
    const res = await requestJson(replyUrl, {
      method: 'POST',
      headers: { 'X-Notify-Key': key },
      body: payload,
      timeoutMs: config.replyTimeoutMs,
    })
    if (res.status === 200 && res.body?.ok === true) {
      log.info(`任务 ${taskId.slice(0, 8)} 已回传（ok=${payload.ok}${payload.ok ? `，${payload.text.length} 字` : `，${payload.error}`}）`)
    } else if (res.status === 404) {
      log.warn(`任务 ${taskId.slice(0, 8)} 回传 404（任务不存在或已过期，多半是中台已超时放过），不重试`)
    } else {
      log.warn(`任务 ${taskId.slice(0, 8)} 回传失败（HTTP ${res.status}）：${res.body?.error ?? res.raw ?? ''}`)
    }
  } catch (error) {
    log.warn(`任务 ${taskId.slice(0, 8)} 回传失败（不重试）：${errorText(error)}`)
  }
}

/** 取一次任务（wait 按配置），有就执行并回传。返回 {task:boolean}，--once 用。 */
export async function pollOnce(config, log) {
  const key = resolveKey()
  if (key === '') throw new Error('找不到 X-Notify-Key（设 DEVA_NOTIFY_KEY / DEVA_NOTIFY_KEY_FILE，或确认中台 data/.config.yaml 里有 server.auth_key）')
  const nextUrl = new URL('/api/voice-task/next', config.origin)
  nextUrl.searchParams.set('source', SOURCE)
  nextUrl.searchParams.set('wait', String(config.waitSeconds))
  const res = await requestJson(nextUrl, {
    headers: { 'X-Notify-Key': key },
    timeoutMs: config.waitSeconds * 1000 + 10_000,
  })
  if (res.status !== 200 || res.body?.ok !== true) {
    throw new Error(`HTTP ${res.status}：${res.body?.error ?? res.raw ?? ''}`)
  }
  const task = res.body.task
  if (task === null || task === undefined) return { task: false }
  if (typeof task.id !== 'string' || task.id === '' || typeof task.text !== 'string' || task.text.trim() === '') {
    throw new Error('任务格式异常（缺 id 或 text）')
  }
  const { result, finalize } = await runTaskWithTimeout(config, log, task)
  await postReply(config, log, task.id, result)
  await finalize()
  return { task: true }
}

/** 一条任务一次执行；预算从取到任务就算（含建连），超 55 秒强制收尾回「超时」。 */
async function runTaskWithTimeout(config, log, task) {
  const createdMs = Number(task.created_ms)
  const elapsed = Number.isFinite(createdMs) && createdMs > 0 ? Math.max(0, Date.now() - createdMs) : 0
  const budgetMs = Math.max(1000, config.budgetMs - elapsed)
  const execute = createVoiceTurnExecutor({ config, log })
  log.info(`任务 ${task.id.slice(0, 8)} 已取到（${task.text.length} 字），开始执行（预算 ${Math.round(budgetMs / 1000)}s）`)
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('语音任务超时')), budgetMs)
  let result
  let finalize = async () => {}
  try {
    const executed = await execute(task, { budgetMs, signal: controller.signal })
    result = executed.outcome
    finalize = executed.finalize
  } catch (error) {
    log.warn(`任务 ${task.id.slice(0, 8)} 执行异常：${errorText(error)}`)
    result = { ok: false, error: '语音任务执行失败' }
  } finally {
    clearTimeout(timer)
  }
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  if (result?.ok) log.info(`任务 ${task.id.slice(0, 8)} 完成（${seconds}s，${String(result.text ?? '').trim().length} 字）`)
  else log.warn(`任务 ${task.id.slice(0, 8)} 结束（${seconds}s）：${result?.error ?? '未完成'}`)
  return { result, finalize }
}

/** 常驻轮询循环：空闲才取；失败按 2s → 5s 上限退避，成功一次即重置；不刷屏。 */
async function pollLoop(config, log) {
  const nextUrl = new URL('/api/voice-task/next', config.origin)
  nextUrl.searchParams.set('source', SOURCE)
  nextUrl.searchParams.set('wait', String(config.waitSeconds))
  let backoffMs = 2000
  let lastProblem = ''
  let warnedNoKey = false
  while (true) {
    const key = resolveKey()
    if (key === '') {
      if (!warnedNoKey) {
        warnedNoKey = true
        log.warn('找不到 X-Notify-Key：语音任务暂不拉取（设 DEVA_NOTIFY_KEY / DEVA_NOTIFY_KEY_FILE，或确认中台 data/.config.yaml 里有 server.auth_key）')
      }
      await sleep(5000)
      continue
    }
    let problem = ''
    const startedAt = Date.now()
    try {
      const res = await requestJson(nextUrl, {
        headers: { 'X-Notify-Key': key },
        timeoutMs: config.waitSeconds * 1000 + 10_000,
      })
      if (res.status === 200 && res.body?.ok === true) {
        if (lastProblem !== '') {
          lastProblem = ''
          log.info('中台语音任务接口已恢复，继续轮询')
        }
        backoffMs = 2000
        const task = res.body.task
        if (task !== null && task !== undefined) {
          if (typeof task.id === 'string' && task.id !== '' && typeof task.text === 'string' && task.text.trim() !== '') {
            const { result, finalize } = await runTaskWithTimeout(config, log, task)
            await postReply(config, log, task.id, result)
            await finalize()
          } else {
            log.warn('忽略格式异常的语音任务（缺 id 或 text）')
          }
        } else if (Date.now() - startedAt < 1000) {
          // 有任务在途时中台立即返回 task:null；稍歇一下避免空转刷请求
          await sleep(1200)
        }
        continue
      }
      if (res.status === 401) problem = '取语音任务被拒（HTTP 401）：X-Notify-Key 不对'
      else if (res.status === 404) problem = '取语音任务失败（HTTP 404）：中台可能还是旧代码，没有 /api/voice-task/next'
      else if (res.status === 503) problem = `取语音任务失败（HTTP 503）：${res.body?.error ?? '中台 server.auth_key 未配置'}`
      else problem = `取语音任务失败（HTTP ${res.status}）：${res.body?.error ?? res.raw ?? ''}`.trim()
    } catch (error) {
      problem = `中台不可达（${errorText(error)}），退避重试`
    }
    if (problem !== lastProblem) {
      lastProblem = problem
      log.warn(problem)
    }
    await sleep(backoffMs)
    backoffMs = Math.min(backoffMs * 2, 5000)
  }
}

/* ────────────────────────── 单实例锁 ────────────────────────── */

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function lockFile(config) {
  return path.join(config.stateDir, LOCK_FILE)
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 单实例锁：同一台机器只留一个常驻桥进程（--once 也取锁，避免和常驻实例抢任务）。 */
function acquireLock(config) {
  const file = lockFile(config)
  const current = readJson(file)
  if (current && Number.isFinite(Number(current.pid)) && pidAlive(Number(current.pid))) {
    const at = Number(current.at)
    if (Number.isFinite(at) && Date.now() - at < 60_000) return { ok: false, pid: Number(current.pid), file }
  }
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }))
    fs.renameSync(tmp, file)
  } catch {
    // 写不进去也继续跑（锁只是防重复，不阻塞主功能）
  }
  return { ok: true, pid: process.pid, file }
}

function refreshLock(file) {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }))
    fs.renameSync(tmp, file)
  } catch {
    // 忽略
  }
}

function releaseLock(file) {
  const current = readJson(file)
  if (current && Number(current.pid) === process.pid) {
    try { fs.rmSync(file, { force: true }) } catch { /* 忽略 */ }
  }
}

/* ────────────────────────── 主入口 ────────────────────────── */

/** --check：配置自检 + 中台探测（合成 source，不吞 deva 队列）+ 远程通道 resume 探测。 */
async function runCheck(config, log) {
  const key = resolveKey()
  const creds = readRemoteCredentials()
  const lines = [
    `${TAG} 配置自检`,
    `  中台 origin  : ${config.origin}`,
    `  密钥         : ${key === '' ? '未找到（401 风险）' : `已找到（${key.length} 位）`}`,
    `  等待/预算    : ${config.waitSeconds}s / ${config.budgetMs}ms`,
    `  autoApprove  : ${config.autoApprove ? '开（风险：能对板子说话就能让 Deva 在该会话执行操作）' : '关（遇审批卡回失败话术）'}`,
    `  会话目录     : ${chatsDir()}（${fs.existsSync(chatsDir()) ? '存在' : '不存在'}）`,
    `  远程凭据     : ${creds === null ? '未配对（先跑 --pair）' : `已配对（${creds.device}）`}`,
    `  调试日志     : ${config.debug ? config.debugLog : '关（DEVA_NOTIFY_DEBUG=1 打开）'}`,
  ]
  process.stdout.write(`${lines.join('\n')}\n`)
  if (key !== '') {
    const probe = new URL('/api/voice-task/next', config.origin)
    probe.searchParams.set('source', 'voice-bridge-check-probe')
    probe.searchParams.set('wait', '0')
    try {
      const res = await requestJson(probe, { headers: { 'X-Notify-Key': key }, timeoutMs: 5000 })
      const detail = res.status === 200 && res.body?.ok === true
        ? 'HTTP 200（鉴权通，未触碰 deva 队列）'
        : (res.body?.error ?? res.raw ?? '')
      process.stdout.write(`  取任务探测   : HTTP ${res.status} ${detail}\n`)
      if (res.status === 404) process.stdout.write('  提示         : 中台可能还是旧代码，没有 /api/voice-task/next\n')
    } catch (error) {
      process.stdout.write(`  取任务探测   : 失败（${errorText(error)}）——中台没起？\n`)
    }
  }
  if (creds !== null) {
    try {
      const { conn, secure } = await handshake({
        wsUrl: config.wsUrl, deviceId: creds.device, deviceKey: creds.key, kind: 'resume',
      })
      const rid = randomHex32()
      conn.send(secure.send({ t: 'models', rid }))
      process.stdout.write('  远程通道     : resume 成功（Deva 手机版服务在监听）\n')
      conn.close()
    } catch (error) {
      process.stdout.write(`  远程通道     : 失败（${errorText(error)}）\n`)
    }
  }
}

/** --pair：用设置页「复制链接」的配对串完成配对，写凭据文件。 */
async function runPair(link, config, log) {
  const parsed = parsePairString(link)
  if (parsed === null) {
    process.stdout.write('配对串解析失败：请粘贴设置页「复制链接」得到的完整 URL（含 #d=…&p=…），或 id.secret 形态\n')
    process.exitCode = 1
    return
  }
  try {
    const { paired, conn } = await handshake({
      wsUrl: config.wsUrl,
      deviceId: parsed.ticketId,
      deviceKey: parsed.secret,
      kind: 'pair',
    })
    writeRemoteCredentials({ device: paired.device, key: paired.key })
    conn.close()
    process.stdout.write(`已配对：设备 ${paired.device}，凭据已写入 ${envStr('DEVA_VOICE_REMOTE_KEY_FILE') || '.remote-key'}\n`)
    process.stdout.write('此后 voice-bridge 自动 resume，无需再扫码；换机器或删除设备后重新 --pair\n')
  } catch (error) {
    process.stdout.write(`配对失败：${errorText(error)}\n`)
    log.warn(`配对失败：${errorText(error)}`)
    process.exitCode = 1
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name) => argv.includes(name)
  const config = readConfig()
  const log = createLogger(config)

  if (flag('--help') || flag('-h')) {
    process.stdout.write('用法：node voice-bridge.mjs [--check|--pair "<链接>"|--once|--stop]（缺省常驻轮询）\n')
    return
  }

  if (flag('--stop')) {
    const file = lockFile(config)
    const current = readJson(file)
    if (!current || !pidAlive(Number(current.pid))) {
      process.stdout.write('没有正在运行的语音桥进程\n')
      try { fs.rmSync(file, { force: true }) } catch { /* 忽略 */ }
      return
    }
    try {
      process.kill(Number(current.pid))
      process.stdout.write(`已停止语音桥进程 pid=${current.pid}\n`)
    } catch (error) {
      process.stdout.write(`停止失败：${errorText(error)}\n`)
    }
    return
  }

  if (!config.enabled) {
    process.stdout.write('语音呼名已关闭（DEVA_VOICE_ENABLED=0），不启动\n')
    return
  }

  if (flag('--pair')) {
    const index = argv.indexOf('--pair')
    const link = index >= 0 && index + 1 < argv.length ? argv[index + 1] : ''
    await runPair(link, config, log)
    return
  }

  if (flag('--check')) {
    await runCheck(config, log)
    return
  }

  // --once 与常驻共用锁（muse 评审教训：不取锁会和常驻实例抢任务）
  const lock = acquireLock(config)
  if (!lock.ok) {
    process.stdout.write(`${TAG} 已有实例在跑（pid=${lock.pid}），本次退出\n`)
    if (flag('--once')) process.exitCode = 1
    return
  }
  const lockTimer = setInterval(() => refreshLock(lock.file), 15_000)
  lockTimer.unref?.()

  const stop = () => {
    clearInterval(lockTimer)
    releaseLock(lock.file)
  }
  process.on('SIGINT', () => {
    stop()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    stop()
    process.exit(0)
  })
  process.on('exit', () => releaseLock(lock.file))

  if (flag('--once')) {
    const result = await pollOnce(config, log)
    process.stdout.write(result.task ? `${TAG} 取到一条任务并已处理\n` : `${TAG} 当前没有语音任务\n`)
    stop()
    return
  }

  log.info(`轮询就绪：${config.origin}/api/voice-task/next（source=${SOURCE}，wait=${config.waitSeconds}s，autoApprove=${config.autoApprove ? '开' : '关'}）`)
  await pollLoop(config, log)
}

main().catch((error) => {
  const config = readConfig()
  createLogger(config).warn(`未捕获异常：${error?.stack ?? String(error)}`)
  process.stderr.write(`${TAG} 启动失败：${errorText(error)}\n`)
  process.exit(1)
})
