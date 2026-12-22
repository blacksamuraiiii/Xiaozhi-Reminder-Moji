#!/usr/bin/env node
/**
 * Deva → 小智提醒板（agent/Deva 侧接入件 · 核心库）
 *
 * 三个工作事件实时镜像到板子上（出表情脸 + 说一句话）：
 *
 *   需要授权   assistant 块 tool_use.name == ask_user（intent.kind == approval，
 *              且卡未被回答）                                    → silly  「Deva需要你授权」
 *   需要选择   assistant 块 tool_use.name == ask_user（普通提问，且卡未被回答）
 *                                                        → shocked「Deva需要你做出选择」
 *   一轮完成   新增末条 assistant 纯文本（不含 tool_use）且带正文 → excited「Deva任务已完成」
 *
 * 判定只看位点之后的新增消息（classify 第二参数 consumedCount），不按当前状态整体重判；
 * Deva 会把长会话压缩重写（⟦deva:compaction⟧），位点反超长度时由 watcher 重置（R1）。
 *
 * Deva 桌面端没有 hook / 插件挂载点（主进程无 ipcMain 的 hook 通道、无 CLI 自动化入口），
 * 但把所有会话明文落盘到 %USERPROFILE%\.deva\data\chats\sess_*.json。事件判定只能从
 * 这批文件的追加内容观测：watcher.mjs 常驻轮询「文件 mtime + 大小」变化，每轮只解析
 * 变化的文件，按末尾追加的消息块判定三类事件。落盘是断流式汇总（一次回合落一批块），
 * 事件天然按「会话文件变更批次」合并，无需逐块去重；推送仍带 DEDUPE_MS 兜底。
 *
 * 推送走中台 POST /api/notify（X-Notify-Key 鉴权）。中台不在线、密钥缺失、板子离线
 * 一律只写调试日志（默认关闭），绝不影响 Deva；文本与中台 FIXED_NOTIFY_AUDIO
 * 的 key 必须逐字一致，命中预缓存音频零外呼。
 *
 * 手动用法（本文件既被 watcher import，也可单独当 CLI 用）：
 *   node notify.mjs --selftest          推一条测试提醒（验证链路）
 *   node notify.mjs --explain < sess.json   只看这份会话文件会被判成什么，不推送
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 中台日志里用来分辨是哪一路推的。 */
export const SOURCE = 'deva'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 仓库约定：本插件住在 <repo>/agent/Deva/，中台配置在 <repo>/xiaozhi-esp32-moji-server/… */
export const SIBLING_KEY_FILE = path.resolve(
  HERE,
  '../../xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml',
)

/** 同类事件短窗口合并（watcher 重启补扫、多文件同批变更时兜底）。 */
export const DEDUPE_MS = 8000

/** 事件 → 板子表现。文本与中台 FIXED_NOTIFY_AUDIO 里的 key 必须逐字一致。 */
export const EVENTS = {
  approval: { emotion: 'silly', text: 'Deva需要你授权' },
  question: { emotion: 'shocked', text: 'Deva需要你做出选择' },
  done: { emotion: 'excited', text: 'Deva任务已完成' },
}

/** Deva 主目录（与宿主 getDevaHome 同一套：DEVA_HOME 覆盖，缺省 ~/.deva）。 */
export function devaHome() {
  const override = process.env.DEVA_HOME
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return path.join(os.homedir(), '.deva')
}

/** 会话文件目录（宿主 scheduleSave 把每个会话写成 chats/sess_*.json）。 */
export function chatsDir() {
  return path.join(devaHome(), 'data', 'chats')
}

function envStr(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

export { envStr }

function debugEnabled() {
  return envStr('DEVA_NOTIFY_DEBUG') === '1'
}

export const DEBUG_LOG = envStr('DEVA_NOTIFY_DEBUG_LOG')
  || path.join(os.tmpdir(), 'deva-notify.log')

/** 调试尾巴默认关闭；写日志失败不值得传播。 */
export function debug(message) {
  if (!debugEnabled()) return
  try {
    fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${message}\n`)
  } catch {
    // 忽略
  }
}

/** 从中台 data/.config.yaml 里取 server.auth_key（引号可有可无）。 */
export function readAuthKey(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  const match = /^\s*auth_key:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m.exec(text)
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
}

/** 密钥解析：DEVA_NOTIFY_KEY → DEVA_NOTIFY_KEY_FILE → 中台自家配置。 */
export function resolveKey() {
  const direct = envStr('DEVA_NOTIFY_KEY')
  if (direct !== '') return direct
  const candidates = [envStr('DEVA_NOTIFY_KEY_FILE'), SIBLING_KEY_FILE].filter((f) => f !== '')
  for (const file of candidates) {
    const key = readAuthKey(file)
    if (key !== '') return key
  }
  return ''
}

/* ────────────────────────── 事件判定 ────────────────────────── */

/**
 * 从会话 JSON 里取末尾的消息数组。宿主把消息放在 messages 字段；结构变了就返回 null，
 * 判定层会把它当作「看不懂、不推送」。
 */
export function messagesOf(session) {
  if (session === null || typeof session !== 'object') return null
  const messages = session.messages
  return Array.isArray(messages) ? messages : null
}

/**
 * 判断一条消息是否是「用户本人发的」：系统随消息附带的【记忆】【可用技能】等
 * listing 块虽也挂在 user 消息上，但 text 里有固定标注，不算用户的真实输入。
 * content 有两种落盘形态：数组（text 块）与字符串（整条就是用户输入）——同一口径：
 * trim 非空且不以「【」开头。
 */
export function isUserInput(message) {
  if (message?.role !== 'user') return false
  if (typeof message.content === 'string') {
    const text = message.content.trim()
    return text !== '' && !text.startsWith('【')
  }
  if (!Array.isArray(message.content)) return false
  for (const block of message.content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    // 与字符串分支同一口径：trim 非空才算输入，空白块不算。
    const text = block.text.trim()
    if (text !== '' && !text.startsWith('【')) return true
  }
  return false
}

/**
 * 会话里有没有用户本人的输入。
 * 只有真实用户输入的会话才算交互会话（task.prompt 直发的定时回合没有）。
 */
export function hasUserText(session) {
  for (const message of messagesOf(session) ?? []) {
    if (isUserInput(message)) return true
  }
  return false
}

/**
 * 找「从 from 起到最后一条 assistant」的下标；没有 assistant 返回 -1。
 */
function lastAssistantIndex(messages, from = 0) {
  for (let i = Math.max(from, messages.length - 1); i >= from; i -= 1) {
    if (messages[i]?.role === 'assistant') return i
  }
  return -1
}

/** assistant 消息里的 tool_use 名字列表（顺序保留）。 */
export function toolUsesOf(message) {
  const names = []
  if (!Array.isArray(message?.content)) return names
  for (const block of message.content) {
    if (block?.type === 'tool_use' && typeof block.name === 'string') names.push(block.name)
  }
  return names
}

/** assistant 消息里除 listing 外的正文 text 块（工作结论）。 */
function textBlocksOf(message) {
  const texts = []
  if (!Array.isArray(message?.content)) return texts
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('【')) {
      texts.push(block.text)
    }
  }
  return texts
}

/**
 * 把一份会话文件判成 approval / question / done；没有事件就返回 null。
 *
 * 判定范围：只看 `consumedCount`（上次已消费的消息数）之后的**新增**消息——按当前
 * 状态整体重判会把旧状态重放成新事件（用户刚发下一条、本轮未回复时，上一轮的完成
 * 消息仍在尾部，会再推一次 done；审批已答完、助手未回时，ask_user 仍挂在尾部，
 * 会重推 approval）。`--explain` 不传 consumedCount，按全量判定看整份文件。
 *
 * - 定时任务会话：宿主给任务建的会话 id 固定 `task-` 前缀（主进程 validOwner /
 *   sessionId: `task-${id}`），整份跳过——task.prompt 直发进 user 消息，长得和用户输入
 *   一样，hasUserText 拦不住它。
 * - 请求用户决策/澄清：新增消息构成「带卡的 assistant 收尾且卡未被回答」→ approval /
 *   question。ask_user 的 questions[].intent.kind === 'approval' 是需要授权的审批卡；
 *   同一条消息既审批又提问时按宿主询问语义只推 approval（板子只有一张脸，授权更紧要，
 *   question 那张卡由用户在界面一并处理）。审批/提问的答案落盘（user 追加）不是事件。
 * - 一轮完成：新增的末条 assistant 是**纯文本**（该消息不含 tool_use）且带正文。落盘是
 *   断流式的：回合中途的叙述文本必与工具调用混在同一条 assistant 消息里，工具结果
 *   一到就整批重写文件——只有回合真正收尾才会出现纯文本尾条，中间旁白不会误报。
 *   工具失败/被拒后宿主补一条 text 说明，同样算「这一轮结束了」。
 * - 交互过滤：整个会话没有任何真实用户文本 → 跳过（子代理、成员会话不是
 *   「等人在电脑前」的场景）。
 */
export function classify(session, consumedCount = 0) {
  const messages = messagesOf(session)
  if (messages === null || consumedCount >= messages.length) return null
  if (typeof session.id === 'string' && session.id.startsWith('task-')) return null
  if (!hasUserText(session)) return null

  const lastAssistant = lastAssistantIndex(messages, consumedCount)
  if (lastAssistant < 0) return null
  const assistantMessage = messages[lastAssistant]

  const hasAsk = toolUsesOf(assistantMessage).includes('ask_user')
  if (hasAsk) {
    // 新增部分里有没有这张卡之后的真实用户消息：有则答案已落盘，不算「还在等」。
    // listing 型 user 消息（【开头）不是用户的回答，不能把未答的审批卡判成已答。
    const answeredAfter = messages
      .slice(lastAssistant + 1)
      .some((message) => isUserInput(message))
    if (!answeredAfter) {
      if (isApprovalAsk(assistantMessage)) return 'approval'
      return 'question'
    }
    // 已答完继续走：卡所在的消息不再构成事件，继续往下看完成判定。
  }

  const tailText = textBlocksOf(assistantMessage).some((text) => text.trim() !== '')
  if (tailText && toolUsesOf(assistantMessage).length === 0) return 'done'
  return null
}

/** ask_user 调用里是否带需要授权的审批卡（intent.kind == 'approval'）。 */
function isApprovalAsk(message) {
  if (!Array.isArray(message?.content)) return false
  for (const block of message.content) {
    if (block?.type !== 'tool_use' || block.name !== 'ask_user') continue
    const questions = block.input?.questions
    if (!Array.isArray(questions)) continue
    for (const question of questions) {
      if (question?.intent?.kind === 'approval') return true
    }
  }
  return false
}

/** 读一份会话文件（JSON 解析失败返回 null，半截写入由下一轮 mtime 变化重扫）。 */
export function loadSession(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/* ────────────────────────── 推送 ────────────────────────── */

/** 去重状态放临时目录：watcher 重启、--explain 之外的所有入口共用（DEVA_NOTIFY_STATE_FILE 可覆盖，测试用）。 */
function stateFile() {
  const override = envStr('DEVA_NOTIFY_STATE_FILE')
  if (override !== '') return override
  return path.join(os.tmpdir(), 'deva-notify-state.json')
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
export function deduped(kind) {
  const now = Date.now()
  const state = readState()
  const last = Number(state[kind] ?? 0)
  if (Number.isFinite(last) && now - last < DEDUPE_MS) return true
  state[kind] = now
  writeState(state)
  return false
}

/**
 * Fire-and-forget 推送。失败不重试、不补发，避免板子离线时堆一沓过时提醒。
 * watcher 是旁观者，超时短、不阻塞轮询节奏。
 */
export function post(payload, key, timeoutMs) {
  if (envStr('DEVA_NOTIFY_DRY_RUN') === '1') {
    process.stdout.write(`[dry-run] ${JSON.stringify(payload)}\n`)
    return
  }

  const url = envStr('DEVA_NOTIFY_URL') || 'http://127.0.0.1:8003/api/notify'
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

export function push(kind, detail) {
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
      debug('读不到 X-Notify-Key：设 DEVA_NOTIFY_KEY，或确认中台 data/.config.yaml 里有 server.auth_key')
    }
    return
  }
  const payload = {
    text: spec.text,
    emotion: spec.emotion,
    kind: 'speak',
    source: SOURCE,
  }
  const deviceId = envStr('DEVA_NOTIFY_DEVICE_ID')
  if (deviceId !== '') payload.device_id = deviceId
  const timeout = Number(envStr('DEVA_NOTIFY_TIMEOUT_MS') || 1500)
  debug(`推送 ${kind} → ${payload.emotion}「${payload.text}」${detail ? `（${detail}）` : ''}`)
  post(payload, key, Number.isFinite(timeout) && timeout > 0 ? timeout : 1500)
}

/* ────────────────────────── CLI 入口 ────────────────────────── */

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name) => argv.includes(name)

  if (flag('--selftest')) {
    debug(`selftest：url=${envStr('DEVA_NOTIFY_URL') || 'http://127.0.0.1:8003/api/notify'}`)
    push('done', 'selftest')
    // 留时间把请求发出去（推送本身是异步的）。
    await new Promise((resolve) => setTimeout(resolve, 1200))
    process.exit(0)
  }

  // --push <kind>：手动推指定话术（approval/question/done），测试链路用。
  const pushIndex = argv.indexOf('--push')
  if (pushIndex >= 0) {
    const kind = argv[pushIndex + 1]
    if (kind === undefined || EVENTS[kind] === undefined) {
      process.stdout.write(`--push 需要 approval / question / done 之一，收到：${kind ?? '（缺参）'}\n`)
      process.exit(2)
    }
    push(kind, 'manual')
    await new Promise((resolve) => setTimeout(resolve, 1200))
    process.exit(0)
  }

  // 只有显式 --explain 才读 stdin；裸跑（交互运行）直接打印用法退出，不挂起。
  if (!flag('--explain')) {
    process.stdout.write(
      '用法：\n'
      + '  node notify.mjs --selftest            推一条测试提醒（验证链路）\n'
      + '  node notify.mjs --push <kind>         手动推指定话术：approval/question/done\n'
      + '  node notify.mjs --explain < 会话.json  只看这份会话文件会被判成什么，不推送\n',
    )
    process.exit(0)
  }

  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8').trim()
  let session = null
  try {
    session = JSON.parse(text)
  } catch {
    session = null
  }
  const kind = classify(session)
  const detail = describeDetail(session, kind)
  process.stdout.write(`${kind ?? '不推送'}${detail ? `（${detail}）` : ''}\n`)
  process.exit(0)
}

/** 判定依据的一句话摘要，进调试日志与 --explain 输出。 */
export function describeDetail(session, kind) {
  if (kind === null) {
    if (session === null || typeof session !== 'object') return '会话文件不可解析'
    if (messagesOf(session) === null) return '没有 messages 数组'
    if (typeof session.id === 'string' && session.id.startsWith('task-')) return '定时任务会话（task-*）'
    if (!hasUserText(session)) return '本轮无真实用户输入（子代理/成员会话）'
    const messages = messagesOf(session)
    const lastAssistant = lastAssistantIndex(messages)
    if (lastAssistant < 0) return '末尾没有 assistant 消息'
    if (toolUsesOf(messages[lastAssistant]).length > 0) return '回合进行中（尾条带工具调用）'
    return '末条 assistant 无正文'
  }
  const messages = messagesOf(session) ?? []
  const assistantMessage = messages[lastAssistantIndex(messages)]
  if (kind === 'approval') return 'ask_user 带审批卡（intent.kind=approval）'
  if (kind === 'question') return 'ask_user 普通提问（待答）'
  const title = typeof session?.title === 'string' && session.title !== ''
    ? session.title.slice(0, 24)
    : ''
  const text = textBlocksOf(assistantMessage).join(' ').trim().slice(0, 30)
  return title !== '' ? `${title} · ${text}` : text
}

/** 只有作为 CLI 直接执行时才跑 main；被 watcher import 时只导出函数。 */
const invokedDirectly = (() => {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') return false
  try {
    const self = fileURLToPath(import.meta.url)
    return path.resolve(entry).toLowerCase() === path.resolve(self).toLowerCase()
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().catch((error) => {
    debug(`未捕获异常：${error?.stack ?? String(error)}`)
    process.exit(0)
  })
}
