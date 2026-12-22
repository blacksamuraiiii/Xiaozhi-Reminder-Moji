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
const STARTUP_VBS = 'DevaNotifyWatcher.vbs'

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const uninstall = argv.includes('--uninstall')
const noStart = argv.includes('--no-start')

function nodeBin() {
  return process.env.DEVA_NOTIFY_NODE || process.execPath
}

/** 登录自启的隐藏启动器（Startup 文件夹，零提权）。 */
function startupLauncherPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', STARTUP_VBS)
}

function launcherText() {
  const node = nodeBin()
  return [
    "' Xiaozhi Reminder Moji - Deva notify watcher (hidden launcher)",
    "' 登录后隐藏启动常驻 watcher：轮询 ~/.deva/data/chats 会话落盘，",
    "' 把 Deva 的审批/提问/完成三事件推到小智提醒板（agent/Deva/notify.mjs）。",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run """${node}"" ""${WATCHER}""", 0, False`,
    '',
  ].join('\r\n')
}

/** 立即拉起 watcher（隐藏窗口、脱离当前进程）；已有实例时新实例会自己退出。 */
function startWatcher() {
  if (!fs.existsSync(WATCHER)) throw new Error(`watcher 脚本不存在：${WATCHER}`)
  const child = spawn(nodeBin(), [WATCHER], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: HERE,
  })
  child.unref()
}

/** 按单实例锁里的 pid 停掉 watcher；taskkill 失败时保留锁文件（别把还活着的实例解锁）。 */
function stopWatcher() {
  const lockFile = path.join(os.tmpdir(), 'deva-notify-watcher.lock')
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
    return `停止 watcher 失败（taskkill 退出码 ${status}），保留锁文件`
  } catch (error) {
    return `停止 watcher 失败：${error?.message ?? String(error)}`
  }
}

function installAutostart() {
  const vbs = startupLauncherPath()
  fs.mkdirSync(path.dirname(vbs), { recursive: true })
  fs.writeFileSync(vbs, launcherText())
  return vbs
}

function removeAutostart() {
  const vbs = startupLauncherPath()
  if (!fs.existsSync(vbs)) return false
  fs.rmSync(vbs, { force: true })
  return true
}

/** 判断单实例锁当前是否锁着一个活着的 watcher（tasklist 探测 pid 是否存在）。 */
function watcherAlive() {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'deva-notify-watcher.lock'), 'utf8'))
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
    const stopped = stopWatcher()
    if (stopped) process.stdout.write(`${stopped}\n`)
    // R6：watcher 还活着（taskkill 停不掉）时不删自启——下次登录它还会被拉起来。
    if (watcherAlive()) {
      process.stdout.write('watcher 进程停不掉，保留自启（请手工处理后再 --uninstall）\n')
      return
    }
    if (removeAutostart()) {
      process.stdout.write(`已删除自启：${startupLauncherPath()}\n`)
    } else {
      process.stdout.write('本来就没有自启，无需删除\n')
    }
    return
  }

  if (dryRun) {
    process.stdout.write(`[dry-run] 会写自启：${startupLauncherPath()}\n${launcherText()}`)
    if (!noStart) process.stdout.write(`[dry-run] 会立即拉起：${WATCHER}\n`)
    return
  }

  const vbs = installAutostart()
  process.stdout.write(`已写自启：${vbs}\n`)
  if (!noStart) {
    startWatcher()
    process.stdout.write('已拉起 watcher（日志见 %TEMP%\\deva-notify.log，需 DEVA_NOTIFY_DEBUG=1）\n')
  }
}

main()
