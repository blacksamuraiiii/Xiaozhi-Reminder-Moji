#!/usr/bin/env node
/**
 * WorkBuddy → 小智提醒板（agent/WorkBuddy 侧接入件）
 *
 * 三个工作事件实时镜像到板子上（出表情脸 + 说一句话）：
 *
 *   需要授权   Notification(notification_type=permission_prompt)  → silly  「WorkBuddy 需要你授权」
 *              （另接 PermissionRequest 兜底，同一动作 8 秒内只推一次）
 *   需要选择   PreToolUse(tool_name=AskUserQuestion)             → shocked「WorkBuddy 需要你做出选择」
 *   一轮完成   Stop(stop_hook_active=false)                      → excited「WorkBuddy 任务已完成」
 *
 * 推送走中台 POST /api/notify（X-Notify-Key 鉴权）。中台不在线、密钥缺失、板子离线
 * 一律只写调试日志（默认关闭），绝不阻塞也不改变 WorkBuddy 的行为：
 * 本脚本永远 exit 0、不往 stdout 写任何东西。
 *
 * 手动用法：
 *   node notify.mjs --selftest          推一条测试提醒（验证链路）
 *   node notify.mjs --explain           < event.json  只看判定结果，不推送
 *   echo '{...}' | node notify.mjs --debug  从 stdin 读 hook payload 并推送，同时打印判定
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 中台日志里用来分辨是哪一路推的。 */
const SOURCE = 'workbuddy'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 仓库约定：本插件住在 <repo>/agent/WorkBuddy/，中台配置在 <repo>/xiaozhi-esp32-moji-server/… */
const SIBLING_KEY_FILE = path.resolve(
  HERE,
  '../../xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml',
)

/** 同一次「需要授权」会同时冒出 Notification 与 PermissionRequest，短窗口内合并。 */
const DEDUPE_MS = 8000

/** 事件 → 板子表现。文本与中台 FIXED_NOTIFY_AUDIO 里的 key 必须逐字一致。 */
const EVENTS = {
  approval: { emotion: 'silly', text: 'WorkBuddy 需要你授权' },
  question: { emotion: 'shocked', text: 'WorkBuddy 需要你做出选择' },
  done: { emotion: 'excited', text: 'WorkBuddy 任务已完成' },
}

function envStr(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function debugEnabled() {
  return envStr('WB_NOTIFY_DEBUG') === '1'
}

const DEBUG_LOG = envStr('WB_NOTIFY_DEBUG_LOG')
  || path.join(os.tmpdir(), 'workbuddy-notify.log')

/** 调试尾巴默认关闭；写日志失败不值得传播。 */
function debug(message) {
  if (!debugEnabled()) return
  try {
    fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${message}\n`)
  } catch {
    // 忽略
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
  const value = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
  return value
}

/** 密钥解析：WB_NOTIFY_KEY → WB_NOTIFY_KEY_FILE → 中台自家配置。 */
function resolveKey() {
  const direct = envStr('WB_NOTIFY_KEY')
  if (direct !== '') return direct
  const candidates = [envStr('WB_NOTIFY_KEY_FILE'), SIBLING_KEY_FILE].filter((f) => f !== '')
  for (const file of candidates) {
    const key = readAuthKey(file)
    if (key !== '') return key
  }
  return ''
}

/**
 * 把 hook payload 判成 approval / question / done；不认识就返回 null。
 * 只认这三条口径，其它事件（子代理、工具失败、会话起止…）一律不惊动板子。
 */
export function classify(payload) {
  if (payload === null || typeof payload !== 'object') return null
  const event = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : ''

  switch (event) {
    case 'Notification':
      // 只有「真的要弹审批框」才有这个 type；idle_prompt / auth_success 不算授权。
      return payload.notification_type === 'permission_prompt' ? 'approval' : null
    case 'PermissionRequest':
      // 语义上也是「要授权」，但在 auto 模式下审批钩子可能先于自动审批触发；
      // 靠 DEDUPE_MS 与上面的 Notification 合并，避免同一动作喊两遍。
      return 'approval'
    case 'PreToolUse':
      return payload.tool_name === 'AskUserQuestion' ? 'question' : null
    case 'Stop':
      // stop_hook_active=true 表示这一停是 Stop 钩子自己续跑触发的，别循环播报。
      return payload.stop_hook_active === true ? null : 'done'
    default:
      return null
  }
}

/** 一句话描述判定依据，只进调试日志。 */
function describe(payload, kind, detail) {
  const event = payload?.hook_event_name
  const tool = typeof payload?.tool_name === 'string' && payload.tool_name !== '' ? ` ${payload.tool_name}` : ''
  const note = detail === undefined ? '' : `（${detail}）`
  return `${event}${tool} → ${kind ?? '不推送'}${note}`
}

function questionsSummary(payload) {
  const list = payload?.tool_input?.questions
  if (!Array.isArray(list) || list.length === 0) return undefined
  const head = typeof list[0]?.question === 'string' ? list[0].question.slice(0, 30) : ''
  return list.length > 1 ? `${head} 等 ${list.length} 问` : head
}

/** 去重状态放临时目录：hook 进程是短命的，必须落盘。 */
function stateFile() {
  return path.join(os.tmpdir(), 'workbuddy-notify-state.json')
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeState(state) {
  try {
    fs.writeFileSync(stateFile(), JSON.stringify(state))
  } catch {
    // 忽略
  }
}

/** 同一个 kind 在 DEDUPE_MS 内只推一次；返回是否被合并掉。 */
function deduped(kind) {
  const now = Date.now()
  const state = readState()
  const last = Number(state[kind] ?? 0)
  if (Number.isFinite(last) && now - last < DEDUPE_MS) return true
  state[kind] = now
  writeState(state)
  return false
}

/** 读 stdin（hook 以 JSON 一整块喂进来）。 */
async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    debug(`stdin 不是合法 JSON：${text.slice(0, 200)}`)
    return null
  }
}

/**
 * Fire-and-forget 推送。失败不重试、不补发，避免板子离线时堆一沓过时提醒。
 * 超时压得很短：hook 是同步等待的，绝不能拖慢 WorkBuddy。
 */
function post(payload, key, timeoutMs) {
  if (envStr('WB_NOTIFY_DRY_RUN') === '1') {
    process.stdout.write(`[dry-run] ${JSON.stringify(payload)}\n`)
    return
  }

  const url = envStr('WB_NOTIFY_URL') || 'http://127.0.0.1:8003/api/notify'
  let target
  try {
    target = new URL(url)
  } catch {
    debug(`url 不合法：${url}`)
    return
  }
  const lib = target.protocol === 'https:' ? https : http
  const body = JSON.stringify(payload)

  try {
    const request = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Notify-Key': key,
      },
    }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        if (text.length < 300) text += chunk
      })
      response.on('end', () => {
        const status = response.statusCode ?? 0
        debug(`HTTP ${status} ${text.trim()}`
          + `${status >= 200 && status < 300 ? '' : '（中台拒绝，检查 X-Notify-Key / 设备是否在线）'}`)
      })
    })
    request.on('timeout', () => request.destroy(new Error(`超时 ${timeoutMs}ms`)))
    request.on('error', (error) => debug(`推送失败：${error?.message ?? String(error)}`))
    request.end(body)
  } catch (error) {
    debug(`推送异常：${error?.message ?? String(error)}`)
  }
}

/** 一个事件一次推送；缺密钥只吵一次（同一进程内）。 */
let warnedNoKey = false

function push(kind, detail) {
  const spec = EVENTS[kind]
  if (spec === undefined) return
  if (deduped(kind)) {
    debug(`${kind} 在 ${DEDUPE_MS}ms 内重复，合并（${detail ?? ''}）`)
    return
  }
  const key = resolveKey()
  if (key === '') {
    if (!warnedNoKey) {
      warnedNoKey = true
      debug('读不到 X-Notify-Key：设 WB_NOTIFY_KEY，或确认中台 data/.config.yaml 里有 server.auth_key')
    }
    return
  }
  const payload = {
    text: spec.text,
    emotion: spec.emotion,
    kind: 'speak',
    source: SOURCE,
  }
  const deviceId = envStr('WB_NOTIFY_DEVICE_ID')
  if (deviceId !== '') payload.device_id = deviceId
  const timeout = Number(envStr('WB_NOTIFY_TIMEOUT_MS') || 1500)
  debug(`推送 ${kind} → ${payload.emotion}「${payload.text}」`)
  post(payload, key, Number.isFinite(timeout) && timeout > 0 ? timeout : 1500)
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name) => argv.includes(name)

  if (flag('--selftest')) {
    debug(`selftest：url=${envStr('WB_NOTIFY_URL') || 'http://127.0.0.1:8003/api/notify'}`)
    push('done', 'selftest')
    // 留时间把请求发出去（推送本身是异步的）。
    await new Promise((resolve) => setTimeout(resolve, 1200))
    process.exit(0)
  }

  const payload = await readStdin()
  const kind = classify(payload)
  const detail = kind === 'question' ? questionsSummary(payload) : (payload?.tool_name ?? undefined)

  if (flag('--explain')) {
    process.stdout.write(`${describe(payload, kind, detail)}\n`)
    process.exit(0)
  }

  debug(describe(payload, kind, detail))
  if (kind !== null) push(kind, detail)

  // 给请求一点时间出网，又不至于拖住 WorkBuddy；请求本身有 1.5 s 超时。
  if (kind !== null) await new Promise((resolve) => setTimeout(resolve, 300))
  process.exit(0)
}

main().catch((error) => {
  debug(`未捕获异常：${error?.stack ?? String(error)}`)
  process.exit(0)
})
