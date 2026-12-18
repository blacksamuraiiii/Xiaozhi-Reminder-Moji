/**
 * 小智提醒板插件（DSH Host 侧）：把三个工作事件实时镜像到一块板子上，并向中台长轮询「语音呼名」任务。
 *
 *   需要授权（approval/request）        → silly  「DSH需要你授权」
 *   需要选择（user-questions/request）  → shocked「DSH需要你做出选择」
 *   一轮完成（turn/end, completed）     → excited「DSH任务已完成」
 *
 * 推送走中台 POST /api/notify（X-Notify-Key 鉴权）。中台不在线、密钥缺失、板子离线
 * 都只写日志，绝不影响 DSH 本身：审批与提问是 waterfall 监听器，必须原样调用 next()
 * 把决策交还下去，异常一律吞掉；turn/end 是只读观察者。
 *
 * 语音呼名（v0.2.0）：中台识别「问一下 DSH …」后把任务挂起，本插件只用 HTTP 客户端
 * 长轮询 GET /api/voice-task/next 取任务 → 在 DSH 内新建一条独立会话提交 task.text →
 * 等这一轮 turn/end → 取助手最终文本 POST /api/voice-task/reply 回传（播报由中台做）。
 * 语音任务的会话 id 记在内存 Set 里，三个推送监听器对它们静默（不推、不弹窗）。
 * 不监听端口；每个醒来/回合结束都显式清理定时器与监听，插件卸载即停。
 *
 * 密钥不落仓库：默认从中台自己的 data/.config.yaml 里读 server.auth_key，也可用
 * config.key / config.keyFile 覆盖。
 */
import { randomUUID } from 'node:crypto'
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

/** 语音任务自保时限（中台等待上限默认 60 秒，插件提前收手回 ok:false）。 */
const VOICE_BUDGET_MS = 55_000
/** 回传 /api/voice-task/reply 的单次超时。 */
const VOICE_REPLY_TIMEOUT_MS = 10_000
/** 语音任务回传文本上限（中台 >4000 字直接 400）。 */
const VOICE_REPLY_MAX_CHARS = 4000
/** 语音会话兜底自答：不让任务停在等界面。 */
const VOICE_QUESTION_HINT = '这是语音任务，用户无法在界面上作答。请按最稳妥、可逆的方案自行判断并继续；不要执行不可逆或有风险的操作。如仍需用户决定，请把选项写进最终回答里由语音播报。'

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
    approval: 'DSH需要你授权',
    question: 'DSH需要你做出选择',
    done: 'DSH任务已完成',
  },
  emotions: { approval: 'silly', question: 'shocked', done: 'excited' },
  voice: {
    enabled: true,
    waitSeconds: 20,
    autoApprove: false,
    cwd: '',
  },
}

/** 取第一个有值的候选，空串和 null 都当没给。 */
function filled(value, fallback) {
  return value === undefined || value === null || value === '' ? fallback : value
}

/** 把行内 config 合成完整设置，非法值退回缺省。 */
function resolveSettings(config) {
  const raw = config ?? {}
  const timeout = Number(raw.timeoutMs)
  const voiceRaw = raw.voice !== null && typeof raw.voice === 'object' ? raw.voice : {}
  const waitSeconds = Number(voiceRaw.waitSeconds)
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
    voice: {
      enabled: voiceRaw.enabled !== false,
      waitSeconds: Number.isFinite(waitSeconds)
        ? Math.min(25, Math.max(1, Math.round(waitSeconds)))
        : DEFAULTS.voice.waitSeconds,
      autoApprove: voiceRaw.autoApprove === true,
      cwd: typeof voiceRaw.cwd === 'string' ? voiceRaw.cwd.trim() : DEFAULTS.voice.cwd,
    },
  }
}

/** 统一日志前缀，logger 缺失时静默。 */
function createLogger(ctx, tag = 'xiaozhi-notify') {
  const logger = ctx.logger
  const write = (level, message) => {
    try {
      logger?.[level]?.(`[${tag}] ${message}`)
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

/** 错误消息摘要（不打印密钥）。 */
function errorText(error) {
  return error?.message ?? String(error)
}

/** 取本轮助手最终文本：只认 type==='text' 的块（跳过思考、工具调用等）；兼容 content 直接是字符串。 */
function extractAssistantText(message) {
  if (typeof message?.content === 'string') return message.content.trim()
  const blocks = message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/** 组装一条 user-role 消息（等价 dsh-llm createUserMessage 的最小字段 + 稳定 id）。 */
function createTextUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  }
}

/** 语音会话标题：便于用户翻历史看懂来源。task.text 已含语音提示，只取首段。 */
function voiceTitle(text) {
  const head = String(text ?? '').split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim()
  const short = head.length > 24 ? `${head.slice(0, 24)}…` : head
  return short === '' ? '语音任务' : `语音：${short}`
}

/**
 * 语音会话的提问兜底：不等界面。
 * - approval / plan-review 固定拒绝（绝不替用户批准敏感操作或计划）；
 * - 普通提问回一段自定义指引，模型按最稳妥判断继续，并把要用户决定的事写进最终回答。
 */
function answerVoiceQuestions(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : []
  return {
    answers: questions.map((item) => {
      const id = typeof item?.id === 'string' ? item.id : ''
      const intent = item?.intent
      if (intent?.kind === 'approval' && typeof intent.reject === 'string') {
        return { id, selected: [intent.reject] }
      }
      if (intent?.kind === 'plan-review') {
        const options = Array.isArray(item?.options) ? item.options : []
        const decline = options.find(option => option && typeof option.label === 'string' && option.label !== intent.approve)
        if (decline !== undefined) return { id, selected: [decline.label] }
        return { id, selected: [], custom: '语音任务暂不批准这个计划；请先把需要用户确认的内容写进最终回答。' }
      }
      return { id, selected: [], custom: VOICE_QUESTION_HINT }
    }),
  }
}

/** 语音会话的工作目录：显式配置 → 正在运行/最近的普通会话 cwd → 进程 cwd。 */
function resolveVoiceCwd(ctx, configuredCwd, selfSessionId) {
  if (configuredCwd !== '') {
    try {
      return path.resolve(configuredCwd)
    } catch {
      return configuredCwd
    }
  }
  try {
    const list = typeof ctx.agents?.list === 'function' ? ctx.agents.list() : []
    const candidates = list.filter((agent) => {
      const header = agent?.session?.header
      if (agent?.session?.id === selfSessionId) return false
      return header?.origin !== 'subagent' && typeof header?.cwd === 'string' && header.cwd !== ''
    })
    const pick = candidates.find(agent => agent.status === 'running') ?? candidates[candidates.length - 1]
    if (pick !== undefined) return pick.session.header.cwd
  } catch {
    // 取不到就退回进程 cwd。
  }
  return process.cwd()
}

/**
 * 启动语音任务客户端（长轮询取任务 → DSH 内执行 → 回传）。
 * @returns 清理函数：停轮询、断在途请求、唤醒退避等待、结束在途任务。
 */
function startVoiceClient(ctx, settings, keyState, log, voiceState) {
  const voice = settings.voice
  let origin
  try {
    origin = new URL(settings.url).origin
  } catch {
    log.warn(`settings.url 不合法（${settings.url}），语音任务客户端不启动`)
    return () => {}
  }
  const nextUrl = new URL('/api/voice-task/next', origin)
  nextUrl.searchParams.set('source', SOURCE)
  nextUrl.searchParams.set('wait', String(voice.waitSeconds))
  const replyUrl = new URL('/api/voice-task/reply', origin)
  const lib = nextUrl.protocol === 'https:' ? https : http
  const pollTimeoutMs = voice.waitSeconds * 1000 + 10_000

  const sessions = voiceState.sessions
  let stopped = false
  let pollRequest = null
  let sleepTimer = null
  let sleepResolve = null
  let active = null
  let lastProblem = ''

  /** 可被清理立即唤醒的退避等待。 */
  function sleep(ms) {
    if (stopped) return Promise.resolve()
    return new Promise((resolve) => {
      sleepResolve = resolve
      sleepTimer = setTimeout(() => {
        sleepTimer = null
        sleepResolve = null
        resolve()
      }, ms)
    })
  }

  /** 一次 JSON HTTP 请求（node:http，不引入依赖）。onRequest 用于卸载时中断在途轮询。 */
  function requestJson(target, method, key, payload, timeoutMs, onRequest) {
    return new Promise((resolve, reject) => {
      const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload), 'utf8')
      const headers = { Accept: 'application/json', 'X-Notify-Key': key }
      if (body !== null) {
        headers['Content-Type'] = 'application/json; charset=utf-8'
        headers['Content-Length'] = String(body.length)
      }
      let settled = false
      let request = null
      let timer = null
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        if (request !== null && pollRequest === request) pollRequest = null
        fn(value)
      }
      try {
        request = lib.request(target, { method, headers }, (response) => {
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
              // 非 JSON 响应：raw 留给日志。
            }
            settle(resolve, { status: response.statusCode ?? 0, body: parsed, raw: text.trim().slice(0, 200) })
          })
          response.on('error', error => settle(reject, error))
        })
      } catch (error) {
        settle(reject, error)
        return
      }
      if (typeof onRequest === 'function') onRequest(request)
      timer = setTimeout(() => {
        try {
          request.destroy(new Error(`超时 ${timeoutMs}ms`))
        } catch {
          // 已被销毁。
        }
      }, timeoutMs)
      request.on('error', error => settle(reject, error))
      request.end(body ?? undefined)
    })
  }

  /** 语音会话的事件：收集助手文本，turn/end 定结果。全局 session/event 监听器只对 Set 内会话转发到这里。 */
  function onSessionEvent(session, event) {
    const sid = session?.id ?? session?.header?.id
    if (active === null || sid !== active.sessionId) return
    if (event?.type === 'turn/start') {
      active.lastText = ''
      return
    }
    if (event?.type === 'assistant/message') {
      active.lastText = extractAssistantText(event.data?.message)
      return
    }
    if (event?.type !== 'turn/end') return
    const reason = event.data?.reason
    if (reason?.kind === 'completed') {
      const text = active.lastText.trim()
      if (text !== '') active.finish({ ok: true, text })
      else active.finish({ ok: false, error: 'DSH 没有给出文本回答' })
    } else {
      active.finish({ ok: false, error: `本轮未完成（${String(reason?.kind ?? 'unknown')}）` })
    }
  }
  voiceState.onEvent = onSessionEvent

  /** 回传最终回答：网络/5xx 最多重试 3 次；404/4xx 不重试（中台已丢弃或拒绝）。 */
  async function postReply(taskId, result) {
    const tag = `任务 ${taskId.slice(0, 8)}`
    const key = resolveKey(settings, keyState)
    if (key === '') {
      log.warn(`${tag} 回传跳过：找不到 X-Notify-Key`)
      return
    }
    let payload
    if (result.ok) {
      const text = String(result.text ?? '').trim().slice(0, VOICE_REPLY_MAX_CHARS)
      payload = text === ''
        ? { id: taskId, ok: false, error: 'DSH 没有给出文本回答' }
        : { id: taskId, ok: true, text }
    } else {
      const error = String(result.error ?? '').trim().slice(0, 300) || '语音任务未完成'
      payload = { id: taskId, ok: false, error }
    }
    let lastProblem = ''
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await requestJson(replyUrl, 'POST', key, payload, VOICE_REPLY_TIMEOUT_MS)
        if (res.status === 200 && res.body?.ok === true) {
          log.info(`${tag} 已回传（ok=${payload.ok}${payload.ok ? `，${payload.text.length} 字` : `，${payload.error}`}）`)
          return
        }
        const detail = res.body?.error ?? res.raw ?? ''
        if (res.status >= 400 && res.status < 500) {
          // 404=中台已超时丢弃；其它 4xx 重试也无用
          log.warn(`${tag} 回传失败（HTTP ${res.status}，不重试）：${detail}`)
          return
        }
        lastProblem = `HTTP ${res.status}：${detail}`
      } catch (error) {
        lastProblem = errorText(error)
      }
      if (attempt < 3) await sleep(400 * attempt)
    }
    log.warn(`${tag} 回传失败（已重试 3 次）：${lastProblem}`)
  }

  /** 在 DSH 内执行一条语音任务：独立会话 + 一次 followup + 等本轮结束。 */
  async function runTask(task) {
    const id = task.id
    const tag = `任务 ${id.slice(0, 8)}`
    const startedAt = Date.now()
    const createdMs = Number(task.created_ms)
    const elapsed = Number.isFinite(createdMs) && createdMs > 0 ? Math.max(0, Date.now() - createdMs) : 0
    const budgetMs = Math.max(1000, VOICE_BUDGET_MS - elapsed)
    log.info(`${tag} 已取到（${task.text.length} 字），开始执行`)

    let settled = false
    let resolveOutcome
    const outcomePromise = new Promise((resolve) => { resolveOutcome = resolve })
    const finish = (result) => {
      if (settled) return
      settled = true
      resolveOutcome(result)
    }
    const sessionId = `session-${randomUUID()}`
    const current = { sessionId, lastText: '', finish }
    active = current
    sessions.add(sessionId)

    let handle = null
    let timer = null
    let result
    let timedOut = false
    let timeoutReject = null
    // 预算从任务开始就计时（含 createSession/setup），别等会话建好才开始（muse 评审 Major）
    const budgetGuard = new Promise((_, reject) => { timeoutReject = reject })
    budgetGuard.catch(() => {})
    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      log.warn(`${tag} 超过约 ${Math.round(budgetMs / 1000)} 秒仍未结束，中止本轮并回传超时`)
      finish({ ok: false, error: '超时' })
      timeoutReject?.(new Error('voice task budget exceeded'))
    }, budgetMs)
    try {
      const presets = ctx.get('agentPresets')
      const defaults = ctx.get('agentDefaultModel')
      const agentOptions = defaults && typeof defaults.currentSelection === 'function'
        ? {
            get provider() { return defaults.currentSelection().provider },
            get model() { return defaults.currentSelection().model },
            get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
          }
        : undefined
      const cwd = resolveVoiceCwd(ctx, voice.cwd, sessionId)
      const setup = async (agentCtx) => {
        // 审批：只挂在这条语音 agent 作用域上的答复者，日常会话策略不变。
        agentCtx.on('approval/request', (request) => {
          const tool = String(request?.toolName ?? '未知工具').slice(0, 60)
          if (voice.autoApprove) {
            log.info(`${tag} 自动批准语音会话的授权请求（${tool}）`)
            return Promise.resolve('allowed-once')
          }
          log.warn(`${tag} 语音会话请求授权（${tool}），autoApprove=false：拒绝并立即结束任务`)
          finish({ ok: false, error: '需要你授权，请到电脑上确认' })
          return Promise.resolve('rejected')
        }, { prepend: true })
        // 提问：同样只作用于这条语音 agent，自动作答不让界面挂起。
        agentCtx.on('user-questions/request', (request) => {
          const answer = answerVoiceQuestions(request)
          log.info(`${tag} 已代为答复语音会话的提问（${answer.answers.length} 问，不等待界面）`)
          return Promise.resolve(answer)
        }, { prepend: true })
        // 与 Web 新会话一致：挂载默认预设（工具、提示词、技能都在预设里）。
        if (presets && typeof presets.resolve === 'function' && typeof presets.mount === 'function') {
          const resolved = await presets.resolve(undefined)
          await presets.mount(agentCtx, resolved.id)
        }
      }
      const creating = ctx.agents.create({
        sessionId,
        ...(agentOptions === undefined ? {} : { agentOptions }),
        meta: { cwd },
        setup,
      })
      creating.catch(() => {})
      handle = await Promise.race([creating, budgetGuard])
      if (stopped) throw new Error('插件已停用')
      const agent = handle.agent
      // 宿主若没有沿用请求里的 sessionId，按它实际分配的 id 改标记（否则语音会话会被当成普通会话推「已完成」）
      const actualSessionId = agent?.session?.id ?? agent?.session?.header?.id
      if (typeof actualSessionId === 'string' && actualSessionId !== '' && actualSessionId !== sessionId) {
        sessions.delete(sessionId)
        sessions.add(actualSessionId)
        current.sessionId = actualSessionId
        log.warn(`${tag} 宿主会话 id 与请求不一致，已改按 ${actualSessionId.slice(0, 16)}… 标记语音会话`)
      }
      try {
        ctx.get('sessionTitle')?.rename?.(agent.session, voiceTitle(task.text))
      } catch (error) {
        log.warn(`${tag} 设置会话标题失败：${errorText(error)}`)
      }
      if (voice.autoApprove) {
        // 预约策略可能是 never（审批在派发前就被拒绝，轮不到答复者）；语音会话临时置为 ask，由上面作用域答复者放行。
        try {
          ctx.get('approval')?.setPolicy?.(agent, 'ask')
        } catch (error) {
          log.warn(`${tag} 调整语音会话审批策略失败：${errorText(error)}`)
        }
      }
      agent.followup(createTextUserMessage(String(task.text)))
      log.info(`${tag} 已提交到会话 ${sessionId}，等待本轮结束`)
      result = await outcomePromise
    } catch (error) {
      if (stopped) {
        result = { ok: false, error: '插件已停用' }
      } else if (timedOut) {
        result = { ok: false, error: '超时' }
      } else {
        log.warn(`${tag} 执行失败：${errorText(error)}`)
        result = { ok: false, error: '语音会话执行失败' }
      }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
    if (!result.ok && handle !== null) {
      try {
        handle.agent.cancel({ kind: 'hook', reason: 'voice-task-stopped' })
      } catch {
        // 已经空闲或已卸载。
      }
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    if (result.ok) log.info(`${tag} 完成（${seconds}s，${result.text.length} 字）`)
    else log.warn(`${tag} 结束（${seconds}s）：${result.error}`)
    if (!stopped) await postReply(id, result)
    if (active === current) active = null
    sessions.delete(current.sessionId)
    if (handle !== null) {
      try {
        const disposing = Promise.resolve(handle.dispose())
        disposing.catch(() => {})
        const done = await Promise.race([disposing.then(() => true), sleep(3000).then(() => false)])
        if (!done) log.warn(`${tag} 清理会话超时（3 秒），不再等待`)
      } catch (error) {
        log.warn(`${tag} 清理会话失败：${errorText(error)}`)
      }
    }
  }

  /** 空闲才轮询；失败按 2s → 4s → 5s 上限退避；成功即重置。 */
  async function pollLoop() {
    let backoffMs = 2000
    while (!stopped) {
      const key = resolveKey(settings, keyState)
      if (key === '') {
        if (!keyState.warnedNoKey) {
          keyState.warnedNoKey = true
          log.warn('找不到 X-Notify-Key：语音任务暂不拉取（请在 config.key / config.keyFile 给出，或确认中台 data/.config.yaml 里有 server.auth_key）')
        }
        await sleep(5000)
        continue
      }
      let problem = ''
      try {
        const res = await requestJson(nextUrl, 'GET', key, undefined, pollTimeoutMs, (request) => {
          pollRequest = request
        })
        if (stopped) break
        if (res.status === 200 && res.body?.ok === true) {
          if (lastProblem !== '') {
            lastProblem = ''
            log.info('中台语音任务接口已恢复，继续轮询')
          }
          backoffMs = 2000
          const task = res.body.task
          if (task === null || task === undefined) continue
          if (typeof task.id === 'string' && task.id !== ''
            && typeof task.text === 'string' && task.text.trim() !== '') {
            await runTask(task)
          } else {
            log.warn('忽略格式异常的语音任务（缺 id 或 text）')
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
      await sleep(backoffMs)
      backoffMs = Math.min(backoffMs * 2, 5000)
    }
  }

  /** 插件卸载 / 重载：停轮询、断请求、唤醒等待、结束在途任务。 */
  const cleanup = () => {
    if (stopped) return
    stopped = true
    if (sleepTimer !== null) {
      clearTimeout(sleepTimer)
      sleepTimer = null
    }
    if (sleepResolve !== null) {
      const wake = sleepResolve
      sleepResolve = null
      wake()
    }
    if (pollRequest !== null) {
      const request = pollRequest
      pollRequest = null
      try {
        request.destroy(new Error('插件已停用'))
      } catch {
        // 已关闭。
      }
    }
    if (active !== null) active.finish({ ok: false, error: '插件已停用' })
    if (voiceState.onEvent === onSessionEvent) voiceState.onEvent = null
  }

  log.info(`轮询就绪：${nextUrl.origin}/api/voice-task/next（source=${SOURCE}，wait=${voice.waitSeconds}s，autoApprove=${voice.autoApprove ? '开' : '关'}）`)
  void pollLoop().catch((error) => {
    log.warn(`轮询循环意外退出：${errorText(error)}`)
  })
  return cleanup
}

/**
 * 注册三个监听器；如开启语音呼名，再启动长轮询客户端。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文，随插件卸载自动摘掉监听。
 * @param {object} [config] - 行内配置（cordis.patch.yml 的 config 段）。
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  const log = createLogger(ctx)
  const vlog = createLogger(ctx, 'xiaozhi-voice')
  const state = { key: '', keyFile: '', warnedNoKey: false }
  const voiceState = { sessions: new Set(), onEvent: null }

  if (!settings.enabled) {
    log.info('插件已禁用，不注册监听器')
    return
  }

  const pushFor = (eventKey, detail) => { push(ctx, log, settings, state, eventKey, detail) }
  const isVoiceSession = sessionId => typeof sessionId === 'string' && voiceState.sessions.has(sessionId)

  // 需要授权：审批 answerer 链最外层插一手，记录后原样放行，决策仍归界面。语音会话静默（语音作用域答复者已接管）。
  ctx.on('approval/request', (request, next) => {
    if (isVoiceSession(request?.agent?.session?.id)) return next()
    if (agentEligible(request?.agent, settings)) pushFor('approval', request?.toolName)
    return next()
  }, { prepend: true })

  // 需要选择：提问也走 waterfall，同样只在链最外层旁观，不参与作答。语音会话静默。
  ctx.on('user-questions/request', (request, next) => {
    if (isVoiceSession(request?.agent?.session?.id)) return next()
    if (agentEligible(request?.agent, settings)) pushFor('question', describeQuestions(request))
    return next()
  }, { prepend: true })

  // 一轮完成：语音会话只交给任务收集器，绝不推「DSH任务已完成」；普通会话只认 completed。
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id ?? session?.header?.id
    if (isVoiceSession(sessionId)) {
      try {
        voiceState.onEvent?.(session, event)
      } catch {
        // 语音任务处理失败不影响宿主事件链。
      }
      return
    }
    if (event?.type !== 'turn/end') return
    if (event.data?.reason?.kind !== 'completed') return
    if (!sessionEligible(session, settings)) return
    pushFor('done')
  })

  const suffix = `子代理${settings.includeSubagents ? '也推' : '不推'}${settings.voice.enabled ? '' : '，语音呼名已关'}`
  log.info(`已就绪：${settings.url}（${settings.kind}，${suffix}）`)

  if (settings.voice.enabled) {
    // 宿主没有 agents 服务时不激活，插件其余功能照常。
    ctx.inject(['agents'], voiceCtx => startVoiceClient(voiceCtx, settings, state, vlog, voiceState))
  }
}
