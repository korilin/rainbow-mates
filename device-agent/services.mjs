import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { check, home, statusLabel, agentLabel } from './config.mjs'

const exec = promisify(execFile)
const mac = process.platform === 'darwin'
const launch = '/bin/launchctl'
const systemctl = '/usr/bin/systemctl'
const options = { timeout:6000, maxBuffer:128 * 1024 }
const target = item => 'gui/' + process.getuid() + '/' + item.label
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,120}$/.test(id)
const validRoles = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && id && id.length <= 150)
const manager = {
  async running(item) {
    if (mac) {
      const {stdout} = await exec(launch, ['print', target(item)], options)
      return /^\s*state = running\s*$/m.test(stdout)
    }
    const {stdout} = await exec(systemctl, ['--user', 'show', '--property=ActiveState', '--value', item.label], options)
    return stdout.trim() === 'active'
  },
  async start(item) {
    if (mac) await exec(launch, ['kickstart', target(item)], options)
    else await exec(systemctl, ['--user', 'start', item.label], options)
  },
  async healthy(item, signal) {
    if (!item.health) return null
    try {
      const response = await fetch(item.health, { redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(1600)]) })
      await response.body?.cancel()
      return response.ok && (item.id !== 'device-status' || response.headers.get('x-rainbow-service') === 'device-status')
    } catch { return false }
  }
}

export function redact(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/-----BEGIN[^\n]*PRIVATE KEY-----[\s\S]*/g, '[已隐藏]')
    .replace(/(?:authorization|cookie|bearer|private[-_ ]?key|secret|password|token|api[-_ ]?key|session[-_ ]?id).*$/gim, '[已隐藏]')
    .replace(/[\w+/=-]{32,}/g, '[已隐藏]')
    .replace(/\/(?:Users|home|Volumes|var|private|opt|etc|tmp)\/\S+/g, '[本机路径]')
}
async function readLogs(path) {
  check(realpathSync(path) === path && lstatSync(path).isFile(), '日志路径无效')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    check(info.isFile() && info.uid === process.getuid(), '日志权限无效')
    const bytes = Buffer.alloc(Math.min(info.size, 8192))
    const {bytesRead} = await file.read(bytes, 0, bytes.length, info.size - bytes.length)
    const lines = bytes.subarray(0, bytesRead).toString('utf8').split('\n')
    if (info.size > bytes.length) lines.shift()
    return redact(lines.slice(-60).join('\n')).slice(-4000)
  } finally { await file.close() }
}

export function createServices(config, control = manager) {
  const items = new Map()
  const resources = []
  function add(resource) {
    check(validId(resource.id) && typeof resource.name === 'string' && resource.name.trim() && resource.name.length <= 120
      && !resources.some(x => x.id === resource.id), '设备资源标识无效或重复')
    resources.push(resource)
  }
  const status = { id:'device-status', name:'设备状态页', label:statusLabel + (mac ? '' : '.service'),
    health:'http://127.0.0.1:' + config.statusPort + '/health', log:join(home, 'status.log'), operators:config.statusOperators }
  for (const item of [status, ...config.services]) {
    check(typeof item.label === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,180}$/.test(item.label) &&
      !item.label.startsWith(agentLabel) && (item === status || !item.label.startsWith(statusLabel)), '服务管理器标签无效')
    check(validRoles(item.operators) && (!item.readers || validRoles(item.readers)), '服务授权列表无效')
    if (item.health) {
      const url = new URL(item.health)
      check(url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname) &&
        !url.username && !url.password, '服务健康检查仅允许本机 HTTP 地址')
    }
    if (item.log) check(isAbsolute(item.log), '日志需要绝对路径')
    const actions = ['status']
    if (item.operators.length) actions.push('ensure_running')
    if (item.log) actions.push('logs')
    add({ id:item.id, name:item.name, kind:'service', actions })
    items.set(item.id, item)
  }
  for (const {id, name, writeAccess} of config.workspaces)
    add({ id, name, kind:'workspace', writeAccess:writeAccess === true, actions:writeAccess === true ? ['read','write'] : ['read'] })

  async function perform(payload, signal) {
    const { resourceId, action, roleId, expiresAt } = payload
    const item = items.get(resourceId)
    check(item && typeof roleId === 'string' && roleId.length > 0 && (!item.readers || item.readers.includes(roleId) ||
      item.operators.includes(roleId)), '未授权访问此服务')
    const fresh = () => {
      signal.throwIfAborted()
      check(Number.isSafeInteger(expiresAt) && Date.now() < expiresAt, '操作已过期')
    }
    fresh()
    if (action === 'logs') {
      check(item.log && item.operators.includes(roleId), '未授权读取日志')
      return {logs:await readLogs(item.log), observedAt:Date.now()}
    }
    check(action === 'status' || (action === 'ensure_running' && item.operators.includes(roleId)), '未授权的服务操作')
    async function observe() {
      const running = await control.running(item)
      const healthy = running ? await control.healthy(item,signal) : (item.health ? false : null)
      return {running, healthy, observedAt:Date.now()}
    }
    let observed = await observe()
    if (action === 'status') return observed
    const started = !observed.running
    if (started) {
      fresh()
      await control.start(item)
    }
    const deadline = Math.min(Date.now()+10000, expiresAt)
    while ((!observed.running || observed.healthy === false) && Date.now() < deadline) {
      await delay(200, undefined, {signal})
      observed = await observe()
    }
    return {...observed, started, ok:observed.running && observed.healthy !== false}
  }
  return { resources, perform }
}
