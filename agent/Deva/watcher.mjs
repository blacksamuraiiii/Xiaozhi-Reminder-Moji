#!/usr/bin/env node
/**
 * Deva → 小智提醒板（agent/Deva 侧接入件 · 常驻 watcher）
 *
 * Deva 桌面端没有 hook / 插件挂载点，事件判定从会话落盘观测：
 * 宿主每次回合落盘都整写 %USERPROFILE%\.deva\data\chats\sess_*.json。本进程轮询
 * 这批文件的「mtime + 大小」，变化的才重新解析；判定只看**上次消费位点之后的新增
 * 消息**（classify 的 consumedCount 参数），不按当前状态整体重判——否则旧状态会被
 * 重放成新事件（上一轮的完成消息挂在尾部时，任何文件变更都再推一次 done）。
 *
 *   node watcher.mjs            常驻轮询（默认；单实例锁）
 *   node watcher.mjs --check    只验证配置与会话目录，不驻留
 *
 * 推送面：
 * - done：新增消息构成「纯文本收尾」（尾条 assistant 无 tool_use 且带正文），每轮一次。
 * - approval / question：新增消息构成「带卡 assistant 收尾且卡未被回答」，一次。
 *   答案落盘（user 追加）不是事件；同一事件位点只推一次（位点前移）。
 *
 * 环境变量（全都有缺省，详见 README）：
 *   DEVA_NOTIFY_POLL_MS      轮询间隔（默认 800）
 *   DEVA_NOTIFY_BACKFILL     1 = 启动时对既有会话补扫一轮（默认只扫新增量）
 *   DEVA_NOTIFY_DEBUG        1 = 调试日志；DEVA_NOTIFY_DEBUG_LOG 覆盖日志路径
 *   DEVA_NOTIFY_DRY_RUN      1 = 只打印 payload 不发请求
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  chatsDir,
  classify,
  debug,
  describeDetail,
  loadSession,
  messagesOf,
  push,
} from './notify.mjs'
import { isVoiceSession } from './voice-sessions.mjs'

const TAG = '[xiaozhi-notify]'

/** 单实例锁文件与新鲜度：超时没刷新视为上一个 watcher 已死，可接管（DEVA_NOTIFY_LOCK_FILE 可覆盖，测试用）。 */
const LOCK_FILE = process.env.DEVA_NOTIFY_LOCK_FILE?.trim() || path.join(os.tmpdir(), 'deva-notify-watcher.lock')
const LOCK_STALE_MS = 30_000

function envInt(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function envFlag(name) {
  return process.env[name] === '1'
}

/* ────────────────────────── 单实例锁 ────────────────────────── */

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 获取单实例锁：独占创建（wx）优先，成功即拿到；失败说明文件已存在——复核是否新鲜，
 * 新鲜（别人活着）就退出，陈锁才覆盖接管并写后复核。
 */
function acquireLock() {
  const existing = readLock()
  if (existing && Date.now() - Number(existing.at ?? 0) < LOCK_STALE_MS) {
    return { ok: false, pid: existing.pid }
  }
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' })
    return { ok: true, file: LOCK_FILE }
  } catch {
    // 已存在：上面查过 staleness，这里可能刚好被并发实例抢先——复核一次。
  }
  const now = readLock()
  if (now && Date.now() - Number(now.at ?? 0) < LOCK_STALE_MS && now.pid !== process.pid) {
    return { ok: false, pid: now.pid }
  }
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }))
    const check = readLock()
    if (check?.pid === process.pid) return { ok: true, file: LOCK_FILE }
  } catch {
    // 写不进去：放弃本轮
  }
  return { ok: false, pid: readLock()?.pid }
}

function refreshLock(file) {
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }))
  } catch {
    // 忽略：下一轮再刷
  }
}

function releaseLock(file) {
  try {
    const lock = readLock()
    if (lock?.pid === process.pid) fs.rmSync(file, { force: true })
  } catch {
    // 忽略
  }
}

/* ────────────────────────── 目录扫描与判定 ────────────────────────── */

/**
 * 每份会话文件的跟踪状态（watcher 内存，重启归零、重启不补播旧提醒）：
 *   stamp           mtime|size 快照（变更检测：变了才重新解析）
 *   consumed        已消费的消息数（增量判定位点，classify 的第二参数）
 *   baselinePending 启动基线期没解析成功：首次成功解析只补记基线、不推送
 */
const sessions = new Map()

/** 扫一遍会话目录，返回变化的文件及其「处理前」快照。 */
function changedSessions() {
  const dir = chatsDir()
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const seen = new Set()
  const changed = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const file = path.join(dir, entry.name)
    seen.add(file)
    let stats
    try {
      stats = fs.statSync(file)
    } catch {
      continue
    }
    // 处理前先记快照：解析/推送期间文件再变也不会丢那次变更（mtime 再变下轮照扫）。
    const stamp = `${stats.mtimeMs}|${stats.size}`
    if (sessions.get(file)?.stamp !== stamp) {
      sessions.set(file, {
        ...(sessions.get(file) ?? { consumed: 0, baselinePending: false }),
        stamp,
      })
      changed.push(file)
    }
  }
  // 文件被删：清掉状态，避免无界增长。
  for (const file of sessions.keys()) {
    if (!seen.has(file)) sessions.delete(file)
  }
  return changed
}

/**
 * 判定并推送一份变化的会话文件。位点语义：
 * - 有事件（done/approval/question）：推一次，位点直接吃到「这条事件消息之后」——
 *   done 吃到末条 assistant 后，approval/question 吃到该 assistant 后（答案落盘时
 *   文件变更、位点已越过卡，不会重推）。
 * - 无事件（回合进行中/过滤/不可判定）：位点不动，等下一批新增再判。
 * 文件又变了（位点之后还有新增）时下轮自然再判，不会漏。
 */
function processSession(file) {
  const state = sessions.get(file)
  if (state === undefined) return false

  // 语音轮次静默（计划书 §4.3）：语音任务会话不推三事件，位点持续消费到当前末尾。
  // voice-bridge 收尾时等落盘写完（archive + 1.6s ≥ 两个轮询间隔）才解除标记，旧轮次
  // 不会重放成 done；进程被杀残留的标记按 5 分钟 TTL 自然失效。
  if (isVoiceSession(path.basename(file, '.json'))) {
    const session = loadSession(file)
    const messages = session === null ? null : messagesOf(session)
    if (Array.isArray(messages) && messages.length > state.consumed) {
      state.consumed = messages.length
    }
    debug(`${path.basename(file)} → 语音任务会话，静默（位点 ${state.consumed}）`)
    return true
  }

  const session = loadSession(file)
  if (session === null) {
    debug(`会话文件暂不可解析（可能写入中），下轮重扫：${path.basename(file)}`)
    return false
  }
  const messages = messagesOf(session) ?? []

  // 会话压缩（宿主把长会话重写成「⟦deva:compaction⟧ 摘要 + 近期消息」）会让消息数骤减、
  // 位点反超长度——这时旧位点没有意义，重置到当前末尾、不推送（压缩摘要不是新事件），
  // 压缩后的首个事件按新位点正常判定。不能等长度涨回旧值自然恢复，那会整段漏推。
  if (state.consumed > messages.length) {
    debug(`${path.basename(file)} → 检测到会话压缩（位点 ${state.consumed} > ${messages.length}），位点重置、不推送`)
    state.consumed = messages.length
    if (!state.baselinePending) return true
  }

  // 启动基线期没解析成功的文件（宿主正在写）：首次成功解析时补记基线、不推送——
  // 否则整段历史会被当成新增，旧回合的收尾被重放成 done。BACKFILL 例外：按 0 判定。
  if (state.baselinePending) {
    state.baselinePending = false
    if (!envFlag('DEVA_NOTIFY_BACKFILL')) {
      state.consumed = messages.length
      debug(`${path.basename(file)} → 基线补记 ${messages.length} 条（不推送）`)
      return true
    }
    state.consumed = 0
  }

  const fresh = state.consumed
  if (fresh >= messages.length) return true
  const kind = classify(session, fresh)
  if (kind === null) {
    debug(`${path.basename(file)} → 不推送（新增 ${messages.length - fresh} 条，无事件）`)
    return true
  }
  const detail = describeDetail(session, kind)
  push(kind, detail)
  if (!envFlag('DEVA_NOTIFY_DRY_RUN')) {
    process.stdout.write(`${TAG} ${kind} ${detail}\n`)
  }
  // 位点吃到事件消息之后：同一事件只消费一次；这之后的新增（答案、下一轮）再判。
  let consumed = fresh
  for (let i = messages.length - 1; i >= fresh; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      consumed = i + 1
      break
    }
  }
  state.consumed = consumed
  return true
}

function scanOnce() {
  for (const file of changedSessions()) {
    // 解析失败时位点不动（不消费），写入完成后下一轮重扫。
    processSession(file)
  }
}

/* ────────────────────────── 启动 ────────────────────────── */

function main() {
  const argv = process.argv.slice(2)

  const dir = chatsDir()
  if (argv.includes('--check')) {
    const keyHint = process.env.DEVA_NOTIFY_KEY || process.env.DEVA_NOTIFY_KEY_FILE
      ? '（环境变量指定）'
      : '（默认取中台 data/.config.yaml）'
    process.stdout.write(
      `${TAG} 会话目录：${dir}（${fs.existsSync(dir) ? '存在' : '不存在'}）\n`
      + `${TAG} 密钥：${keyHint}\n`
      + `${TAG} 推送目标：${process.env.DEVA_NOTIFY_URL || 'http://127.0.0.1:8003/api/notify'}\n`,
    )
    process.exit(0)
  }

  const lock = acquireLock()
  if (!lock.ok) {
    process.stdout.write(`${TAG} 已有 watcher 在跑（pid=${lock.pid}），本次退出\n`)
    process.exit(0)
  }
  const lockTimer = setInterval(() => refreshLock(lock.file), 15_000)
  lockTimer.unref?.()

  // 启动基线：现有会话的位点直接记到文件末尾（重启不补播旧提醒），并记快照。
  // 此刻解析失败的文件标 baselinePending，首次成功解析时补记基线、不推送。
  for (const file of changedSessions()) {
    const state = sessions.get(file)
    const session = loadSession(file)
    if (session === null) {
      state.baselinePending = true
      continue
    }
    const messages = messagesOf(session)
    state.consumed = Array.isArray(messages) ? messages.length : 0
  }
  process.stdout.write(
    `${TAG} 轮询就绪：${dir}（间隔 ${envInt('DEVA_NOTIFY_POLL_MS', 800)}ms，`
    + `基线 ${sessions.size} 份${envFlag('DEVA_NOTIFY_BACKFILL') ? '，已补扫' : ''}）\n`,
  )

  // BACKFILL=1：把基线期解析失败的文件按位点 0 重判一轮（会推历史事件，仅排查用）。
  // 正常解析过的已在上面推完位点；这里只处理 baselinePending 的尾巴。
  if (envFlag('DEVA_NOTIFY_BACKFILL')) {
    for (const file of changedSessions()) {
      const state = sessions.get(file)
      if (state?.baselinePending) {
        state.baselinePending = false
        state.consumed = 0
        processSession(file)
      }
    }
  }

  const tick = () => {
    try {
      scanOnce()
    } catch (error) {
      debug(`轮询异常：${error?.stack ?? String(error)}`)
    }
  }
  const timer = setInterval(tick, envInt('DEVA_NOTIFY_POLL_MS', 800))

  const shutdown = () => {
    clearInterval(timer)
    clearInterval(lockTimer)
    releaseLock(lock.file)
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('exit', () => releaseLock(lock.file))
}

main()
