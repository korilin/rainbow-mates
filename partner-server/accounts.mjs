import { createHmac, timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { Fleet, requireThat } from './fleet.mjs'
import { Directory } from './directory.mjs'
import { PartnerService } from './service.mjs'
import { Channels } from './channels.mjs'
import { Files } from './files.mjs'

function runtime(secret,options,cloud,service) {
  const fleet=cloud ? new Fleet() : null
  service ||= new PartnerService(cloud?{...options,remote:fleet}:options)
  const channels=new Channels(service,secret)
  fleet?.init(service,channels)
  channels.fleet=fleet
  if(fleet)channels.files=new Files(service,fleet)
  const directory=fleet?new Directory(fleet):null
  return {service,channels,fleet,directory,last:Date.now(),users:0,
    wrap:value=>value,
    close(){fleet?.close();channels.close();service.close()}}
}

// The deployment owner retains the original data directory. Every other account
// has a separate scheduler, signing key, database set, and execution fleet.
export class Accounts {
  active=new Map()
  constructor({apiKey,serviceOptions,service,cloud,ownerId}) {
    this.options=serviceOptions
    this.secret=apiKey
    this.ownerId=String(ownerId??'')
    this.primary=runtime(apiKey,serviceOptions,cloud,service)
    this.root=dirname(this.primary.service.file)
    if (cloud && ownerId) {
      const db=this.primary.service.companion
      db.db.exec('CREATE TABLE IF NOT EXISTS deployment_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),github TEXT NOT NULL)')
      db.run('INSERT OR IGNORE INTO deployment_owner VALUES(1,?)',this.ownerId)
      if(db.one('SELECT github FROM deployment_owner').github!==this.ownerId) {
        this.primary.close()
        throw Error('服务所有者与已绑定的 GitHub ID 不一致。')
      }
      this.timer=setInterval(()=>this.sweep(),60000).unref()
    }
  }
  sweep(force=false){
    for(const [id,a] of this.active) {
      if(a.users || a.fleet.peers.size || a.fleet.jobs.size || a.channels.active.size ||
        a.service.turns.size || (!force && Date.now()-a.last<300000))continue
      a.close()
      this.active.delete(id)
    }
  }
  mac(input){return createHmac('sha256',this.secret).update(input).digest('base64url')}
  get(id) {
    requireThat(typeof id==='string' && /^[1-9]\d{0,15}$/.test(id),'GitHub 身份无效。',403)
    if(id===this.ownerId)return this.primary
    requireThat(this.primary.fleet && this.ownerId,'请启用云端账号服务。',403)
    let account=this.active.get(id)
    if(!account){
      // Release inactive runtimes early when the service nears its memory budget.
      const memory=process.constrainedMemory?.()
      const pressure=memory && process.memoryUsage.rss()>memory*0.75
      this.sweep(pressure)
      requireThat(!memory || process.memoryUsage.rss()<memory*0.9,'服务器内存不足，请稍后重试。',503)
      const options={...this.options,dataDirectory:join(this.root,'accounts',id),workspaceRoot:undefined,allowWrite:false}
      account=runtime(this.mac('channel:'+id),options,true)
      account.wrap=value=>'gh.'+id+'.'+this.mac('route:'+id+':'+value)+'.'+value
      this.active.set(id,account)
    }
    return account
  }
  // Check the routing signature before allocating any account resources.
  resolve(value) {
    if(typeof value!=='string'||!value.startsWith('gh.'))return {account:this.primary,value}
    const match=/^gh\.([1-9]\d{0,15})\.([\w-]{43})\.(.{1,2048})$/.exec(value)
    requireThat(match && match[1]!==this.ownerId && timingSafeEqual(Buffer.from(match[2]),
      Buffer.from(this.mac('route:'+match[1]+':'+match[3]))),'账号凭据无效。',401)
    return {account:this.get(match[1]),value:match[3]}
  }
  issue(entry) {
    const account=this.get(entry.githubId)
    const device=account.fleet.issue(entry)
    return {...device,token:account.wrap(device.token)}
  }
  hold(account) {
    account.users++
    let open=true
    return ()=>{
      if(!open)return
      open=false
      account.users--
      account.last=Date.now()
    }
  }
  close(){
    clearInterval(this.timer)
    for(const account of this.active.values())account.close()
    this.active.clear()
    this.primary.close()
  }
}
