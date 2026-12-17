/**
 * 语音会话标记文件（hook 短命进程与常驻桥进程共用的最小状态）。
 *
 * 语音任务运行时，由 WorkBuddy 插件模块（hooks/index.js）把「宿主会话 id」写进
 * %TEMP%\workbuddy-voice-sessions.json，值是过期时间戳（毫秒）：
 *
 *   { "<session_id>": 1797490000000, ... }
 *
 * notify.mjs 在 hook 里（每次都是新进程）读这个文件，命中即静默——
 * 不推「WorkBuddy任务已完成 / 需要你授权 / 需要你做出选择」，避免板子先播一句
 * 固定话术再播语音答案。有效期 5 分钟，任务结束由插件清理，过期条目读时顺带清。
 *
 * 写入走「临时文件 + rename」保证并发安全；读失败一律当成「不是语音会话」。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 语音会话标记有效期：够覆盖一次 55 秒语音任务，又不至于长期误静默。 */
export const VOICE_SESSION_TTL_MS = 5 * 60 * 1000

/** 会话标记文件路径（WB_VOICE_SESSIONS_FILE 可覆盖，测试用）。 */
export function sessionsFile(env = process.env) {
  const override = typeof env.WB_VOICE_SESSIONS_FILE === 'string' ? env.WB_VOICE_SESSIONS_FILE.trim() : ''
  if (override !== '') return override
  return path.join(os.tmpdir(), 'workbuddy-voice-sessions.json')
}

function readRaw(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [id, expiresAt] of Object.entries(parsed)) {
      const ms = Number(expiresAt)
      if (typeof id === 'string' && id !== '' && Number.isFinite(ms)) out[id] = ms
    }
    return out
  } catch {
    return {}
  }
}

function writeRaw(file, table) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(table))
    fs.renameSync(tmp, file)
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // 忽略
    }
  }
}

/** 读当前仍有效的语音会话 id 列表（顺带清掉过期条目）。 */
export function listVoiceSessions(file = sessionsFile()) {
  const now = Date.now()
  const table = readRaw(file)
  const live = {}
  for (const [id, expiresAt] of Object.entries(table)) {
    if (expiresAt > now) live[id] = expiresAt
  }
  if (Object.keys(live).length !== Object.keys(table).length) writeRaw(file, live)
  return Object.keys(live)
}

/** 该会话 id 是否属于正在执行的语音会话。 */
export function isVoiceSession(sessionId, file = sessionsFile()) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return false
  const now = Date.now()
  const table = readRaw(file)
  const expiresAt = table[sessionId]
  return typeof expiresAt === 'number' && expiresAt > now
}

/** 标记一个语音会话（覆盖写，顺带清过期）。 */
export function markVoiceSession(sessionId, ttlMs = VOICE_SESSION_TTL_MS, file = sessionsFile()) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return
  const now = Date.now()
  const table = readRaw(file)
  for (const [id, expiresAt] of Object.entries(table)) {
    if (expiresAt <= now) delete table[id]
  }
  table[sessionId] = now + Math.max(1000, Number(ttlMs) || VOICE_SESSION_TTL_MS)
  writeRaw(file, table)
}

/** 清除一个语音会话标记。 */
export function unmarkVoiceSession(sessionId, file = sessionsFile()) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return
  const table = readRaw(file)
  if (!(sessionId in table)) return
  delete table[sessionId]
  writeRaw(file, table)
}

/**
 * 语音会话标题：`语音：<用户内容首段>`。
 * 取第一行非空文本，压掉尾部标点，超过 24 字截断加省略号。
 */
export function voiceTitle(text, max = 24) {
  const raw = typeof text === 'string' ? text : ''
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s !== '') ?? ''
  let head = line.replace(/[\s，。！？、；：,.!?;:]+$/u, '')
  if (head === '') head = '语音任务'
  if (head.length > max) head = `${head.slice(0, max)}…`
  return `语音：${head}`
}
