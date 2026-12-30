import {createHash, randomUUID} from 'node:crypto'
import {createReadStream, mkdirSync, readdirSync, unlinkSync} from 'node:fs'
import {open,rename,unlink} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {requireThat as check} from './fleet.mjs'

const limit=16*1024*1024
const fileId=/^[a-f0-9]{64}$/

// Each account has a separate attachment directory. Only its clients, never agents or
// native subprocesses, can fetch account attachments.
export class Files {
  uploading=0
  constructor(service,fleet) {
    this.root=join(dirname(service.file),'attachments')
    this.db=service.companion
    this.fleet=fleet
    this.db.db.exec('CREATE TABLE IF NOT EXISTS attachment(id TEXT PRIMARY KEY,size INTEGER NOT NULL,created INTEGER NOT NULL)')
    mkdirSync(this.root,{recursive:true,mode:0o700})
    for(const name of readdirSync(this.root)) if(/^upload-[a-f0-9-]+$/.test(name)) unlinkSync(join(this.root,name))
  }
  check(reference) {
    if(reference?.blobId===undefined) return
    const row=typeof reference.blobId==='string' && fileId.test(reference.blobId) &&
      this.db.one('SELECT size FROM attachment WHERE id=?',reference.blobId)
    check(reference.kind==='file' && row && (reference.size===undefined||reference.size===row.size),'附件未上传或大小不匹配。',409)
  }
  async download(id,response) {
    const entry=this.db.one('SELECT size FROM attachment WHERE id=?',id)
    check(fileId.test(id)&&entry,'附件不存在。',404)
    response.writeHead(200,{'Cache-Control':'no-store','Content-Disposition':'attachment','Content-Type':'application/octet-stream',
      'Content-Length':entry.size,'X-Content-Type-Options':'nosniff'})
    await pipeline(createReadStream(join(this.root,id)),response)
  }
  async upload(request,device,id) {
    check(fileId.test(id) && request.headers['content-type']==='application/octet-stream','附件格式错误。')
    check(this.uploading<4,'正在上传其他文件，请稍后重试。',409)
    const temp=join(this.root,'upload-'+randomUUID())
    const digest=createHash('sha256')
    let size=0
    this.uploading++
    try {
      const file=await open(temp,'wx',0o600)
      try {
        for await(const chunk of request.iterator({destroyOnReturn:false})) {
          size+=chunk.length
          check(size<=limit,'单个附件不能超过 16 MiB。',413)
          digest.update(chunk)
          await file.writeFile(chunk)
        }
        check(digest.digest('hex')===id,'附件完整性校验失败。')
        await file.sync()
      } finally {await file.close()}
      check(this.fleet.active(device.id),'设备已撤销。',401)
      const usage=this.db.one('SELECT coalesce(sum(size),0) n,count(*) total FROM attachment')
      check(usage.n+size<=2*1024**3 && usage.total<50000 || this.db.one('SELECT 1 FROM attachment WHERE id=?',id),'附件存储已满。',409)
      await rename(temp,join(this.root,id))
      this.db.run('INSERT OR IGNORE INTO attachment VALUES(?,?,?)',id,size,Date.now())
      return {blobId:id,size}
    } finally {
      this.uploading--
      await unlink(temp).catch(e=>{if(e.code!=='ENOENT') throw e})
    }
  }
}
