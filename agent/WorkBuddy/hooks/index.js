/**
 * WorkBuddy 插件常驻模块（mods）—— 语音呼名在 WorkBuddy 内的执行端。
 *
 * 由 hooks/hooks.json 的 "modules": ["./index.js"] 加载（register(on) 入口）。
 * 桥进程（voice-bridge.mjs，node 常驻）负责长轮询中台并回传；本模块只做三件事：
 *
 *   1. 每 400ms 看一眼 %TEMP%\workbuddy-voice-task.json（桥进程写的任务信箱）；
 *   2. 有任务时先在 WorkBuddy 里执行、拿最终回答文本，写回 %TEMP%\workbuddy-voice-result.json；
 *   3. 若走的是宿主 turn（子代理/提交一轮），任务期间把宿主会话 id 写进
 *      %TEMP%\workbuddy-voice-sessions.json（5 分钟有效），notify.mjs 的 hook 命中后静默，
 *      避免板子先播「WorkBuddy任务已完成」再播答案。
 *
 * ⚠️ 真宿主能力（WorkBuddy 5.13.1 桌面端实测，2026-12-17）：
 * 插件 hooks 模块跑在桌面端内嵌 agent-harness 的 functional hooks 宿主里
 * （`@genie/agent-harness/cli/dist-server/3954.cjs` 的 `createFunctionalHookBindings`）。
 * 该宿主**没有**接 `$.agent.spawn` / `$.prompt.submit` / `$.prompt.fill` / `$.session.send` /
 * `$.tool.call` / `$.command.run`（`host-api.json` 里有文档、但那是完整 mods 宿主 `hostBindings`
 * 才有的能力），调用会得到 `$.xxx is unavailable: the host did not wire this capability`。
 * 真宿主实际接了、且能拿到模型最终文本的入口是 `$.model.complete`（会话自己的模型与登录态、
 * 单次补全、无工具、不走会话 turn → 不触发 Stop 等 hook）。
 *
 * 因此执行策略是「自动分层」：
 *   A. 先按老路线试一次真实 turn（`$.agent.spawn` 后台子任务）；宿主哪天把 `agent.spawn`
 *      接到 functional hooks 宿主上，语音任务就自动恢复「带工具的真实会话」。
 *   （不再回退 `$.prompt.submit`：它会把任务塞进当前会话主轮，任意主轮完成都可能被认领成
 *      语音答案、还会整会话静音误伤用户——muse 评审 Major，2026-12-18 移除。）
 *   B. 宿主拒绝时锁定本次会话不再试，改用 `$.model.complete` 直接问答（当前 5.13.1/5.13.2 真宿主可用）：
 *      工具型任务（读写文件/发消息等）做不了，由系统提示如实说明需在电脑上打开 WorkBuddy。
 *
 * 隔离 realm 红线（与官方内置 mod subscription-gate 一致）：生产加载走隔离通道，
 * 脚本够不到宿主 require/process/global，`import 'node:…'` 会在加载期被拦截。
 * 因此本文件零 node 内建 import，全部经注入的 `$` 能力面触达：
 *   $.fs.read/write、$.env.get（变量名必须是字符串字面量）、$.clock.every、
 *   $.session.id/model、$.model.complete、$.agent.spawn、$.prompt.submit、
 *   $.plugin.name/root、console.error。
 */

const TAG = '[xiaozhi-voice]'
const TICK_MS = 400
const LEASE_MS = 8000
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

/** 真宿主是否接过 agent.spawn / prompt.submit；一旦确认没接，本实例不再重复试。 */
let turnWired = null // null = 还没试过；false = 已确认未接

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

function localNowText() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()]
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}（星期${week}，本机本地时间）`
}

/** `$.model.complete` 的系统提示：语音播报口吻 + 当前时间（模型本身无工具、也未必知道现在几点）。 */
function voiceSystemPrompt() {
  return [
    '你是 WorkBuddy 的语音助手，正在通过智能音箱（小智提醒板）回答用户的口头提问。',
    `当前时间：${localNowText()}。凡涉及“现在/今天/几点/日期”等都以此为准。`,
    '要求：',
    '1. 直接给出最终答案，用中文口语短句，简短自然，适合语音播报；不要 Markdown、列表、代码块、表情符号或颜文字。',
    '2. 不要复述问题，不要输出思考过程或“好的/根据你的问题”之类的开场白。',
    '3. 你当前没有工具权限，看不到工作区文件，也不能执行电脑操作。如果用户要求的是必须动手完成的事（记笔记/写文件/改代码/发消息/查本机数据等），用一句话如实说明“这个需要在电脑上打开 WorkBuddy 来完成”，再给出你能提供的简短建议。',
  ].join('\n')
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

/** 用会话自己的模型做一次无工具补全，直接拿最终回答（5.13.1 真宿主唯一可用的问答入口）。 */
async function runWithModel($, task) {
  const cur = active
  if (cur === null || cur.settled) return
  cur.mode = 'model'
  let res = null
  let failure = ''
  try {
    res = await $.model.complete({
      prompt: String(task.text),
      system: voiceSystemPrompt(),
    })
  } catch (error) {
    failure = errText(error)
  }
  if (cur.settled) return // 期间已超时收尾
  if (res !== null && typeof res === 'object') {
    const answer = typeof res.text === 'string' ? res.text.trim() : ''
    if (res.isAnswered === true && answer !== '') {
      await finish($, { ok: true, text: answer })
      return
    }
    const reason = typeof res.reason === 'string' && res.reason !== '' ? res.reason : 'unknown'
    const detail = typeof res.message === 'string' && res.message !== '' ? `：${res.message.slice(0, 120)}` : ''
    if (failure === '') failure = `模型没有返回文本（${reason}${detail}）`
  }
  if (failure === '') failure = '模型没有返回文本'
  await noteError($, `model.complete 未给出回答：${failure}`)
  await finish($, { ok: false, error: 'WorkBuddy 没给出回答' })
}

/** 在 WorkBuddy 内执行一条语音任务：优先后台子代理真实 turn，宿主没接时回退会话提交一轮，再不行用模型补全。 */
async function runTask($, task) {
  const now = Date.now()
  const sid = sessionId || (await safeSessionId($))
  const autoApprove = task.autoApprove === true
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
  const title = voiceTitle(task.text)

  // A. 真实 turn（仅当宿主接过 agent.spawn / prompt.submit 时可用，见文件头说明）
  if (turnWired !== false) {
    let model = ''
    try {
      model = await $.session.model()
    } catch {
      // 拿不到模型名就让宿主自己填
    }

    let spawn = null
    let spawnErr = ''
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
      spawnErr = errText(error)
    }

    if (spawn && typeof spawn.agentId === 'string' && spawn.agentId !== '') {
      turnWired = true
      active.agentId = spawn.agentId
      // 静默窗口只到本次任务截止（≤55s），不再整会话长静默（muse 评审 Major）
      await markSession($, sid, Math.max(now + 1000, deadlineAt))
      console.error(`${TAG} 任务 ${task.id.slice(0, 8)} 已交给后台子任务「${title}」（agent=${spawn.agentId}）`)
      return
    }

    const deny = spawn && typeof spawn.deny === 'string' ? spawn.deny : ''
    const spawnReason = spawnErr !== '' ? spawnErr : (deny !== '' ? deny : '未返回 agentId')
    if (turnWired === null) {
      // 宿主未接 agent.spawn：锁定不再试真实 turn；也不再回退 prompt.submit
      // （会把任务塞进当前会话主轮，任意主轮完成都可能被认领成语音答案，静音也会误伤用户）。
      turnWired = false
      await noteError($, `后台子代理不可用（${spawnReason}），改用会话模型补全（model.complete）`)
    }
  }

  // B. 宿主未接 agent/prompt：用会话模型直接回答（无工具；不触发 turn/Stop，无需标记会话静默）
  await runWithModel($, task)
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
      if (active.mode !== 'model' && now - active.markedAt > 20_000) {
        await markSession($, active.sessionId, Math.max(now + 1000, active.deadlineAt))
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
    // 后台跑，不 await：模型补全可能耗时数秒，await 会卡住巡检导致心跳停写、别的实例接管并重复执行
    Promise.resolve(runTask($, task)).catch(async (error) => {
      await noteError($, `语音任务执行异常：${errText(error)}`)
      try {
        await finish($, { ok: false, error: '语音任务执行失败' })
      } catch {
        // 忽略
      }
    })
  } catch (error) {
    await noteError($, `巡检异常：${errText(error)}`)
  } finally {
    ticking = false
  }
}

async function start($) {
  if (booted) return
  booted = true
  try {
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
      throw error
    }
  } catch (error) {
    // 启动失败必须复位 booted，否则再也不会重试（muse 评审 Major：永久卡死）
    booted = false
    ctx = null
    throw error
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
      if (ctx !== null) {
        // attach/新事件带来的 $ 与 sessionId 可能已变：始终用最新能力面与当前会话 id，
        // 避免 heartbeat.sessionId / markSession 用成旧会话（muse 评审 Major）。
        ctx.$ = $
        const fresh = await safeSessionId($)
        if (fresh !== '' && fresh !== sessionId) sessionId = fresh
      }
    } catch (error) {
      console.error(`${TAG} 启动失败：${errText(error)}`)
    }
  }

  // 一轮结束：语音任务（子代理或回退的主轮）在这里拿最终回答文本。
  on('turn.complete', async ($, event, next) => {
    await ensureStarted($)
    try {
      const cur = active
      if (cur !== null && !cur.settled && cur.mode !== 'model') {
        const isVoiceAgent = cur.mode === 'agent' && cur.agentId !== '' && event?.agentId === cur.agentId
        if (isVoiceAgent) {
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

  // 语音任务里不让 AskUserQuestion 挂起：拦下来让模型按最稳妥、可逆的方案继续（仅真实 turn 路线会用到）。
  on('classic.PreToolUse', async ($, event, next) => {
    await ensureStarted($)
    try {
      if (active !== null && !active.settled && active.mode !== 'model' && event?.tool_name === 'AskUserQuestion') {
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

  // autoApprove=false：语音任务一旦要授权就立即收尾回报，不干等中台 60 秒超时（仅真实 turn 路线会用到）。
  on('classic.PermissionRequest', async ($, event, next) => {
    await ensureStarted($)
    try {
      if (active !== null && !active.settled && active.mode !== 'model' && active.autoApprove === false) {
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
      turnWired = null
      // 立刻把心跳标成过期，桥不会在会话已结束时派任务
      if (dir !== '') await writeJson($, `${dir}/${HEARTBEAT_FILE}`, { owner: OWNER, at: 0, sessionId: '' })
    } catch (error) {
      console.error(`${TAG} session.end 处理异常：${errText(error)}`)
    }
    return typeof next === 'function' ? next(event) : undefined
  })
}
