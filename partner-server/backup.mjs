import { createHash, createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {open} from 'node:fs/promises'
import { Readable } from 'node:stream'
import { createReadStream, createWriteStream, statSync, mkdirSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGzip, createGunzip } from 'node:zlib'

const magic = Buffer.from('RAINBOW03')
const names = ['partner.json', 'social.sqlite', 'experience.sqlite']
const derive = promisify(scrypt)


function password(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 1024) {
    throw Object.assign(new Error('备份口令长度应为 12 到 1024 个字符。'), { status: 400 })
  }
  return value
}

function snapshot(service,directory) {
  // These snapshots are synchronous so no channel mutations interleave.
  writeFileSync(join(directory,'partner.json'),JSON.stringify({...service.data,sessions:{}}),{mode:0o600})
  service.companion.backup(join(directory, 'social.sqlite'))
  const memory = join(dirname(service.file), 'experience.sqlite')
  if (existsSync(memory)) {
    const db = new DatabaseSync(memory, { readOnly: true })
    try { db.prepare('VACUUM INTO ?').run(join(directory,'experience.sqlite')) } finally { db.close() }
  }
}

// An encrypted length-prefixed stream avoids materializing the database or
// attachments in RAM. The attachment manifest belongs to the SQLite snapshot.
const attachmentName=/^attachments\/[0-9a-f]{64}$/
async function* files(directory,base) {
  const db=new DatabaseSync(join(directory,'social.sqlite'),{readOnly:true})
  try {
    const assets=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachment'").get()
      ? db.prepare('SELECT id FROM attachment').iterate() : []
    async function* entry(name,path) {
      yield Buffer.from(JSON.stringify([name,statSync(path).size])+'\n')
      yield* createReadStream(path)
    }
    for(const name of names) {
      const path=join(directory,name)
      if(existsSync(path)) yield* entry(name,path)
    }
    for(const {id} of assets) {
      const name='attachments/'+id
      if(!attachmentName.test(name)) throw Error('无效的附件记录。')
      yield* entry(name,join(base,name))
    }
  } finally {db.close()}
}

export async function exportBackup(service,passphrase,response) {
  password(passphrase)
  if(service.exporting) throw Object.assign(new Error('已有备份正在生成。'),{status:409})
  const dir=mkdtempSync(join(tmpdir(),'rainbow-snapshot-'))
  service.exporting=true
  try {
    snapshot(service,dir)
    const salt=randomBytes(16),iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',await derive(passphrase,salt,32),iv)
    cipher.setAAD(magic)
    const target=join(dir,'archive')
    await pipeline(files(dir,dirname(service.file)),createGzip(),cipher,createWriteStream(target,{mode:0o600,flags:'wx'}))
    const header=Buffer.concat([magic,salt,iv,cipher.getAuthTag()])
    if(!response) return Buffer.concat([header,readFileSync(target)])
    response.writeHead(200,{'Cache-Control':'no-store','Content-Type':'application/octet-stream',
      'Content-Length':header.length+statSync(target).size})
    response.write(header)
    await pipeline(createReadStream(target),response)
  } finally {
    service.exporting=false
    rmSync(dir,{recursive:true,force:true})
  }
}

async function extract(source,folder) {
  let line='',file,remaining=0,digest,name
  const seen=new Set()
  try {
    for await(let chunk of source) {
      while(chunk.length) {
        if(!file) {
          const end=chunk.indexOf(10)
          line+=chunk.subarray(0,end<0?chunk.length:end).toString('utf8')
          if(line.length>180) throw Error('备份条目标题过长。')
          if(end<0) break
          ;[name,remaining]=JSON.parse(line)
          if(typeof name!=='string' || !Number.isSafeInteger(remaining) || remaining<0 ||
             seen.has(name) || !(names.includes(name)||attachmentName.test(name))) throw Error('无效的备份条目。')
          seen.add(name)
          digest=attachmentName.test(name)?createHash('sha256'):null
          file=await open(join(folder,name),'wx',0o600)
          line=''
          chunk=chunk.subarray(end+1)
        }
        const part=chunk.subarray(0,remaining)
        if(part.length) await file.writeFile(part)
        digest?.update(part)
        remaining-=part.length
        chunk=chunk.subarray(part.length)
        if(!remaining) {
          await file.close()
          file=null
          if(digest && digest.digest('hex')!==name.slice(12)) throw Error('附件内容损坏。')
        }
      }
    }
    if(file||line||!seen.has('partner.json')||!seen.has('social.sqlite')) throw Error('备份不完整。')
  } finally {await file?.close()}
}

export async function restoreBackup(input,passphrase,parent) {
  password(passphrase)
  const header=Buffer.alloc(53)
  let source
  if(typeof input==='string') {
    const handle=await open(input,'r')
    try {await handle.read(header,0,53,0)} finally {await handle.close()}
    source=()=>createReadStream(input,{start:53})
  } else {
    input.copy(header,0,0,53)
    source=()=>Readable.from([input.subarray(53)])
  }
  if(!header.subarray(0,9).equals(magic)) throw Error('未知备份格式。')
  const decipher=createDecipheriv('aes-256-gcm',await derive(passphrase,header.subarray(9,25),32),header.subarray(25,37))
  decipher.setAAD(magic)
  decipher.setAuthTag(header.subarray(37))
  const folder=mkdtempSync(join(resolve(parent),'rainbow-restored-'))
  const compressed=join(folder,'.payload')
  try {
    // Authenticate before interpreting even the first filename.
    await pipeline(source(),decipher,createWriteStream(compressed,{flags:'wx',mode:0o600}))
    mkdirSync(join(folder,'attachments'),{mode:0o700})
    await pipeline(createReadStream(compressed),createGunzip(),stream=>extract(stream,folder))
    rmSync(compressed)
    for(const name of names.slice(1)) {
      const file=join(folder,name)
      if(!existsSync(file)) continue
      const db=new DatabaseSync(file)
      try {
        if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok') throw Error('备份中的数据库未通过一致性检查。')
        if(name==='social.sqlite' && db.prepare("SELECT 1 FROM sqlite_master WHERE name='device'").get()) {
          db.exec("DELETE FROM pairing; UPDATE device SET revoked=unixepoch()*1000 WHERE revoked IS NULL; UPDATE channel_task SET status='interrupted',lease=NULL,lease_until=0 WHERE status IN ('queued','running'); UPDATE channel_receipt SET state='archived' WHERE state='pending';")
        }
      } finally {db.close()}
    }
    chmodSync(folder,0o700)
    return folder
  } catch(error) {rmSync(folder,{recursive:true,force:true});throw error}
}

async function main() {
  const [command, file, parent] = process.argv.slice(2)
  if (!file || !['save', 'restore'].includes(command)) throw new Error('用法：node backup.mjs save <新文件> 或 restore <备份文件> [父目录]')
  const passphrase = password(process.env.PARTNER_BACKUP_PASSWORD)
  if (command === 'restore') {
    console.log(await restoreBackup(file, passphrase, parent || '.'))
    return
  }
  const address = new URL('/v1/backup', process.env.PARTNER_URL || 'http://127.0.0.1:47821')
  if (address.protocol !== 'https:' && !(address.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname))) {
    throw new Error('远程备份需要 HTTPS。')
  }
  if (!process.env.PARTNER_API_KEY) throw new Error('请设置 PARTNER_API_KEY。')
  const response = await fetch(address, { method: 'POST', redirect: 'error', headers: {
    Authorization: 'Bearer ' + process.env.PARTNER_API_KEY, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ passphrase }) })
  if (!response.ok) throw new Error('备份请求失败，HTTP ' + response.status)
  await pipeline(Readable.fromWeb(response.body),createWriteStream(file,{mode:0o600,flags:'wx'}))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
