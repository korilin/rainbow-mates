// Pull an authenticated snapshot over SSH. The API key stays on the server.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, mkdirSync, mkdtempSync, rmSync, renameSync, existsSync, lstatSync, writeFileSync, readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { homedir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import { restoreBackup } from '../partner-server/backup.mjs'

process.umask(0o077)
const base=join(homedir(),'Library','Application Support','Rainbow Mates Backups')
const keys=join(homedir(),'.config','rainbow-mates')
mkdirSync(base,{recursive:true,mode:0o700})
mkdirSync(keys,{recursive:true,mode:0o700})
const key=join(keys,'backup.key')
if(process.argv[2]==='init' && !existsSync(key))
  writeFileSync(key,randomBytes(32).toString('hex'),{mode:0o600,flag:'wx'})
const st=lstatSync(key)
if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)) throw Error('备份密钥必须归当前用户所有，权限为 0600')
const passphrase=readFileSync(key,'utf8')
if(process.argv[2]==='restore') {
  if(!process.argv[3]) throw Error('请提供备份文件。')
  console.log(await restoreBackup(resolve(process.argv[3]),passphrase,base))
} else {
  const destination=join(base,new Date().toISOString().replaceAll(':','-')+'.rainbow')
  const dir=mkdtempSync(join(base,'backup-'))
  const file=join(dir,'snapshot')
  try {
    const cmd=`python3 -c 'import urllib.request,json,sys,shutil
key=next(s.rstrip().split("=",1)[1] for s in open("/etc/rainbow/partner.env") if s.startswith("PARTNER_API_KEY="))
request=urllib.request.Request("http://127.0.0.1:47821/v1/backup",data=json.dumps({"passphrase":sys.stdin.read()}).encode(),headers={"Authorization":"Bearer "+key,"Content-Type":"application/json"})
with urllib.request.urlopen(request,timeout=300) as stream:shutil.copyfileobj(stream,sys.stdout.buffer)'`
    const child=spawn('/usr/bin/ssh',['-o','BatchMode=yes','korilin-server',cmd],{stdio:['pipe','pipe','inherit']})
    child.stdin.end(passphrase)
    const [[status]]=await Promise.all([once(child,'close'),pipeline(child.stdout,createWriteStream(file,{flags:'wx'}))])
    if(status!==0) throw Error('远程备份请求失败。')
    const restored=await restoreBackup(file,passphrase,dir)
    if(!existsSync(join(restored,'social.sqlite'))) throw Error('备份恢复验证失败。')
    renameSync(file,destination)
    console.log('加密快照已通过恢复检查',destination)
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
