/**
 * 语音会话标记文件（voice-bridge 与 watcher 两个进程共用的最小状态）。
 *
 * 语音任务运行时，voice-bridge 把「宿主会话 id」写进
 * %TEMP%\deva-voice-sessions.json，值是过期时间戳（毫秒）：
 *
 *   { "<session_id>": 1797490000000, ... }
 *
 * watcher.mjs 轮询会话落盘判定三事件（approval/question/done）时，命中标记的会话
 * 静默——不推「Deva任务已完成 / 需要你授权 / 需要你做出选择」，避免板子先播一句
 * 固定话术再播语音答案（任务计划 §4.3）。静默期间 watcher 把该会话的位点持续消费
 * 到当前末尾，任务结束由 voice-bridge 等落盘写完再解除标记，旧轮次不会重放成 done。
 *
 * 有效期 5 分钟（覆盖一次 55 秒语音任务 + 落盘等待）；进程被杀时残留条目按过期
 * 自然失效，不会长期误静默。写入走「临时文件 + rename」保证并发安全；读失败
 * 一律当成「不是语音会话」（宁可多推一声，不能漏推日常提醒）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 语音会话标记有效期：够覆盖一次 55 秒语音任务加落盘等待，又不至于长期误静默。 */
export const VOICE_SESSION_TTL_MS = 5 * 60 * 1000

/** 会话标记文件路径（DEVA_VOICE_SESSIONS_FILE 可覆盖；DEVA_VOICE_STATE_DIR 换状态目录）。 */
export function sessionsFile(env = process.env) {
  const override = typeof env.DEVA_VOICE_SESSIONS_FILE === 'string' ? env.DEVA_VOICE_SESSIONS_FILE.trim() : ''
  if (override !== '') return override
  const stateDir = typeof env.DEVA_VOICE_STATE_DIR === 'string' && env.DEVA_VOICE_STATE_DIR.trim() !== ''
    ? env.DEVA_VOICE_STATE_DIR.trim()
    : os.tmpdir()
  return path.join(stateDir, 'deva-voice-sessions.json')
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
