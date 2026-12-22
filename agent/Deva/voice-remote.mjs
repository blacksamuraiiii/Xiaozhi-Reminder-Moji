/**
 * Deva 内置远程服务（「Deva 手机版」通道）客户端 · 协议实现（voice-bridge.mjs 依赖）。
 *
 * 通道依据（Deva 桌面端 @deva/desktop 0.1.18，resources/app.asar 解包只读核实，2026-12-22；
 * 行号指 out/main/index.js）：Deva 没有 hook/插件/CLI/CDP/深链（§0 调研结论），但它内置
 * 手机远程通道：设置里「Deva 手机版」添加/扫码后，主进程 startLanServer(21992) 监听
 * 0.0.0.0:17800 的 HTTP+WebSocket（/ws），配对后常驻；`send` 帧走 sendMessage(15780)→
 * startTurn(…, "remote")，与桌面输入同一执行路径，回答按会话明文落盘 ~/.deva/data/chats。
 * 桌面轮次不走「无人值守」链路（unattended = scheduled || taskAsk，15417——remote 不在内），
 * ask_user 卡可能出现，经 action 帧（21442 → handleAction(19560) k:"ask"，19566-19581）
 * 以自由文本应答（form.q0_text）可自动处理。
 *
 * 协议要点（均以上述 asar 代码为准）：
 * - WS 明文阶段只认 ping/hi/x 三种帧（onText）；hi(k:"pair"/"install"/"resume") 带客户端
 *   X25519 公钥 e 与随机 n；桌面回 hi(e=桌面公钥, m=deskMac)。
 * - transcript = SHA256("deva-e2e/1|<k>|<id>|" ‖ phonePub ‖ nonce ‖ deskPub)（20302-20305）；
 *   deskMac = HMAC-SHA256(secret, "desk" ‖ digest)（20307-20309），客户端必须校验。
 * - HKDF-SHA256(ikm=ECDH, salt=secret(配对 ticket 或设备 key), info=digest, 64)（20310-20313）
 *   → 前 32B 是客户端发送密钥 p2d、后 32B 是客户端接收密钥 d2p。
 * - 每帧 ChaCha20-Poly1305（无 AAD），nonce=12B，计数器大端在 bytes[4..11]、bytes[0..3]=0
 *   （nonceOf，20343-20351），两方向独立从 0 递增；外层 {t:"x", d:b64u(密文‖tag16)}。
 * - 加密 hello {t:"hello", v:1, kind:"standalone", name}（21252）→ resume 时桌面回
 *   {t:"ok",…}（21281-21289）；pair 时先回 {t:"paired", device, key}（21275），key 即设备
 *   resume secret（32B），客户端存盘后永久 resume。
 * - 业务帧：new(21205→21428)/send(21201→21383)/history(21199→21357)/action(21207)/stop(21203)；
 *   new 的 sid 必须匹配 /^sess_[0-9a-z]{1,12}_[0-9a-z]{1,8}$/（20384），仿 genSessionId(19436)
 *   客户端自造；send 响应 {t:"sent", ok, message, at}；turn 没有专门的完成帧，靠 history
 *   轮询末条 assistant 文本 + {t:"session"}(busy:false) + {t:"prompt"}(卡片推送，21653) 事件。
 *
 * 只用 node:crypto（X25519/hkdfSync/chacha20-poly1305，Node ≥16）与全局 WebSocket
 * （Node ≥21 实测可用），不引第三方依赖。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TAG = '[xiaozhi-voice]'

const CRYPTO_VERSION = 1
const WEB_PROTOCOL_VERSION = 1
const HELLO_NAME = 'xiaozhi-voice-bridge'
/** 明文/握手阶段总等待（桌面 AUTH_TIMEOUT_MS 是 15s，比它长一点做网络余量）。 */
const HANDSHAKE_TIMEOUT_MS = 18_000

const utf8 = (text) => Buffer.from(text, 'utf8')
const b64u = (bytes) => Buffer.from(bytes).toString('base64url')
const b64uDecode = (text) => Buffer.from(text, 'base64url')

export function envStr(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

export function errorText(error) {
  return error?.message ?? String(error)
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 协议 nonceOf：12B，计数器大端写 bytes[4..11]，前 4 字节恒 0（小端写法是错的）。 */
export function nonceOf(counter) {
  const nonce = Buffer.alloc(12)
  nonce.writeUInt32BE(Math.floor(counter / 2 ** 32), 4)
  nonce.writeUInt32BE(counter >>> 0, 8)
  return nonce
}

/** 裸 32B ↔ Node KeyObject：SPKI/PKCS#8 头手工剥离与拼接。 */
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

export function keyFromRaw(raw) {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
}

export function rawFromKey(key) {
  const spki = (key.type === 'public' ? key : crypto.createPublicKey(key))
    .export({ format: 'der', type: 'spki' })
  return spki.subarray(spki.length - 32)
}

/* ────────────────────────── 加密信道 ────────────────────────── */

/**
 * 双方向计数器独立的 ChaCha20-Poly1305 信道（密文‖tag16 外包 b64u，见 SecureChannel）。
 * 客户端发 p2d、收 d2p；recvSeq 严格按序，解密失败即视为信道不可用（返回 null）。
 */
export function createChannel(sendKey, recvKey) {
  let sendSeq = 0
  let recvSeq = 0
  return {
    send(obj) {
      const cipher = crypto.createCipheriv('chacha20-poly1305', sendKey, nonceOf(sendSeq++), { authTagLength: 16 })
      // Node 的 AEAD final() 不拼 tag，要 getAuthTag() 自己接在密文尾部（= @noble 的 box）
      const ct = Buffer.concat([cipher.update(utf8(JSON.stringify(obj))), cipher.final()])
      return { t: 'x', d: b64u(Buffer.concat([ct, cipher.getAuthTag()])) }
    },
    open(frame) {
      const box = typeof frame?.d === 'string' ? b64uDecode(frame.d) : null
      if (box === null || box.length < 16) return null
      const decipher = crypto.createDecipheriv('chacha20-poly1305', recvKey, nonceOf(recvSeq), { authTagLength: 16 })
      decipher.setAuthTag(box.subarray(box.length - 16))
      try {
        const plain = Buffer.concat([decipher.update(box.subarray(0, box.length - 16)), decipher.final()])
        recvSeq += 1
        return JSON.parse(plain.toString('utf8'))
      } catch {
        return null
      }
    },
  }
}

/**
 * 连接 ws 并完成握手（明文 hi → 校验 deskMac → ECDH/HKDF → 加密 hello → 收 paired/ok）。
 * @param {object} opts
 * @param {string} opts.wsUrl        形如 ws://127.0.0.1:17800/ws
 * @param {string} [opts.deviceId]   resume 的设备 id（d_…）；pair 时为 ticket id
 * @param {string} [opts.deviceKey]  resume 的设备 key（b64u 43 字符）；pair 时为 ticket secret
 * @param {string} [opts.kind]       'resume'（缺省）或 'pair'
 * @returns {{ conn: object, secure: object, paired?: {device: string, key: string} }}
 */
export async function handshake({ wsUrl, deviceId, deviceKey, kind = 'resume', timeoutMs = HANDSHAKE_TIMEOUT_MS }) {
  if (kind !== 'resume' && kind !== 'pair') throw new Error(`未知的握手方式：${kind}`)
  if (typeof deviceId !== 'string' || deviceId === '' || typeof deviceKey !== 'string' || deviceKey === '') {
    throw new Error('缺少 deviceId / deviceKey（resume 需已配对；pair 需给配对串）')
  }
  const totalMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, HANDSHAKE_TIMEOUT_MS) : HANDSHAKE_TIMEOUT_MS
  const deadlineAt = Date.now() + totalMs
  const left = () => Math.max(1, deadlineAt - Date.now())
  const secret = b64uDecode(deviceKey)
  if (secret.length !== 32) throw new Error('deviceKey/ticket secret 解出不是 32 字节')

  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519')
  const pubRaw = rawFromKey(publicKey)
  const nonce = crypto.randomBytes(16)

  const socket = new WebSocket(wsUrl)
  const conn = wireSocket(socket)
  try {
    await conn.waitOpen(left())
    // 明文 hi（客户端 → 桌面）
    conn.send({ t: 'hi', v: CRYPTO_VERSION, k: kind, id: deviceId, e: b64u(pubRaw), n: b64u(nonce) })
    const reply = await waitFrame(
      conn,
      (frame) => frame?.t === 'hi' || frame?.t === 'err' || frame?.t === 'removed',
      left(),
      '握手超时（Deva 手机版服务没响应，确认已配对且 Deva 在运行）',
    )
    if (reply.t === 'err') throw new Error(`握手被拒（${reply.code ?? 'err'}）：${reply.message ?? ''}`.trim())
    if (reply.t === 'removed') throw new Error('设备已被桌面端移除，请重新配对')

    // transcript / deskMac / 密钥（与 deskAccept 逐字节对齐）
    const deskPubRaw = b64uDecode(reply.e)
    if (deskPubRaw.length !== 32) throw new Error('桌面 hi 的公钥不是 32 字节')
    const digest = crypto.createHash('sha256')
      .update(utf8(`deva-e2e/1|${kind}|${deviceId}|`))
      .update(pubRaw)
      .update(nonce)
      .update(deskPubRaw)
      .digest()
    const expectedMac = crypto.createHmac('sha256', secret).update(utf8('desk')).update(digest).digest()
    const gotMac = b64uDecode(reply.m)
    if (gotMac.length !== expectedMac.length || !crypto.timingSafeEqual(gotMac, expectedMac)) {
      throw new Error('deskMac 校验失败（secret 不对或协议不匹配）')
    }
    const shared = crypto.diffieHellman({ privateKey, publicKey: crypto.createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, deskPubRaw]), format: 'der', type: 'spki' }) })
    const okm = Buffer.from(crypto.hkdfSync('sha256', shared, secret, digest, 64))
    const secure = createChannel(okm.subarray(0, 32), okm.subarray(32, 64))

    // 加密 hello；第一个密文帧：pair 时是 {t:"paired", device, key}，resume 时是 {t:"ok",…}
    // （响应都在 {t:"x"} 密文外壳里，要先 secure.open；桌面在握手阶段回的 err 是明文帧。）
    conn.send(secure.send({ t: 'hello', v: WEB_PROTOCOL_VERSION, kind: 'standalone', name: HELLO_NAME }))
    const result = { conn, secure }
    try {
      while (true) {
        const frame = await waitFrame(
          conn,
          (f) => f?.t === 'x' || f?.t === 'err' || f?.t === 'removed',
          left(),
          kind === 'pair' ? '配对未完成（桌面没有回应）' : '登录未完成（桌面没有回应）',
        )
        if (frame.t === 'removed') throw new Error('设备已被桌面端移除，请重新配对')
        if (frame.t === 'err') throw new Error(`握手被拒：${frame.message ?? frame.code ?? ''}`.trim())
        const opened = secure.open(frame)
        if (opened === null) throw new Error('加密信道失效（首个密文帧解密失败，密钥不匹配）')
        if (kind === 'pair') {
          if (opened?.t === 'err') throw new Error(`配对失败：${opened.message ?? opened.code ?? ''}`.trim())
          if (opened?.t !== 'paired') continue // ok/session 列表等早到帧先忽略
          if (typeof opened.device !== 'string' || opened.device === '' || typeof opened.key !== 'string' || opened.key === '') {
            throw new Error('paired 帧缺 device/key')
          }
          result.paired = { device: opened.device, key: opened.key }
          break
        }
        if (opened?.t === 'ok') break
        if (opened?.t === 'err') throw new Error(`登录失败：${opened.message ?? opened.code ?? ''}`.trim())
      }
    } catch (error) {
      if (/断开|超时/.test(error?.message ?? '')) {
        throw new Error(kind === 'pair'
          ? '配对中断（ticket 失效或桌面断开，重新扫码再试）'
          : 'resume 失败（设备 key 不对或已被移除），请重新配对')
      }
      throw error
    }
    return result
  } catch (error) {
    try { socket.close() } catch { /* 已断开 */ }
    throw error
  }
}

/** 把 WebSocket 包成最小事件层：send / wait(谓词) / on(type) / close。 */
function wireSocket(socket) {
  const listeners = { frame: [], close: [], error: [] }
  let openWaiters = []
  let closed = false
  let openError = null
  socket.addEventListener('open', () => {
    for (const waiter of openWaiters.splice(0)) waiter.onOpen()
  })
  socket.addEventListener('message', (event) => {
    const text = typeof event.data === 'string' ? event.data : String(event.data ?? '')
    let frame = null
    try { frame = JSON.parse(text) } catch { return }
    for (const fn of listeners.frame.slice()) fn(frame)
  })
  socket.addEventListener('close', () => {
    closed = true
    for (const waiter of openWaiters.splice(0)) waiter.onClose()
    for (const fn of listeners.close.slice()) fn()
  })
  socket.addEventListener('error', () => {
    openError = openError ?? new Error('WebSocket 连接失败（Deva 手机版服务没开？）')
    for (const fn of listeners.error.slice()) fn(openError)
    // Node 的 WebSocket 连接失败只发 error 不发 close（readyState 停在 CONNECTING）：
    // 把等 open 的等待者按失败处理，否则要等到超时才醒。
    for (const waiter of openWaiters.splice(0)) waiter.onClose()
  })
  return {
    async waitOpen(timeoutMs = HANDSHAKE_TIMEOUT_MS) {
      if (openError !== null) throw openError
      if (socket.readyState === WebSocket.OPEN) return
      let resolveEntry = null
      let rejectEntry = null
      const entry = {
        onOpen: () => {
          clearTimeout(timer)
          resolveEntry()
        },
        onClose: () => {
          clearTimeout(timer)
          rejectEntry(new Error(openError?.message ?? 'WebSocket 未连接就断了'))
        },
      }
      const timer = setTimeout(() => {
        const at = openWaiters.indexOf(entry)
        if (at >= 0) openWaiters.splice(at, 1)
        rejectEntry?.(new Error('WebSocket 连接超时（Deva 手机版服务没开？）'))
      }, timeoutMs)
      await new Promise((res, rej) => {
        resolveEntry = res
        rejectEntry = rej
        openWaiters.push(entry)
        // error/close 可能发生在注册之前（本机拒绝连接毫秒级完成）：注册后立刻复查
        if (closed || openError !== null) entry.onClose()
      })
      if (openError !== null) throw openError
      if (socket.readyState !== WebSocket.OPEN) throw new Error('WebSocket 未连接就断了')
    },
    send(obj) { socket.send(JSON.stringify(obj)) },
    on(type, fn) { listeners[type].push(fn) },
    off(type, fn) {
      const index = listeners[type].indexOf(fn)
      if (index >= 0) listeners[type].splice(index, 1)
    },
    isOpen() { return !closed && socket.readyState === WebSocket.OPEN },
    close() {
      try { socket.close() } catch { /* 已断开 */ }
    },
  }
}

/** 命中谓词的下一帧（明文层），超时/断开即 reject。 */
async function waitFrame(conn, predicate, timeoutMs, timeoutMessage) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    let timer = null
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      conn.off('frame', onFrame)
      conn.off('close', onClose)
    }
    const onFrame = (frame) => {
      if (!predicate(frame)) return
      cleanup()
      resolve(frame)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('连接已被桌面端断开'))
    }
    timer = setTimeout(() => {
      cleanup()
      reject(new Error(timeoutMessage ?? '等待帧超时'))
    }, Math.max(1, deadline - Date.now()))
    conn.on('frame', onFrame)
    conn.on('close', onClose)
  })
}

/* ────────────────────────── 配对凭据存取 ────────────────────────── */

/**
 * 设备凭据文件：JSON `{ device, key, pairedAt, via }`。key 是 32B 设备 secret 的 b64u，
 * 只在本机使用（落在 agent/Deva/.remote-key，gitignore；丢了这个文件就重新扫码）。
 */
export const REMOTE_KEY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '.remote-key')

export function readRemoteCredentials(file = envStr('DEVA_VOICE_REMOTE_KEY_FILE') || REMOTE_KEY_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof parsed?.device === 'string' && parsed.device !== '' && typeof parsed?.key === 'string' && parsed.key !== '') {
      return { device: parsed.device, key: parsed.key }
    }
    return null
  } catch {
    return null
  }
}

export function writeRemoteCredentials(creds, file = envStr('DEVA_VOICE_REMOTE_KEY_FILE') || REMOTE_KEY_FILE) {
  fs.writeFileSync(file, `${JSON.stringify({ pairedAt: new Date().toISOString(), ...creds }, null, 2)}\n`, { mode: 0o600 })
}

/**
 * 解析配对串：设置页「复制链接」给的 URL（http://…/#d=<deskId>&p=<ticketId>.<secret>&n=…）。
 * fragment 不发给网络，只在二维码/复制文本里；也直接接受 `id.secret` 形态。
 */
export function parsePairString(input) {
  const text = String(input ?? '').trim()
  if (text === '') return null
  if (!text.includes('://') && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) {
    return { kind: 'pair', ticketId: text.slice(0, text.indexOf('.')), secret: text.slice(text.indexOf('.') + 1) }
  }
  let hash = ''
  try {
    hash = new URL(text).hash.replace(/^#/, '')
  } catch {
    hash = text.includes('#') ? text.slice(text.indexOf('#') + 1) : ''
  }
  if (hash === '') return null
  const params = new URLSearchParams(hash)
  const ticket = params.get('p')
  if (typeof ticket !== 'string' || !ticket.includes('.')) return null
  return { kind: 'pair', ticketId: ticket.slice(0, ticket.indexOf('.')), secret: ticket.slice(ticket.indexOf('.') + 1) }
}

/* ────────────────────────── 会话与执行辅助 ────────────────────────── */

/**
 * 仿宿主 genSessionId 自造会话 id（PHONE_SID_RE：^sess_[0-9a-z]{1,12}_[0-9a-z]{1,8}$）。
 * 秒级时间戳转 base36 尾位可能带 0，尾部再补一个非 0 随机段，减少秒级碰撞同名的概率。
 */
export function generateSessionId(now = Date.now()) {
  const stamp = now.toString(36).slice(-12)
  const rand = crypto.randomInt(0, 36 ** 4).toString(36)
  return `sess_${stamp}_${rand}`
}

/** 语音会话标题（「语音：」前缀 + 用户内容首段 24 字），与 WorkBuddy 同款。 */
export function voiceTitle(text, max = 24) {
  const raw = typeof text === 'string' ? text : ''
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s !== '') ?? ''
  let head = line.replace(/[\s，。！？、；：,.!?;:]+$/u, '')
  if (head === '') head = '语音任务'
  if (head.length > max) head = `${head.slice(0, max)}…`
  return `语音：${head}`
}

/** 32 位 hex（小写）随机串；中台任务 id 同款形态。 */
export function randomHex32() {
  return crypto.randomBytes(16).toString('hex')
}
