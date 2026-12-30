import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const home = process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Rainbow Mates Agent')
  : join(homedir(), '.local', 'share', 'rainbow-mates-agent')
export const configFile = join(home, 'config.json')
export const statusLabel = 'build.rainbowdeskmates.device-status'
export const agentLabel = 'build.rainbowdeskmates.device-agent'
export const check = (ok, message) => { if (!ok) throw new Error(message) }
const checkText = (s, n) => typeof s === 'string' && s.length > 0 && s.length <= n && !/[\x00-\x1f]/u.test(s)
export function checkDirectory(path) {
  mkdirSync(path, { recursive:true, mode:0o700 })
  const st = lstatSync(path)
  check(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077), 'Agent 目录必须属于当前用户，权限 0700')
}
export function saveJSON(file, value) {
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode:0o600, flag:'wx' })
  renameSync(temp, file)
}
export function endpoint(base) {
  const url = new URL(base)
  check((url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) &&
    !url.username && !url.password && url.href === url.origin + '/', '请输入 HTTPS 根地址')
  return url.origin
}
export function initialConfig(base, name, deviceId, accountId) {
  check(checkText(name, 80) && checkText(accountId, 150) && /^[A-Za-z0-9._:-]{1,150}$/.test(deviceId), '设备身份信息无效')
  return { base:endpoint(base), name, deviceId, accountId, statusPort:47825, statusOperators:['user'],
    runtimes:{}, encoder:false, services:[], workspaces:[] }
}
export function readConfig() {
  const st = lstatSync(configFile)
  check(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o077), 'config.json 必须属于当前用户，权限 0600')
  const c = JSON.parse(readFileSync(configFile, 'utf8'))
  initialConfig(c.base, c.name, c.deviceId, c.accountId)
  check(Number.isInteger(c.statusPort) && c.statusPort > 1023 && c.statusPort < 65536, '设备状态页端口无效')
  for (const [type, binary] of Object.entries(c.runtimes)) {
    check(['codex', 'deepseek'].includes(type) && isAbsolute(binary), '运行时配置无效')
    accessSync(binary, constants.X_OK)
  }
  return { ...c, dataDirectory:home }
}
export function workspaces(config) {
  const roots = new Map()
  for (const item of config.workspaces) {
    check(isAbsolute(item.path) && realpathSync(item.path) === item.path && statSync(item.path).isDirectory() &&
      !roots.has(item.id), '工作区必须是唯一的真实绝对路径')
    check(item.path !== '/' && item.path !== homedir() && !home.startsWith(item.path + '/') &&
      !item.path.startsWith(home + '/') && item.path !== home, '禁止将主目录或设备凭证目录用作工作区')
    const {dev, ino} = statSync(item.path)
    roots.set(item.id, { ...item, dev, ino })
  }
  const sandbox = join(config.dataDirectory || home, 'empty-workspace')
  checkDirectory(sandbox)
  return (id, writeAccess = false) => {
    if (!id && !writeAccess) {
      checkDirectory(sandbox)
      return sandbox
    }
    const item = roots.get(id)
    check(item && (!writeAccess || item.writeAccess === true), '工作区未授权')
    const st = lstatSync(item.path)
    check(st.dev === item.dev && st.ino === item.ino && st.isDirectory() && realpathSync(item.path) === item.path,
      '工作区已变更，需重新确认')
    return item.path
  }
}
export function credential(config, value) {
  const path = join(home,'credential.json')
  if (value !== undefined) {
    check(/^[a-zA-Z0-9+_.:/=-]{16,4096}$/.test(value),'设备凭证无效')
    saveJSON(path,{base:config.base, account:config.deviceId, token:value})
  }
  const st=lstatSync(path)
  check(st.isFile() && st.uid===process.getuid() && !(st.mode & 0o077),'凭证文件必须归当前用户所有，权限为 0600')
  const entry=JSON.parse(readFileSync(path,'utf8'))
  check(entry.base===config.base && entry.account===config.deviceId && typeof entry.token==='string','设备凭证与服务器不匹配')
  return entry.token
}
