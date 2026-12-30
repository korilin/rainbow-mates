import { existsSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { githubLogin } from '../shared/github-login.mjs'
import { home, configFile, check, checkDirectory, saveJSON, readConfig, endpoint, initialConfig, credential, workspaces } from './config.mjs'
import { createServices } from './services.mjs'
import { install, uninstall, restart } from './install.mjs'
import { cachedModel, modelWeights } from '../partner-server/memory/encoder.mjs'
import { findRuntime } from '../partner-server/runtime/runtimes.mjs'
import { runAgent } from './agent.mjs'

process.umask(0o077)
async function main(command, args) {
  checkDirectory(home)
  if (command === 'login') {
    const base = endpoint(args[0])
    const name = args[1] || hostname()
    check(!existsSync(configFile) || args.includes('--replace'), '本机已登录。请先撤销旧设备，再传入 --replace 重新登录。')
    check(name.trim() && name.length <= 80,'设备名无效')
    console.log('请在浏览器中使用 GitHub 登录。')
    const {deviceId,accountId,token}=await githubLogin(base,'agent',name)
    const config = initialConfig(base,name,deviceId,accountId)
    if(existsSync(configFile)){
      const old=readConfig()
      if(old.base===base && old.accountId===accountId){
        for(const field of ['runtimes','encoder','services','workspaces','statusPort','statusOperators','modelDirectory'])
          if(old[field]!==undefined)config[field]=old[field]
      }
    }
    credential(config,token)
    saveJSON(configFile,config)
    console.log('已登录',name,deviceId)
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
  check(['check','install','restart'].includes(command),'用法: node device-agent/cli.mjs login|check|install|status|enable|disable|restart|uninstall')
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
