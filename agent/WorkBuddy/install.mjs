#!/usr/bin/env node
/**
 * 把 WorkBuddy 提醒钩子接进 WorkBuddy 的 settings.json（幂等，可回滚）。
 *
 *   node install.mjs              装到用户级（~/.workbuddy/settings.json，所有任务生效）
 *   node install.mjs --project    装到当前项目（<cwd>/.workbuddy/settings.json）
 *   node install.mjs --uninstall  摘掉本插件写入的所有钩子条目
 *   node install.mjs --dry-run    只打印最终配置，不落盘
 *   node install.mjs --with-permission-request
 *                                 额外挂 PermissionRequest 作为授权兜底（自动审批模式下可能误报）
 *
 * 只动 settings.json 里的 hooks 字段；其余键原样保留。写盘前自动备份。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'notify.mjs')

/** 认领标记：凡是 command 里带这个片段的条目都算本插件写的，重装/卸载都按它清。 */
const MARKER = 'agent/WorkBuddy/notify.mjs'

const argv = process.argv.slice(2)
const has = (name) => argv.includes(name)

const scope = has('--project') ? 'project' : 'user'
const uninstall = has('--uninstall')
const dryRun = has('--dry-run')
const withPermissionRequest = has('--with-permission-request')

function settingsPath() {
  if (scope === 'project') return path.join(process.cwd(), '.workbuddy', 'settings.json')
  return path.join(os.homedir(), '.workbuddy', 'settings.json')
}

/** hook 命令里用 node：PATH 里有就用 node，没有就钉死当前解释器路径。 */
function nodeCommand() {
  const quote = (value) => {
    const posix = value.replace(/\\/g, '/')
    return /[\s"']/.test(posix) ? `"${posix}"` : posix
  }
  const node = process.env.WB_NOTIFY_NODE || 'node'
  return `${quote(node)} ${quote(SCRIPT)}`
}

/**
 * 钩子口径（与 notify.mjs 的 classify 一一对应）：
 *   Notification/permission_prompt  → 需要授权（真的弹审批框那一刻）
 *   PreToolUse/AskUserQuestion      → 需要选择
 *   Stop                            → 一轮完成
 */
function buildHooks() {
  const command = nodeCommand()
  const entry = () => [{ type: 'command', command, timeout: 5 }]
  const hooks = {
    Notification: [{ matcher: 'permission_prompt', hooks: entry() }],
    PreToolUse: [{ matcher: '^AskUserQuestion$', hooks: entry() }],
    Stop: [{ hooks: entry() }],
  }
  if (withPermissionRequest) {
    hooks.PermissionRequest = [{ hooks: entry() }]
  }
  return hooks
}

function readSettings(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw new Error(`${file} 不是合法 JSON，先修好它再装：${error.message}`)
  }
}

/** 摘掉所有本插件写入的条目，空数组顺带删掉。 */
function stripOwn(settings) {
  const hooks = settings.hooks
  if (hooks === null || typeof hooks !== 'object') {
    delete settings.hooks
    return settings
  }
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue
    const kept = groups
      .map((group) => {
        if (group === null || typeof group !== 'object' || !Array.isArray(group.hooks)) return group
        const inner = group.hooks.filter((hook) => {
          const command = hook?.command
          return !(typeof command === 'string' && command.includes(MARKER))
        })
        if (inner.length === group.hooks.length) return group
        return inner.length === 0 ? null : { ...group, hooks: inner }
      })
      .filter((group) => group !== null)
    if (kept.length === 0) delete hooks[event]
    else hooks[event] = kept
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks
  return settings
}

/** 把我们的条目并进去（同事件下追加，不动别人的钩子）。 */
function mergeOwn(settings) {
  const hooks = settings.hooks !== null && typeof settings.hooks === 'object' ? settings.hooks : {}
  for (const [event, groups] of Object.entries(buildHooks())) {
    const existing = Array.isArray(hooks[event]) ? hooks[event] : []
    hooks[event] = [...existing, ...groups]
  }
  settings.hooks = hooks
  return settings
}

/** 备份只留最近 3 份，免得每装一次堆一个文件。 */
function pruneBackups(file) {
  const dir = path.dirname(file)
  const base = path.basename(file)
  let names
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(`${base}.bak-notify-`))
  } catch {
    return
  }
  const stale = names.sort().slice(0, Math.max(0, names.length - 3))
  for (const name of stale) {
    try {
      fs.rmSync(path.join(dir, name))
    } catch {
      // 删不掉就算了
    }
  }
}

function main() {
  const file = settingsPath()
  const settings = readSettings(file)
  stripOwn(settings)
  if (!uninstall) mergeOwn(settings)

  const text = `${JSON.stringify(settings, null, 2)}\n`

  if (dryRun) {
    process.stdout.write(`${file}\n${text}`)
    return
  }

  if (!uninstall) {
    if (!fs.existsSync(SCRIPT)) throw new Error(`插件脚本不存在：${SCRIPT}`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
  }

  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${file}.bak-notify-${stamp}`
    fs.copyFileSync(file, backup)
    process.stdout.write(`备份：${backup}\n`)
    pruneBackups(file)
  }

  fs.writeFileSync(file, text)
  const action = uninstall ? '已摘除' : '已接入'
  process.stdout.write(`${action}：${file}\n`)

  if (!uninstall) {
    const events = Object.keys(buildHooks()).join(' / ')
    process.stdout.write(`事件：${events}\n`)
    process.stdout.write(`命令：${nodeCommand()}\n`)
    process.stdout.write(`自检：node "${SCRIPT}" --selftest\n`)
  }
}

try {
  main()
} catch (error) {
  process.stderr.write(`安装失败：${error?.message ?? String(error)}\n`)
  process.exit(1)
}
