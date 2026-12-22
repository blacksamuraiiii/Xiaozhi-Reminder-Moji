#!/usr/bin/env node
/**
 * agent/Deva 安装器：把常驻 watcher 装成登录自启（或手动拉起 / 卸载）。
 *
 * Deva 侧没有像 WorkBuddy hooks / DSH 插件那样的宿主内挂载点，接入件就是一个
 * 常驻 node 进程轮询 ~/.deva/data/chats。这里只管它的启动方式：
 *
 *   node agent\Deva\install.mjs                写 Startup 自启并立即拉起 watcher
 *   node agent\Deva\install.mjs --no-start     只写自启，不立即拉起
 *   node agent\Deva\install.mjs --uninstall    停掉 watcher 并删除自启
 *   node agent\Deva\install.mjs --dry-run      只看会写什么，不落盘
 *
 * 自启是 Startup 文件夹里的隐藏启动器（零提权，与 agent/WorkBuddy、tools/moji-autostart.vbs
 * 同一套路）；watcher 自带单实例锁，重复拉起的新实例会自己退出。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WATCHER = path.join(HERE, 'watcher.mjs')
const VOICE_BRIDGE = path.join(HERE, 'voice-bridge.mjs')
const STARTUP_VBS = 'DevaNotifyWatcher.vbs'
const STARTUP_VBS_VOICE = 'DevaVoiceBridge.vbs'

/** 两个常驻进程的单实例锁（卸载时按锁里的 pid 停进程）。 */
const WATCHER_LOCK = path.join(os.tmpdir(), 'deva-notify-watcher.lock')
const VOICE_LOCK = path.join(os.tmpdir(), 'deva-voice-bridge.lock')

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const uninstall = argv.includes('--uninstall')
const noStart = argv.includes('--no-start')

function nodeBin() {
  return process.env.DEVA_NOTIFY_NODE || process.execPath
}

/** 登录自启的隐藏启动器（Startup 文件夹，零提权）。 */
function startupLauncherPath(name = STARTUP_VBS) {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', name)
}

/**
 * 启动器内容。voice 桥把安装时的 DEVA_VOICE_ENABLED 现值烘进 VBS（PROCESS 环境变量
 * 会被启动的子进程继承）：持久关语音用 `DEVA_VOICE_ENABLED=0 node install.mjs` 重装，
 * 临时关直接 `node voice-bridge.mjs --stop`。
 */
function launcherText(script, comment, extraEnv = {}) {
  const node = nodeBin()
  const lines = [
    "' Xiaozhi Reminder Moji - Deva notify watcher (hidden launcher)",
    `' 登录后隐藏启动常驻进程：${comment}`,
    'Set sh = CreateObject("WScript.Shell")',
  ]
  for (const [name, value] of Object.entries(extraEnv)) {
    lines.push(`sh.Environment("PROCESS")("${name}") = "${value}"`)
  }
  lines.push(`sh.Run """${node}"" ""${script}""", 0, False`, '')
  return lines.join('\r\n')
}

/** 立即拉起常驻脚本（隐藏窗口、脱离当前进程）；脚本自带单实例锁，重复拉起会自己退出。 */
function startScript(script) {
  if (!fs.existsSync(script)) throw new Error(`脚本不存在：${script}`)
  const child = spawn(nodeBin(), [script], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: HERE,
  })
  child.unref()
}

/** 按单实例锁里的 pid 停进程；taskkill 失败时保留锁文件（别把还活着的实例解锁）。 */
function stopByLock(lockFile) {
  let lock = null
  try {
    lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
  } catch {
    return ''
  }
  const pid = Number(lock?.pid)
  if (!Number.isInteger(pid) || pid <= 0) return ''
  try {
    const out = spawnSync('taskkill', ['/PID', String(pid), '/F'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    const status = out.status ?? 1
    if (status === 0) {
      try {
        fs.rmSync(lockFile, { force: true })
      } catch {
        // 删不掉就算了
      }
      return `${out.stdout ?? ''}`.trim()
    }
    return `停止失败（taskkill 退出码 ${status}），保留锁文件`
  } catch (error) {
    return `停止失败：${error?.message ?? String(error)}`
  }
}

/** 停掉 watcher 与语音桥两个常驻进程，返回给用户的汇报文本。 */
function stopProcesses() {
  const reports = [
    ['watcher', WATCHER_LOCK],
    ['语音桥', VOICE_LOCK],
  ]
  const lines = []
  for (const [name, lockFile] of reports) {
    const message = stopByLock(lockFile)
    if (message !== '') lines.push(`${name}：${message}`)
  }
  return lines.join('\n')
}

function installAutostart() {
  const voiceEnv = process.env.DEVA_VOICE_ENABLED === '0' ? { DEVA_VOICE_ENABLED: '0' } : {}
  const written = [
    [startupLauncherPath(STARTUP_VBS), launcherText(WATCHER, '轮询 ~/.deva/data/chats 会话落盘，把 Deva 的审批/提问/完成三事件推到小智提醒板（agent/Deva/notify.mjs）')],
    [startupLauncherPath(STARTUP_VBS_VOICE), launcherText(VOICE_BRIDGE, '长轮询中台语音任务（问一下 Deva …），经 Deva 手机版远程通道投递执行并回传（agent/Deva/voice-bridge.mjs）', voiceEnv)],
  ]
  for (const [file, text] of written) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return written.map(([file]) => file)
}

function removeAutostart() {
  const removed = []
  for (const name of [STARTUP_VBS, STARTUP_VBS_VOICE]) {
    const file = startupLauncherPath(name)
    if (!fs.existsSync(file)) continue
    fs.rmSync(file, { force: true })
    removed.push(file)
  }
  return removed
}

/** 判断单实例锁当前是否锁着一个活着的进程（tasklist 探测 pid 是否存在）。 */
function processAlive(lockFile) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    const pid = Number(lock?.pid)
    if (!Number.isInteger(pid) || pid <= 0) return false
    const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    return (out.stdout ?? '').includes(String(pid))
  } catch {
    return false
  }
}

function main() {
  if (uninstall) {
    const stopped = stopProcesses()
    if (stopped) process.stdout.write(`${stopped}\n`)
    // R6：还有进程活着（taskkill 停不掉）时不删自启——下次登录它们还会被拉起来。
    if (processAlive(WATCHER_LOCK) || processAlive(VOICE_LOCK)) {
      process.stdout.write('仍有常驻进程停不掉，保留自启（请手工处理后再 --uninstall）\n')
      return
    }
    const removed = removeAutostart()
    if (removed.length > 0) {
      for (const file of removed) process.stdout.write(`已删除自启：${file}\n`)
    } else {
      process.stdout.write('本来就没有自启，无需删除\n')
    }
    return
  }

  if (dryRun) {
    process.stdout.write(`[dry-run] 会写自启：${startupLauncherPath(STARTUP_VBS)}\n${launcherText(WATCHER, '（watcher 说明见 launcherText 调用处）')}`)
    process.stdout.write(`[dry-run] 会写自启：${startupLauncherPath(STARTUP_VBS_VOICE)}\n${launcherText(VOICE_BRIDGE, '（语音桥说明见 launcherText 调用处）', process.env.DEVA_VOICE_ENABLED === '0' ? { DEVA_VOICE_ENABLED: '0' } : {})}`)
    if (!noStart) {
      process.stdout.write(`[dry-run] 会立即拉起：${WATCHER}\n[dry-run] 会立即拉起：${VOICE_BRIDGE}\n`)
    }
    return
  }

  const files = installAutostart()
  for (const file of files) process.stdout.write(`已写自启：${file}\n`)
  if (!noStart) {
    startScript(WATCHER)
    startScript(VOICE_BRIDGE)
    process.stdout.write('已拉起 watcher 与语音桥（日志见 %TEMP%\\deva-notify.log / deva-voice.log，需 DEVA_NOTIFY_DEBUG=1）\n')
  }
}

main()
