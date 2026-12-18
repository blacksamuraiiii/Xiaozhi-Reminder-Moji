#!/usr/bin/env node
/**
 * WorkBuddy 语音呼名桥接 —— 常驻侧（长轮询中台 + 文件信箱交给 WorkBuddy 内的插件模块）。
 *
 * 链路：
 *   板子「问一下 WorkBuddy 现在几点」
 *     → 中台 wb_bridge 登记语音任务（source=workbuddy）
 *     → 本进程 GET /api/voice-task/next?source=workbuddy&wait=20 取走
 *     → 写 %TEMP%\workbuddy-voice-task.json
 *     → WorkBuddy 插件模块（hooks/index.js，跑在 WorkBuddy 进程里）用宿主 API
 *       起一条后台子代理任务执行，把最终文本写回 %TEMP%\workbuddy-voice-result.json
 *     → 本进程 POST /api/voice-task/reply，中台 notify_hub 播报（只播一次）
 *
 * 为什么拆成两个进程：WorkBuddy 的 mod 跑在隔离 realm 里，不能 import node:*，
 * 拿不到 node:http / fs；而长轮询需要 node 内置 http 与 20 秒挂起。桥进程只做
 * HTTP 客户端（不开端口），插件模块只做 WorkBuddy 内执行，两边用临时文件信箱通信。
 *
 * 手动用法：
 *   node voice-bridge.mjs --check     自检配置 + 打一次 wait=1 的取任务请求
 *   node voice-bridge.mjs --once      取一次任务（按 WB_VOICE_WAIT_SECONDS 等），有就执行并回传
 *   node voice-bridge.mjs             常驻轮询（默认；单实例锁）
 *   node voice-bridge.mjs --stop      停掉正在跑的常驻实例
 *
 * 环境变量（全部有缺省，见 README）：
 *   WB_VOICE_ENABLED=0 关掉语音客户端；WB_VOICE_WAIT_SECONDS=20（1–25）；
 *   WB_VOICE_AUTO_APPROVE=1 语音任务自动放行审批；WB_NOTIFY_URL 取 origin 拼 /api/voice-task/*；
 *   WB_VOICE_BASE_URL 直接指定中台 origin；WB_NOTIFY_KEY / WB_NOTIFY_KEY_FILE 同 notify.mjs；
 *   WB_NOTIFY_DEBUG=1 写 %TEMP%\workbuddy-voice.log（WB_NOTIFY_DEBUG_LOG 可改路径）。
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { voiceTitle } from './voice-sessions.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = 'workbuddy'
const TAG = '[xiaozhi-voice]'

/** 仓库约定：本插件住在 <repo>/agent/WorkBuddy/，中台配置在 <repo>/xiaozhi-esp32-moji-server/… */
const SIBLING_KEY_FILE = path.resolve(
  HERE,
  '../../xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml',
)

const HEARTBEAT_FILE = 'workbuddy-voice-mod.json'
const TASK_FILE = 'workbuddy-voice-task.json'
const RESULT_FILE = 'workbuddy-voice-result.json'
const LOCK_FILE = 'workbuddy-voice-bridge.lock'

function envStr(env, name) {
  const value = env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function envFlag(env, name, fallback) {
  const value = envStr(env, name).toLowerCase()
  if (value === '') return fallback
  return !(value === '0' || value === 'false' || value === 'off' || value === 'no')
}

/** 读配置（env 全都有缺省）。 */
export function readConfig(env = process.env) {
  const notifyUrl = envStr(env, 'WB_NOTIFY_URL') || 'http://127.0.0.1:8003/api/notify'
  let origin = 'http://127.0.0.1:8003'
  const baseOverride = envStr(env, 'WB_VOICE_BASE_URL')
  try {
    origin = baseOverride !== '' ? new URL(baseOverride).origin : new URL(notifyUrl).origin
  } catch {
    // 保持缺省
  }
  const rawWait = Number(envStr(env, 'WB_VOICE_WAIT_SECONDS') || '20')
  const waitSeconds = Number.isFinite(rawWait) ? Math.min(25, Math.max(1, Math.round(rawWait))) : 20
  const rawBudget = Number(envStr(env, 'WB_VOICE_BUDGET_MS') || '55000')
  const budgetMs = Number.isFinite(rawBudget) && rawBudget >= 1000 ? rawBudget : 55_000
  const debug = envStr(env, 'WB_NOTIFY_DEBUG') === '1'
  return {
    enabled: envFlag(env, 'WB_VOICE_ENABLED', true),
    autoApprove: envFlag(env, 'WB_VOICE_AUTO_APPROVE', false),
    origin,
    waitSeconds,
    budgetMs,
    replyTimeoutMs: 5000,
    heartbeatMaxAgeMs: 8000,
    pollMinGapMs: 1200,
    debug,
    debugLog: envStr(env, 'WB_NOTIFY_DEBUG_LOG') || path.join(os.tmpdir(), 'workbuddy-voice.log'),
    stateDir: envStr(env, 'WB_VOICE_STATE_DIR') || os.tmpdir(),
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

/** 密钥解析：WB_NOTIFY_KEY → WB_NOTIFY_KEY_FILE → 中台自家配置（与 notify.mjs 一致）。 */
export function resolveKey(env = process.env) {
  const direct = envStr(env, 'WB_NOTIFY_KEY')
  if (direct !== '') return direct
  const candidates = [envStr(env, 'WB_NOTIFY_KEY_FILE'), SIBLING_KEY_FILE].filter((f) => f !== '')
  for (const file of candidates) {
    const key = readAuthKey(file)
    if (key !== '') return key
  }
  return ''
}

/** 调试日志：默认关闭；WB_NOTIFY_DEBUG=1 时写 %TEMP%\workbuddy-voice.log（只打摘要，不打密钥）。 */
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

function errorText(error) {
  return error?.message ?? String(error)
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 写 JSON 文件（临时文件 + rename，避免读到半截）。 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value))
    fs.renameSync(tmp, file)
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // 忽略
    }
  }
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function removeFile(file) {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // 忽略
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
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

/**
 * 建一个语音任务桥接器。
 * @param {object} options
 * @param {ReturnType<typeof readConfig>} options.config
 * @param {ReturnType<typeof createLogger>} options.log
 * @param {() => string} [options.keyResolver] 每次取任务前现取密钥（可热更新）
 * @param {(task: object, ctx: { budgetMs: number, signal: AbortSignal }) => Promise<{ok: boolean, text?: string, error?: string}>} options.execute
 */
export function createBridge({ config, log, keyResolver = () => resolveKey(), execute }) {
  const nextUrl = new URL('/api/voice-task/next', config.origin)
  nextUrl.searchParams.set('source', SOURCE)
  nextUrl.searchParams.set('wait', String(config.waitSeconds))
  const replyUrl = new URL('/api/voice-task/reply', config.origin)

  const controller = new AbortController()
  let stopped = false
  let warnedNoKey = false
  let lastProblem = ''

  /** 回传最终回答；失败只记一行日志，不重试已取到的任务。 */
  async function postReply(taskId, result) {
    const tag = `任务 ${taskId.slice(0, 8)}`
    const key = keyResolver()
    if (key === '') {
      log.warn(`${tag} 回传跳过：找不到 X-Notify-Key`)
      return
    }
    let payload
    if (result?.ok) {
      const text = String(result.text ?? '').trim().slice(0, 4000)
      payload = text === ''
        ? { id: taskId, ok: false, error: 'WorkBuddy 没有给出文本回答' }
        : { id: taskId, ok: true, text }
    } else {
      const error = String(result?.error ?? '').trim().slice(0, 300) || '语音任务未完成'
      payload = { id: taskId, ok: false, error }
    }
    try {
      const res = await requestJson(replyUrl, {
        method: 'POST',
        headers: { 'X-Notify-Key': key },
        body: payload,
        timeoutMs: config.replyTimeoutMs,
      })
      if (res.status === 200 && res.body?.ok === true) {
        log.info(`${tag} 已回传（ok=${payload.ok}${payload.ok ? `，${payload.text.length} 字` : `，${payload.error}`}）`)
      } else if (res.status === 404) {
        log.warn(`${tag} 回传 404（任务不存在或已过期，多半是中台已超时放过），不重试`)
      } else {
        log.warn(`${tag} 回传失败（HTTP ${res.status}）：${res.body?.error ?? res.raw ?? ''}`)
      }
    } catch (error) {
      log.warn(`${tag} 回传失败（不重试）：${errorText(error)}`)
    }
  }

  /** 执行一条已取到的任务并回传。 */
  async function runTask(task) {
    const id = task.id
    const tag = `任务 ${id.slice(0, 8)}`
    const startedAt = Date.now()
    const createdMs = Number(task.created_ms)
    const elapsed = Number.isFinite(createdMs) && createdMs > 0 ? Math.max(0, Date.now() - createdMs) : 0
    const budgetMs = Math.max(1000, config.budgetMs - elapsed)
    log.info(`${tag} 已取到（${task.text.length} 字），开始执行（预算 ${Math.round(budgetMs / 1000)}s）`)

    let result
    try {
      result = await execute(task, { budgetMs, signal: controller.signal })
    } catch (error) {
      log.warn(`${tag} 执行异常：${errorText(error)}`)
      result = { ok: false, error: '语音任务执行失败' }
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    if (result?.ok) log.info(`${tag} 完成（${seconds}s，${String(result.text ?? '').trim().length} 字）`)
    else log.warn(`${tag} 结束（${seconds}s）：${result?.error ?? '未完成'}`)
    if (!stopped) await postReply(id, result)
  }

  /** 轮询循环：空闲才取；失败按 2s → 4s → 5s 上限退避；成功一次即重置。 */
  async function loop() {
    let backoffMs = 2000
    while (!stopped) {
      const key = keyResolver()
      if (key === '') {
        if (!warnedNoKey) {
          warnedNoKey = true
          log.warn('找不到 X-Notify-Key：语音任务暂不拉取（设 WB_NOTIFY_KEY / WB_NOTIFY_KEY_FILE，或确认中台 data/.config.yaml 里有 server.auth_key）')
        }
        await sleep(5000, controller.signal)
        continue
      }
      let problem = ''
      const startedAt = Date.now()
      try {
        const res = await requestJson(nextUrl, {
          headers: { 'X-Notify-Key': key },
          timeoutMs: config.waitSeconds * 1000 + 10_000,
          signal: controller.signal,
        })
        if (stopped) break
        if (res.status === 200 && res.body?.ok === true) {
          if (lastProblem !== '') {
            lastProblem = ''
            log.info('中台语音任务接口已恢复，继续轮询')
          }
          backoffMs = 2000
          const task = res.body.task
          if (task !== null && task !== undefined) {
            if (typeof task.id === 'string' && task.id !== ''
              && typeof task.text === 'string' && task.text.trim() !== '') {
              await runTask(task)
            } else {
              log.warn('忽略格式异常的语音任务（缺 id 或 text）')
            }
          } else if (Date.now() - startedAt < 1000) {
            // 有任务在途时中台会立即返回 task:null；稍歇一下，避免空转刷请求。
            await sleep(config.pollMinGapMs, controller.signal)
          }
          continue
        }
        if (res.status === 401) problem = '取语音任务被拒（HTTP 401）：X-Notify-Key 不对'
        else if (res.status === 404) problem = '取语音任务失败（HTTP 404）：中台可能还是旧代码，没有 /api/voice-task/next'
        else if (res.status === 503) problem = `取语音任务失败（HTTP 503）：${res.body?.error ?? '中台 server.auth_key 未配置'}`
        else problem = `取语音任务失败（HTTP ${res.status}）：${res.body?.error ?? res.raw ?? ''}`.trim()
      } catch (error) {
        if (stopped) break
        problem = `中台不可达（${errorText(error)}），退避重试`
      }
      if (stopped) break
      if (problem !== lastProblem) {
        lastProblem = problem
        log.warn(problem)
      }
      await sleep(backoffMs, controller.signal)
      backoffMs = Math.min(backoffMs * 2, 5000)
    }
  }

  /** 取一次任务（wait 按配置），有就执行。返回 {task:boolean}，测试/--once 用。 */
  async function pollOnce() {
    const key = keyResolver()
    if (key === '') throw new Error('找不到 X-Notify-Key')
    const res = await requestJson(nextUrl, {
      headers: { 'X-Notify-Key': key },
      timeoutMs: config.waitSeconds * 1000 + 10_000,
      signal: controller.signal,
    })
    if (res.status !== 200 || res.body?.ok !== true) {
      const detail = res.body?.error ?? res.raw ?? ''
      throw new Error(`HTTP ${res.status}${detail ? `：${detail}` : ''}`)
    }
    const task = res.body.task
    if (task === null || task === undefined) return { task: false }
    if (typeof task.id !== 'string' || task.id === '' || typeof task.text !== 'string') {
      throw new Error('任务格式异常（缺 id 或 text）')
    }
    await runTask(task)
    return { task: true }
  }

  return {
    nextUrl,
    replyUrl,
    loop,
    pollOnce,
    stop() {
      if (stopped) return
      stopped = true
      controller.abort()
    },
    get stopped() {
      return stopped
    },
  }
}

/**
 * 默认执行器：通过临时文件信箱把任务交给 WorkBuddy 内的插件模块（hooks/index.js）。
 * 等结果文件出现（或超时 / 插件心跳消失）。
 */
export function createFileExecutor({ config, log }) {
  const stateDir = config.stateDir
  const taskFile = path.join(stateDir, TASK_FILE)
  const resultFile = path.join(stateDir, RESULT_FILE)
  const heartbeatFile = path.join(stateDir, HEARTBEAT_FILE)

  /** 心跳状态：fresh 正常 · inactive 会话已结束（at=0）· missing/stale 无心跳或失联。 */
  function heartbeatState() {
    const hb = readJson(heartbeatFile)
    if (!hb) return 'missing'
    const at = Number(hb.at)
    if (!Number.isFinite(at) || at <= 0) return 'inactive'
    return Date.now() - at <= config.heartbeatMaxAgeMs ? 'fresh' : 'stale'
  }

  function heartbeatFresh() {
    return heartbeatState() === 'fresh'
  }

  function heartbeatError(state) {
    return state === 'inactive'
      ? 'WorkBuddy 没有活跃会话，请先在 WorkBuddy 里说句话'
      : 'WorkBuddy 没开着或未加载语音插件'
  }

  return async function execute(task, { budgetMs, signal }) {
    const hbState = heartbeatState()
    if (hbState !== 'fresh') {
      const error = heartbeatError(hbState)
      log.warn(`WorkBuddy 插件模块心跳不可用（${hbState}）：${error}`)
      return { ok: false, error }
    }
    removeFile(resultFile)
    writeJsonAtomic(taskFile, {
      id: task.id,
      text: task.text,
      title: voiceTitle(task.text),
      createdAt: Date.now(),
      deadlineAt: Date.now() + budgetMs,
      autoApprove: config.autoApprove,
    })
    const deadlineAt = Date.now() + budgetMs
    let lastHeartbeat = Date.now()
    try {
      while (!signal.aborted) {
        const result = readJson(resultFile)
        if (result && result.id === task.id) {
          removeFile(resultFile)
          return {
            ok: result.ok === true,
            text: typeof result.text === 'string' ? result.text : '',
            error: typeof result.error === 'string' ? result.error : '',
          }
        }
        if (heartbeatFresh()) {
          lastHeartbeat = Date.now()
        } else if (Date.now() - lastHeartbeat > config.heartbeatMaxAgeMs) {
          const st = heartbeatState()
          if (st === 'inactive') {
            log.warn('等待执行期间 WorkBuddy 语音会话已结束/被中断（插件巡检已随 session.end 停止）')
            return { ok: false, error: 'WorkBuddy 会话中途结束或被中断' }
          }
          log.warn('等待执行期间 WorkBuddy 插件心跳消失（WorkBuddy 被关掉或插件被卸载）')
          return { ok: false, error: 'WorkBuddy 中途关闭了' }
        }
        if (Date.now() >= deadlineAt) {
          log.warn('等待 WorkBuddy 执行超时')
          return { ok: false, error: '超时' }
        }
        await sleep(100, signal)
      }
      return { ok: false, error: '插件已停用' }
    } finally {
      const pending = readJson(taskFile)
      if (pending && pending.id === task.id) removeFile(taskFile)
    }
  }
}

/** 单实例锁：同一台机器只留一个常驻桥进程。 */
function acquireLock(stateDir) {
  const file = path.join(stateDir, LOCK_FILE)
  const current = readJson(file)
  if (current && Number.isFinite(Number(current.pid)) && pidAlive(Number(current.pid))) {
    const at = Number(current.at)
    if (Number.isFinite(at) && Date.now() - at < 60_000) return { ok: false, pid: Number(current.pid), file }
  }
  writeJsonAtomic(file, { pid: process.pid, at: Date.now() })
  return { ok: true, pid: process.pid, file }
}

function refreshLock(file) {
  writeJsonAtomic(file, { pid: process.pid, at: Date.now() })
}

function releaseLock(file) {
  const current = readJson(file)
  if (current && Number(current.pid) === process.pid) removeFile(file)
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name) => argv.includes(name)
  const config = readConfig()
  const log = createLogger(config)

  if (flag('--help') || flag('-h')) {
    process.stdout.write('用法：node voice-bridge.mjs [--check|--once|--stop]（缺省常驻轮询）\n')
    return
  }

  if (flag('--stop')) {
    const file = path.join(config.stateDir, LOCK_FILE)
    const current = readJson(file)
    if (!current || !pidAlive(Number(current.pid))) {
      process.stdout.write('没有正在运行的语音桥进程\n')
      removeFile(file)
      return
    }
    try {
      process.kill(Number(current.pid))
      process.stdout.write(`已停止语音桥进程 pid=${current.pid}\n`)
    } catch (error) {
      process.stdout.write(`停止失败：${errorText(error)}\n`)
    }
    removeFile(file)
    return
  }

  if (!config.enabled) {
    process.stdout.write('语音呼名已关闭（WB_VOICE_ENABLED=0），不启动\n')
    return
  }

  const key = resolveKey()
  const bridge = createBridge({ config, log, execute: createFileExecutor({ config, log }) })

  if (flag('--check')) {
    const lines = [
      `${TAG} 配置自检`,
      `  中台 origin : ${config.origin}`,
      `  取任务      : ${bridge.nextUrl.pathname}${bridge.nextUrl.search}`,
      `  密钥        : ${key === '' ? '未找到（401 风险）' : `已找到（${key.length} 位）`}`,
      `  等待/预算   : ${config.waitSeconds}s / ${config.budgetMs}ms`,
      `  autoApprove : ${config.autoApprove ? '开' : '关'}`,
      `  状态目录    : ${config.stateDir}`,
      `  调试日志    : ${config.debug ? config.debugLog : '关（WB_NOTIFY_DEBUG=1 打开）'}`,
    ]
    process.stdout.write(`${lines.join('\n')}\n`)
    if (key === '') return
    // 自检绝不能碰真正的 source：带 wait=0 的 /next 请求如果带真实 source 会把待取任务 claim 走
    // （muse 评审 Major：--check 吞任务）。用一个合成 source 探测接口是否在、鉴权是否通。
    const probe = new URL('/api/voice-task/next', config.origin)
    probe.searchParams.set('source', 'voice-bridge-check-probe')
    probe.searchParams.set('wait', '0')
    try {
      const res = await requestJson(probe, { headers: { 'X-Notify-Key': key }, timeoutMs: 5000 })
      const detail = res.status === 200 && res.body?.ok === true
        ? 'HTTP 200（鉴权通，未触碰 workbuddy 队列）'
        : (res.body?.error ?? res.raw ?? '')
      process.stdout.write(`  取任务探测  : HTTP ${res.status} ${detail}\n`)
      if (res.status === 404) process.stdout.write('  提示        : 中台可能还是旧代码，没有 /api/voice-task/next\n')
    } catch (error) {
      process.stdout.write(`  取任务探测  : 失败（${errorText(error)}）——中台没起？\n`)
    }
    return
  }

  if (flag('--once')) {
    // 没有锁的 --once 会和常驻桥同时 GET /next，抢走对方的任务（muse 评审 Major）：同样取单实例锁。
    const onceLock = acquireLock(config.stateDir)
    if (!onceLock.ok) {
      process.stdout.write(`${TAG} 已有实例在跑（pid=${onceLock.pid}），--once 不并发取任务\n`)
      process.exitCode = 1
      return
    }
    try {
      const result = await bridge.pollOnce()
      process.stdout.write(result.task ? `${TAG} 取到一条任务并已处理\n` : `${TAG} 当前没有语音任务\n`)
    } finally {
      bridge.stop()
      releaseLock(onceLock.file)
    }
    return
  }

  const lock = acquireLock(config.stateDir)
  if (!lock.ok) {
    process.stdout.write(`${TAG} 已有常驻实例在跑（pid=${lock.pid}），本次退出\n`)
    return
  }
  const lockTimer = setInterval(() => refreshLock(lock.file), 15_000)
  lockTimer.unref?.()

  const stop = () => {
    bridge.stop()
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

  log.info(`轮询就绪：${config.origin}/api/voice-task/next（source=${SOURCE}，wait=${config.waitSeconds}s，autoApprove=${config.autoApprove ? '开' : '关'}）`)
  try {
    await bridge.loop()
  } finally {
    stop()
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') return false
  try {
    return path.resolve(entry).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().catch((error) => {
    const config = readConfig()
    createLogger(config).warn(`未捕获异常：${error?.stack ?? String(error)}`)
    process.stderr.write(`${TAG} 启动失败：${errorText(error)}\n`)
    process.exit(1)
  })
}
