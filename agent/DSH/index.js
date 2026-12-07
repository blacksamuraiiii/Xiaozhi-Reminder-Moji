/**
 * 小智提醒板推送插件（DSH Host 侧）：把三个工作事件实时镜像到一块板子上。
 *
 *   需要授权（approval/request）        → silly  「DSH 需要你授权」
 *   需要选择（user-questions/request）  → shocked「DSH 需要你做出选择」
 *   一轮完成（turn/end, completed）     → excited「DSH 任务已完成」
 *
 * 推送走中台 POST /api/notify（X-Notify-Key 鉴权）。中台不在线、密钥缺失、板子离线
 * 都只写日志，绝不影响 DSH 本身：审批与提问是 waterfall 监听器，必须原样调用 next()
 * 把决策交还下去，异常一律吞掉；turn/end 是只读观察者。
 *
 * 密钥不落仓库：默认从中台自己的 data/.config.yaml 里读 server.auth_key，也可用
 * config.key / config.keyFile 覆盖。
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 中台日志里用来分辨哪一路推的。 */
const SOURCE = 'dsh'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 仓库约定：本插件住在 <repo>/agent/DSH/，中台配置在 <repo>/xiaozhi-esp32-moji-server/… */
const SIBLING_KEY_FILE = path.resolve(
  HERE,
  '../../xiaozhi-esp32-moji-server/main/xiaozhi-server/data/.config.yaml',
)

/** 缺省配置；行内 config 只覆盖给出的字段。 */
const DEFAULTS = {
  enabled: true,
  url: 'http://127.0.0.1:8003/api/notify',
  key: '',
  keyFile: '',
  deviceId: '',
  kind: 'speak',
  timeoutMs: 2000,
  includeSubagents: false,
  events: { approval: true, question: true, done: true },
  texts: {
    approval: 'DSH 需要你授权',
    question: 'DSH 需要你做出选择',
    done: 'DSH 任务已完成',
  },
  emotions: { approval: 'silly', question: 'shocked', done: 'excited' },
}

/** 取第一个有值的候选，空串和 null 都当没给。 */
function filled(value, fallback) {
  return value === undefined || value === null || value === '' ? fallback : value
}

/** 把行内 config 合成完整设置，非法值退回缺省。 */
function resolveSettings(config) {
  const raw = config ?? {}
  const timeout = Number(raw.timeoutMs)
  return {
    enabled: raw.enabled !== false,
    url: filled(raw.url, DEFAULTS.url),
    key: filled(raw.key, DEFAULTS.key),
    keyFile: filled(raw.keyFile, DEFAULTS.keyFile),
    deviceId: filled(raw.deviceId, DEFAULTS.deviceId),
    kind: raw.kind === 'silent' ? 'silent' : 'speak',
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULTS.timeoutMs,
    includeSubagents: raw.includeSubagents === true,
    events: { ...DEFAULTS.events, ...(raw.events ?? {}) },
    texts: { ...DEFAULTS.texts, ...(raw.texts ?? {}) },
    emotions: { ...DEFAULTS.emotions, ...(raw.emotions ?? {}) },
  }
}

/** 统一日志前缀，logger 缺失时静默。 */
function createLogger(ctx) {
  const logger = ctx.logger
  const write = (level, message) => {
    try {
      logger?.[level]?.(`[xiaozhi-notify] ${message}`)
    } catch {
      // 日志本身失败不值得传播。
    }
  }
  return {
    info: (message) => { write('info', message) },
    warn: (message) => { write('warn', message) },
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
  const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
  return value.trim()
}

/** 解析密钥：config.key → config.keyFile → 中台自家配置。命中即缓存。 */
function resolveKey(settings, state) {
  if (settings.key) return settings.key
  if (state.key) return state.key
  const candidates = settings.keyFile === '' ? [SIBLING_KEY_FILE] : [settings.keyFile, SIBLING_KEY_FILE]
  for (const file of candidates) {
    const key = readAuthKey(file)
    if (key !== '') {
      state.key = key
      state.keyFile = file
      return key
    }
  }
  return ''
}

/** 子代理（subagent）默认不惊动板子，与 Hermes hook 的过滤一致。 */
function agentEligible(agent, settings) {
  if (settings.includeSubagents) return true
  return agent?.session?.header?.origin !== 'subagent'
}

/** 同上，但只看会话头（turn/end 只拿得到 Session）。 */
function sessionEligible(session, settings) {
  if (settings.includeSubagents) return true
  return session?.header?.origin !== 'subagent'
}

/** Fire-and-forget：偶发的失败只写日志，不重试、不排队，绝不阻塞事件链。 */
function post(ctx, log, settings, key, payload) {
  let target
  try {
    target = new URL(settings.url)
  } catch {
    log.warn(`url 不合法：${settings.url}`)
    return
  }
  const lib = target.protocol === 'https:' ? https : http
  const body = JSON.stringify(payload)

  let request
  try {
    request = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      timeout: settings.timeoutMs,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Notify-Key': key,
      },
    }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        if (text.length < 400) text += chunk
      })
      response.on('end', () => {
        const status = response.statusCode ?? 0
        if (status >= 200 && status < 300) {
          log.info(`已推送「${payload.text}」→ ${payload.emotion} ${text.trim()}`)
        } else {
          log.warn(`中台拒绝（HTTP ${status}）：${text.trim()}`)
        }
      })
    })
  } catch (error) {
    log.warn(`推送失败：${error?.message ?? String(error)}`)
    return
  }
  request.on('timeout', () => { request.destroy(new Error(`超时 ${settings.timeoutMs}ms`)) })
  request.on('error', (error) => { log.warn(`推送失败：${error?.message ?? String(error)}`) })
  request.end(body)
}

/** 一个事件一次推送；缺密钥时只吵一次。 */
function push(ctx, log, settings, state, eventKey, detail) {
  try {
    if (!settings.enabled || settings.events[eventKey] === false) return
    const text = String(settings.texts[eventKey] ?? '').trim()
    if (text === '') return
    const key = resolveKey(settings, state)
    if (key === '') {
      if (!state.warnedNoKey) {
        state.warnedNoKey = true
        log.warn('找不到 X-Notify-Key：请在 config.key / config.keyFile 给出，或确认中台 data/.config.yaml 里的 server.auth_key')
      }
      return
    }
    const payload = {
      text,
      emotion: String(settings.emotions[eventKey] ?? 'neutral'),
      kind: settings.kind,
      source: SOURCE,
    }
    if (settings.deviceId !== '') payload.device_id = settings.deviceId
    log.info(`${eventKey}${detail === undefined ? '' : `（${detail}）`} → ${payload.emotion}「${text}」`)
    post(ctx, log, settings, key, payload)
  } catch (error) {
    log.warn(`推送异常：${error?.message ?? String(error)}`)
  }
}

/** 提问事件的人类可读摘要：只进日志，不进口播话术。 */
function describeQuestions(request) {
  const first = request?.questions?.[0]
  if (first === undefined) return undefined
  const head = typeof first?.question === 'string' ? first.question : ''
  const more = (request.questions.length ?? 1) - 1
  const suffix = more > 0 ? ` 等 ${more + 1} 问` : ''
  return `${head.slice(0, 40)}${suffix}`
}

/**
 * 注册三个监听器。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文，随插件卸载自动摘掉监听。
 * @param {object} [config] - 行内配置（cordis.patch.yml 的 config 段）。
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  const log = createLogger(ctx)
  const state = { key: '', keyFile: '', warnedNoKey: false }

  if (!settings.enabled) {
    log.info('插件已禁用，不注册监听器')
    return
  }

  const pushFor = (eventKey, detail) => { push(ctx, log, settings, state, eventKey, detail) }

  // 需要授权：审批 answerer 链最外层插一手，记录后原样放行，决策仍归界面。
  ctx.on('approval/request', (request, next) => {
    if (agentEligible(request?.agent, settings)) pushFor('approval', request?.toolName)
    return next()
  }, { prepend: true })

  // 需要选择：提问也走 waterfall，同样只在链最外层旁观，不参与作答。
  ctx.on('user-questions/request', (request, next) => {
    if (agentEligible(request?.agent, settings)) pushFor('question', describeQuestions(request))
    return next()
  }, { prepend: true })

  // 一轮完成：只认 completed（取消、报错、超限都不播报）。
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    if (event.data?.reason?.kind !== 'completed') return
    if (!sessionEligible(session, settings)) return
    pushFor('done')
  })

  log.info(`已就绪：${settings.url}（${settings.kind}，子代理${settings.includeSubagents ? '也推' : '不推'}）`)
}
