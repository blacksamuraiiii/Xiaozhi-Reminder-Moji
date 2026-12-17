/**
 * WorkBuddy 插件常驻模块（mods）—— 语音呼名在 WorkBuddy 内的执行端。
 *
 * 由 hooks/hooks.json 的 "modules": ["./index.js"] 加载（register(on) 入口）。
 * 桥进程（voice-bridge.mjs，node 常驻）负责长轮询中台并回传；本模块只做三件事：
 *
 *   1. 每 400ms 看一眼 %TEMP%\workbuddy-voice-task.json（桥进程写的任务信箱）；
 *   2. 有任务时用宿主 API `$.agent.spawn` 在当前会话里起一条后台子代理任务
 *      （描述 = `语音：<首段>`，独立上下文、不碰输入框/焦点），等它的 turn.complete
 *      拿到最终回答文本，写回 %TEMP%\workbuddy-voice-result.json；
 *   3. 任务期间把宿主会话 id 写进 %TEMP%\workbuddy-voice-sessions.json（5 分钟有效），
 *      notify.mjs 的 hook 命中后静默，避免板子先播「WorkBuddy任务已完成」再播答案。
 *
 * 隔离 realm 红线（与官方内置 mod subscription-gate 一致）：生产加载走隔离通道，
 * 脚本够不到宿主 require/process/global，`import 'node:…'` 会在加载期被拦截。
 * 因此本文件零 node 内建 import，全部经注入的 `$` 能力面触达：
 *   $.fs.read/write、$.env.get（变量名必须是字符串字面量）、$.clock.every、
 *   $.session.id/model、$.agent.spawn、$.prompt.submit、$.plugin.name/root、console.error。
 *
 * 能力边界（实测 WorkBuddy 5.13.1 的 host-api.json）：插件 API 没有「新建会话」，
 * 只能在当前会话里起子代理（agent.spawn）或提交一轮（prompt.submit）。所以语音任务
 * 以「子代理任务」形式落在当前活跃会话里，标题 `语音：…`，不新建会话条目。
 */

const TAG = '[xiaozhi-voice]'
const TICK_MS = 400
const LEASE_MS = 3000
const SESSION_TTL_MS = 5 * 60 * 1000
const HEARTBEAT_FILE = 'workbuddy-voice-mod.json'
const TASK_FILE = 'workbuddy-voice-task.json'
const RESULT_FILE = 'workbuddy-voice-result.json'
const SESSIONS_FILE = 'workbuddy-voice-sessions.json'
const ERROR_FILE = 'workbuddy-voice-error.json'

/** 本模块实例的租约标识：同一台机器多个会话引擎都加载插件时，只有租约持有者干活。 */
const OWNER = `mod-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`

let booted = false
let ctx = null
let active = null
let lastTaskId = ''
let sessionId = ''
let dir = ''
let timer = null
let lastHeartbeatWrite = 0
let ticking = false

function errText(error) {
  const message = error?.message
  return typeof message === 'string' && message !== '' ? message : String(error)
}

/** 语音任务标题：`语音：<用户内容首段>`（取第一行，去尾部标点，超 24 字截断）。 */
function voiceTitle(text) {
  const raw = typeof text === 'string' ? text : ''
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s !== '') ?? ''
  let head = line.replace(/[\s，。！？、；：,.!?;:]+$/u, '')
  if (head === '') head = '语音任务'
  if (head.length > 24) head = `${head.slice(0, 24)}…`
  return `语音：${head}`
}

async function readJson($, file) {
  try {
    const text = await $.fs.read(file)
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function writeJson($, file, value) {
  try {
    await $.fs.write(file, JSON.stringify(value))
  } catch (error) {
    console.error(`${TAG} 写状态文件失败（${file.split(/[\\/]/).pop()}）：${errText(error)}`)
  }
}

/** 诊断尾巴：同时写 console.error 与 %TEMP%\\workbuddy-voice-error.json（宿主不采集 console 时还能取证）。 */
async function noteError($, message) {
  const text = `${new Date().toISOString()} ${String(message).slice(0, 600)}`
  console.error(`${TAG} ${text}`)
  if (dir !== '') {
    try {
      await writeJson($, `${dir}/${ERROR_FILE}`, { at: Date.now(), text })
    } catch {
      // 忽略
    }
  }
}

/** 标记语音会话（读改写，顺带清过期）；notify.mjs 的 hook 读同一张表。 */
async function markSession($, sid, expiresAt) {
  if (!sid) return
  const table = (await readJson($, `${dir}/${SESSIONS_FILE}`)) ?? {}
  const now = Date.now()
  for (const key of Object.keys(table)) {
    if (!(Number(table[key]) > now)) delete table[key]
  }
  table[sid] = expiresAt
  await writeJson($, `${dir}/${SESSIONS_FILE}`, table)
}

async function unmarkSession($, sid) {
  if (!sid) return
  const table = (await readJson($, `${dir}/${SESSIONS_FILE}`)) ?? {}
  if (!(sid in table)) return
  delete table[sid]
  await writeJson($, `${dir}/${SESSIONS_FILE}`, table)
}

/** 写结果信箱并清语音会话标记（幂等，只生效一次）。 */
async function finish($, result) {
  const cur = active
  if (cur === null || cur.settled) return
  cur.settled = true
  await writeJson($, `${dir}/${RESULT_FILE}`, {
    id: cur.taskId,
    ok: result?.ok === true,
    text: typeof result?.text === 'string' ? result.text : '',
    error: typeof result?.error === 'string' ? result.error : '',
    at: Date.now(),
  })
  await unmarkSession($, cur.sessionId)
  if (result?.ok === true) console.error(`${TAG} 任务 ${cur.taskId.slice(0, 8)} 完成（${String(result.text ?? '').trim().length} 字）`)
  else console.error(`${TAG} 任务 ${cur.taskId.slice(0, 8)} 结束：${result?.error ?? '未完成'}`)
  active = null
}

/** 在 WorkBuddy 内执行一条语音任务：优先后台子代理，宿主拒绝时回退 prompt.submit。 */
async function runTask($, task) {
  const now = Date.now()
  const sid = sessionId || (await safeSessionId($))
  const autoApprove = task.autoApprove !== false
  const deadlineAt = Number.isFinite(Number(task.deadlineAt)) ? Number(task.deadlineAt) : now + 55_000
  active = {
    taskId: task.id,
    agentId: '',
    sessionId: sid,
    deadlineAt,
    autoApprove,
    mode: 'agent',
    markedAt: now,
    settled: false,
  }
  await markSession($, sid, now + SESSION_TTL_MS)
  const title = voiceTitle(task.text)

  let model = ''
  try {
    model = await $.session.model()
  } catch {
    // 拿不到模型名就让宿主自己填
  }

  let spawn = null
  try {
    spawn = await $.agent.spawn({
      tool_use_id: `voice-${task.id}`,
      prompt: String(task.text),
      description: title,
      subagentType: 'general-purpose',
      provider: { plugin: ctx.name, tier: 'user' },
      parentModel: typeof model === 'string' ? model : '',
      background: true,
      fork: false,
      ...(autoApprove ? { permissionMode: 'bypassPermissions' } : {}),
    })
  } catch (error) {
    await noteError($, `agent.spawn 调用失败：${errText(error)}`)
  }

  if (spawn && typeof spawn.agentId === 'string' && spawn.agentId !== '') {
    active.agentId = spawn.agentId
    console.error(`${TAG} 任务 ${task.id.slice(0, 8)} 已交给后台子任务「${title}」（agent=${spawn.agentId}）`)
    return
  }

  const deny = spawn && typeof spawn.deny === 'string' ? spawn.deny : ''
  await noteError($, `后台子代理不可用${deny === '' ? '（未返回 agentId）' : `（deny: ${deny}）`}，回退为当前会话提交一轮`)

  try {
    active.mode = 'prompt'
    await $.prompt.submit({
      text: String(task.text),
      wait: false,
      origin: { kind: 'plugin', name: ctx.name },
    })
  } catch (error) {
    await noteError($, `prompt.submit 调用失败：${errText(error)}`)
    await finish($, { ok: false, error: 'WorkBuddy 无法执行语音任务' })
  }
}

async function safeSessionId($) {
  try {
    const id = await $.session.id()
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

/** 周期巡检：租约/心跳 → 刷新语音会话标记与超时 → 取任务信箱。 */
async function tick() {
  if (ctx === null || ctx.$ === undefined || ticking) return
  ticking = true
  const $ = ctx.$
  try {
    const now = Date.now()
    const heartbeatFile = `${dir}/${HEARTBEAT_FILE}`
    const hb = await readJson($, heartbeatFile)
    const otherOwner = hb !== null && typeof hb.owner === 'string' && hb.owner !== OWNER
    if (otherOwner && now - Number(hb.at ?? 0) < LEASE_MS) return
    if (now - lastHeartbeatWrite >= 1000) {
      lastHeartbeatWrite = now
      await writeJson($, heartbeatFile, { owner: OWNER, at: now, sessionId })
    }

    if (active !== null) {
      if (now - active.markedAt > 20_000) {
        await markSession($, active.sessionId, now + SESSION_TTL_MS)
        active.markedAt = now
      }
      if (now >= active.deadlineAt) {
        console.error(`${TAG} 任务 ${active.taskId.slice(0, 8)} 超时，结束并回报`)
        await finish($, { ok: false, error: '超时' })
      }
      return
    }

    const task = await readJson($, `${dir}/${TASK_FILE}`)
    if (task === null || typeof task.id !== 'string' || task.id === '' || task.id === lastTaskId) return
    if (typeof task.text !== 'string' || task.text.trim() === '') return
    lastTaskId = task.id
    if (Number.isFinite(Number(task.deadlineAt)) && now >= Number(task.deadlineAt)) return
    await runTask($, task)
  } catch (error) {
    await noteError($, `巡检异常：${errText(error)}`)
  } finally {
    ticking = false
  }
}

async function start($) {
  if (booted) return
  booted = true
  const temp = await $.env.get('TEMP')
  const tmp = await $.env.get('TMP')
  dir = typeof temp === 'string' && temp.trim() !== ''
    ? temp.trim().replace(/[\\/]+$/, '')
    : (typeof tmp === 'string' && tmp.trim() !== ''
        ? tmp.trim().replace(/[\\/]+$/, '')
        : `${$.plugin.root}/.voice-state`)
  ctx = { $, name: typeof $.plugin?.name === 'string' ? $.plugin.name : 'workbuddy-xiaozhi-notify' }
  sessionId = await safeSessionId($)
  console.error(`${TAG} 插件模块已加载（会话 ${sessionId.slice(0, 8) || '未知'}，状态目录 ${dir}）`)
  try {
    timer = $.clock.every(TICK_MS, () => {
      void tick()
    })
  } catch (error) {
    console.error(`${TAG} 启动巡检定时器失败：${errText(error)}`)
  }
}

/**
 * 插件入口：宿主加载模块时调用一次，传入事件注册函数 on。
 * @param {(name: string, handler: Function, options?: object) => void} on
 */
export function register(on) {
  // 任意事件到达时顺手把巡检/心跳顶起来：重启 WorkBuddy 后（例如恢复旧会话）不一定再发 session.start。
  const ensureStarted = async ($) => {
    try {
      await start($)
    } catch (error) {
      console.error(`${TAG} 启动失败：${errText(error)}`)
    }
  }

  // 一轮结束：语音任务（子代理或回退的主轮）在这里拿最终回答文本。
  on('turn.complete', async ($, event, next) => {
    await ensureStarted($)
    try {
      const cur = active
      if (cur !== null && !cur.settled) {
        const isVoiceAgent = cur.mode === 'agent' && cur.agentId !== '' && event?.agentId === cur.agentId
        const isFallbackTurn = cur.mode === 'prompt' && !event?.agentId
        if (isVoiceAgent || isFallbackTurn) {
          if (event?.isAborted === true || event?.reason === 'refusal') {
            await finish($, { ok: false, error: 'WorkBuddy 中止了这轮任务' })
          } else {
            const answer = typeof event?.answer === 'string' ? event.answer.trim() : ''
            if (answer === '') await finish($, { ok: false, error: 'WorkBuddy 没有给出文本回答' })
            else await finish($, { ok: true, text: answer })
          }
        }
      }
    } catch (error) {
      console.error(`${TAG} turn.complete 处理异常：${errText(error)}`)
    }
    return typeof next === 'function' ? next(event) : undefined
  })

  // 语音任务里不让 AskUserQuestion 挂起：拦下来让模型按最稳妥、可逆的方案继续。
  on('classic.PreToolUse', async ($, event, next) => {
    await ensureStarted($)
    try {
      if (active !== null && !active.settled && event?.tool_name === 'AskUserQuestion') {
        console.error(`${TAG} 拦截语音任务里的提问（AskUserQuestion），让模型自行决断`)
        return {
          permissionDecision: 'deny',
          permissionDecisionReason: '当前是语音呼名任务，用户不在界面前、无法作答。请按最稳妥、可逆的默认方案继续；确实需要用户决定的事项写进最终回答里，由语音播报。',
        }
      }
    } catch (error) {
      console.error(`${TAG} PreToolUse 拦截异常：${errText(error)}`)
    }
    return typeof next === 'function' ? next(event) : undefined
  })

  // autoApprove=false：语音任务一旦要授权就立即收尾回报，不干等中台 60 秒超时。
  on('classic.PermissionRequest', async ($, event, next) => {
    await ensureStarted($)
    try {
      if (active !== null && !active.settled && active.autoApprove === false) {
        console.error(`${TAG} 语音任务请求授权（autoApprove=false），立即结束并回报`)
        await finish($, { ok: false, error: '需要你授权，请到电脑上确认' })
      }
    } catch (error) {
      console.error(`${TAG} PermissionRequest 处理异常：${errText(error)}`)
    }
    return typeof next === 'function' ? next(event) : undefined
  })

  // 会话开始 / 恢复已有会话 / 用户在会话里发消息：都拿到 $ 能力面并确保巡检已起。
  on('session.start', async ($, event, next) => {
    await ensureStarted($)
    return typeof next === 'function' ? next(event) : undefined
  })
  on('session.attach', async ($, event, next) => {
    await ensureStarted($)
    return typeof next === 'function' ? next(event) : undefined
  })
  on('prompt.submit', async ($, event, next) => {
    await ensureStarted($)
    return typeof next === 'function' ? next(event) : undefined
  })

  // 会话结束：在途语音任务立即收尾，别让桥进程等到超时；重置 booted 让下个会话可重新起巡检。
  on('session.end', async ($, event, next) => {
    try {
      if (active !== null && !active.settled) await finish($, { ok: false, error: 'WorkBuddy 会话已结束' })
      if (timer !== null) {
        try {
          timer.cancel?.()
        } catch {
          // 忽略
        }
        timer = null
      }
      booted = false
      ctx = null
      lastHeartbeatWrite = 0
      sessionId = ''
      // 立刻把心跳标成过期，桥不会在会话已结束时派任务
      if (dir !== '') await writeJson($, `${dir}/${HEARTBEAT_FILE}`, { owner: OWNER, at: 0, sessionId: '' })
    } catch (error) {
      console.error(`${TAG} session.end 处理异常：${errText(error)}`)
    }
    return typeof next === 'function' ? next(event) : undefined
  })
}
