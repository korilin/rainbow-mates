import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { home, agentLabel, statusLabel, check } from './config.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const app = join(home, 'app')
const mac = process.platform === 'darwin'
const gui = 'gui/' + process.getuid()
const bin = mac ? '/bin/launchctl' : '/usr/bin/systemctl'
const services = [statusLabel,agentLabel]
const suffix = mac ? '.plist' : '.service'
const units = join(homedir(),mac ? 'Library/LaunchAgents' : '.config/systemd/user')
const path = [join(homedir(),'.local/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':')
const exec = (...args) => execFileSync(bin, mac ? args : ['--user',...args], {encoding:'utf8'})
function unit(label) {
  const env = Object.assign({},process.env,{PATH:path})
  const node = spawnSync('/usr/bin/env',['node','-p','process.versions.node'],{env,encoding:'utf8'})
  const program = node.stdout?.trim() === process.versions.node ? ['/usr/bin/env','node'] : [process.execPath]
  const agent = label === agentLabel
  const command = [...program,join(app,'device-agent',agent?'cli.mjs':'status.mjs'),...(agent?['run']:[])]
  const log = join(home,agent?'agent.log':'status.log')
  if (!mac) {
    const quote = value => JSON.stringify(value.replaceAll('%','%%').replaceAll('$','$$'))
    return ['[Unit]','Description=Rainbow Mates ' + label,'[Service]',
      'ExecStart=' + command.map(quote).join(' '),'UMask=0077','Restart=on-failure','RestartSec=10',
      'Environment="PATH=' + path + '"','StandardOutput=append:' + log,'StandardError=append:' + log,
      '[Install]','WantedBy=default.target',''].join('\n')
  }
  const string = value => '<string>' + value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;') + '</string>'
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key>'+string(label),
    '<key>EnvironmentVariables</key><dict><key>PATH</key>'+string(path)+'</dict>',
    '<key>ProgramArguments</key><array>'+command.map(string).join('')+'</array>',
    '<key>StandardOutPath</key>'+string(log),'<key>StandardErrorPath</key>'+string(log),
    '<key>Umask</key><integer>63</integer>',
    ...(agent ? ['<key>RunAtLoad</key><true/>','<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>'] : []),
    '</dict></plist>','',
  ].join('\n')
}
function installed(label) {
  const args = mac ? ['print',gui+'/'+label] : ['--user','is-active',label+suffix]
  return spawnSync(bin,args,{stdio:'ignore'}).status === 0
}
function unload() {
  for (const label of [...services].reverse()) {
    const file = join(units,label+suffix)
    if (!existsSync(file)) continue
    check(readFileSync(file,'utf8').includes('device-agent/'), '拒绝覆盖其他服务配置')
    if (mac) {
      if (installed(label)) {
        exec('bootout',gui+'/'+label)
        // launchd returns before the job (and its label) has been removed.
        const deadline = Date.now()+15000
        const timer = new Int32Array(new SharedArrayBuffer(4))
        while (installed(label)) {
          check(Date.now()<deadline, '等待卸载超时 '+label)
          Atomics.wait(timer,0,0,100)
        }
      }
    } else exec('disable','--now',label+suffix)
  }
}
function load() {
  if (mac) {
    for (const label of services) exec('bootstrap',gui,join(units,label+suffix))
  } else {
    exec('daemon-reload')
    exec('enable','--now',agentLabel+suffix)
  }
}
export function restart() {
  if (mac) exec('kickstart','-k',gui+'/'+agentLabel)
  else exec('restart',agentLabel+suffix)
}
export function uninstall() {
  unload()
  for (const label of services) {
    const file = join(units,label+suffix)
    if (existsSync(file)) unlinkSync(file)
  }
  if (!mac) exec('daemon-reload')
}
export function install() {
  check(['darwin','linux'].includes(process.platform), '只支持 macOS 和 Linux 用户服务')
  mkdirSync(units,{recursive:true,mode:0o700})
  const temp = mkdtempSync(join(home,'install-'))
  const stage = join(temp,'release')
  const previous = join(temp,'previous')
  const restore = existsSync(app) && services.every(label => existsSync(join(units,label+suffix)))
  try {
    for (const dir of ['device-agent','shared','partner-server/package.json','partner-server/runtime',
      'partner-server/memory','partner-server/node_modules']) {
      cpSync(join(root,dir),join(stage,dir),{recursive:true,verbatimSymlinks:true})
    }
    execFileSync(process.execPath,[join(stage,'device-agent','cli.mjs'),'check'])
    for (const label of services) {
      const file = join(temp,label+suffix)
      writeFileSync(file,unit(label),{mode:0o600})
      if (mac) execFileSync('/usr/bin/plutil',['-lint',file])
    }
    unload()
    try {
      if (existsSync(app)) renameSync(app,previous)
      renameSync(stage,app)
      for (const label of services) {
        const file = label+suffix
        if (existsSync(join(units,file))) cpSync(join(units,file),join(temp,file+'.old'))
        renameSync(join(temp,file),join(units,file))
      }
      load()
    } catch (error) {
      unload()
      if (existsSync(previous)) {
        if (existsSync(app)) renameSync(app,stage)
        renameSync(previous,app)
      }
      for (const label of services) {
        const file = label+suffix
        if (existsSync(join(temp,file+'.old'))) renameSync(join(temp,file+'.old'),join(units,file))
        else if (!restore && existsSync(join(units,file))) unlinkSync(join(units,file))
      }
      if (restore) load()
      throw error
    }
  } finally {
    if (!existsSync(previous) || existsSync(app)) rmSync(temp,{recursive:true})
  }
}
