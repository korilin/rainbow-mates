import { existsSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { home, configFile, check, checkDirectory, saveJSON, readConfig, endpoint, initialConfig, credential, workspaces } from './config.mjs'
import { createServices } from './services.mjs'
import { install, uninstall, restart } from './install.mjs'
import { cachedModel, modelWeights } from '../partner-server/memory/encoder.mjs'
import { findRuntime } from '../partner-server/runtime/runtimes.mjs'
import { runAgent } from './agent.mjs'

process.umask(0o077)
async function main(command, args) {
  checkDirectory(home)
  if (command === 'pair') {
    const base = endpoint(args[0])
    const name = args[1] || hostname()
    check(!existsSync(configFile) || args.includes('--replace'), '本机已配对。先撤销旧设备权限，再传入 --replace 重新配对。')
    check(name.trim() && name.length <= 80,'设备名无效')
    if (process.stdin.isTTY) process.stderr.write('输入一次性设备配对码后回车\n')
    const input = createInterface({input:process.stdin, terminal:false})
    const code = (await input[Symbol.asyncIterator]().next()).value?.trim()
    input.close()
    check(code && code.length <= 128,'请通过标准输入提供一次性配对码')
    const response = await fetch(base + '/v3/pair', {method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
      headers:{'content-type':'application/json'},body:JSON.stringify({kind:'agent',name,code})})
    check(response.ok,'配对失败，请检查配对码类型、时效与服务地址。HTTP ' + response.status)
    const {deviceId,accountId,token} = await response.json()
    const config = initialConfig(base,name,deviceId,accountId)
    credential(config,token)
    saveJSON(configFile,config)
    console.log('已配对',name,deviceId)
    return
  }
  if (command === 'run') return runAgent()
  if (command === 'uninstall') {
    uninstall()
    console.log('服务已卸载，保留本机配置和操作记录。可在客户端撤销设备访问。')
    return
  }
  const config = readConfig()
  const {resources} = createServices(config)
  if (command === 'status') {
    const state = join(home,'state.json')
    const last = existsSync(state) && JSON.parse(readFileSync(state,'utf8'))
    console.log(JSON.stringify({name:config.name,deviceId:config.deviceId,base:config.base,
      state:last && last.deviceId === config.deviceId && last.at > Date.now()-60000 ? last.state : 'offline',
      resources,runtimes:Object.keys(config.runtimes),encoder:config.encoder,configFile},null,2))
    return
  }
  if (command === 'enable' || command === 'disable') {
    for (const type of args) {
      check(['codex','deepseek','encoder'].includes(type),'未知能力')
      const enable = command === 'enable'
      if (type === 'encoder') {
        check(!enable || existsSync(join(config.modelDirectory || cachedModel(),modelWeights)), '缺少编码模型，请先 npm run setup:partner-model')
        config.encoder = enable
      } else if (enable) {
        const binary = findRuntime(type)
        check(binary,'未找到本机已安装的 ' + type)
        config.runtimes[type] = binary
      } else delete config.runtimes[type]
    }
    const {dataDirectory,...updated} = config
    saveJSON(configFile,updated)
    console.log('配置已更新，请执行 install 或 restart 生效')
    return
  }
  check(['check','install','restart'].includes(command),'用法: node device-agent/cli.mjs pair|check|install|status|enable|disable|restart|uninstall')
  check(credential(config)?.length >= 16,'缺少合法凭证')
  workspaces(config)
  if (command === 'install') install()
  if (command === 'restart') restart()
  console.log(command, '完成', configFile)
}
main(process.argv[2],process.argv.slice(3)).catch(error=>{
  console.error(error.message)
  process.exitCode=1
})
