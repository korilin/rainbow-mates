import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { mediaType } from '../shared/content-links.mjs'

const limit = 16 * 1024 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const idPattern = /^[a-f0-9]{64}$/
const sensitiveName = /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.azure|\.config\/gcloud|Library\/Keychains|\.codex|\.deepseek)(?:\/|$)|(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa).*|(?:secret[s]?|credentials?|auth|tokens?|passwords?|cookies?|keychain|firebase-adminsdk|service[-_]?account)(?:[-_.].*)?)$|\.(?:key|pem|p12|pfx|jks|keystore|kdbx?|ppk|gpg|asc|der|mobileprovision|keychain-db|sqlite|sqlite3|db)$/iu
const sensitiveContent = /-----BEGIN [^-\r\n]{0,80}PRIVATE KEY-----|(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{25,}|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{15,})|(?:api[-_]?key|access[-_]?key|private[-_]?key|secret|token|passwd|password|authorization|cookie|partnerApiKey)["']?\s*[:=]\s*["']?[^\s"'<>]{4,}|\bBearer\s+[\w.-]{12,}|(?:https?|redis|postgres(?:ql)?|mysql):\/\/[^/\s:]+:[^/\s]+@/iu
const deny = () => { throw new Error('请勿上传密钥、凭据或含有敏感信息的文件。') }

async function readRegular(path) {
  if (await realpath(path) !== path) throw new Error('附件路径已改变，请重新选择。')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile()) throw new Error('只能上传普通文件。')
    if (before.size > limit || before.size === 0) throw new Error('请选择非空且不超过 16 MiB 的文件。')
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes,offset,bytes.length-offset,offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await file.stat()
    if (offset !== bytes.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      throw new Error('读取时附件发生变化，请重新选择。')
    return bytes
  } finally { await file.close() }
}

function check(ref,bytes) {
  if (!idPattern.test(ref.blobId) || digest(bytes) !== ref.blobId || (ref.size != null && ref.size !== bytes.length))
    throw new Error('附件内容校验失败，已停止。')
}

export class Attachments {
  constructor(root) { this.root = root }

  file(settings,blobId) {
    if (!this.root || !settings.accountId || !idPattern.test(blobId)) throw new Error('附件或账号无效。')
    return join(this.root, digest(settings.accountId), blobId)
  }

  async put(settings,blobId,bytes) {
    const path = this.file(settings,blobId)
    const dir = join(this.root,digest(settings.accountId))
    await mkdir(dir,{recursive:true,mode:0o700})
    if (await realpath(dir) !== dir) throw new Error('附件目录无效。')
    const temp = join(dir,randomUUID())
    try {
      await writeFile(temp,bytes,{flag:'wx',mode:0o600,flush:true})
      await rename(temp,path)
    } finally { await rm(temp,{force:true}) }
  }

  // Freeze the explicitly selected file before writing the outbox. A retry
  // may run days later and must never read a new file from the original path.
  async stage(items,settings) {
    const output = []
    let budget = 18000
    for (const item of items) {
      const {path,...meta} = item
      if (item.kind === 'directory') throw new Error('目录不会上传，请分别选择需要发送的文件。')
      if (item.kind !== 'file') {
        output.push(meta)
        continue
      }
      if (sensitiveName.test(path) || sensitiveName.test(item.name)) deny()
      const bytes = await readRegular(path)
      const text = bytes.toString('latin1')
      if (sensitiveContent.test(text) || text.includes(settings.partnerApiKey) ||
        (text.includes('\0') && sensitiveContent.test(text.replaceAll('\0','')))) deny()
      const blobId = digest(bytes)
      await this.put(settings,blobId,bytes)
      const ref = {kind:'file',id:item.id,name:item.name,blobId,size:bytes.length}
      const length = Math.min(bytes.length,budget,6000)
      try {
        const excerpt = new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length),{stream:length<bytes.length})
        if (excerpt.trim() && !/[\u0000-\u0008\u000e-\u001f]/u.test(excerpt)) {
          Object.assign(ref,{excerpt,truncated:length<bytes.length})
          budget -= length
        }
      } catch { /* Binary attachments have no text excerpt. */ }
      output.push(ref)
    }
    return output
  }

  async upload(ref,settings,partner) {
    const bytes = await readRegular(this.file(settings,ref.blobId))
    check(ref,bytes)
    const saved = await partner.json('/v3/files/'+ref.blobId,{method:'PUT',settings,body:bytes,timeout:120000})
    if (saved?.blobId !== ref.blobId || saved?.size !== bytes.length) throw new Error('服务器没有确认保存附件。')
  }

  async asset(ref,settings,partner) {
    const path = this.file(settings,ref.blobId)
    let bytes
    try {
      bytes = await readRegular(path)
      check(ref,bytes)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      const response = await partner.request('/v3/files/'+ref.blobId,{settings,timeout:120000})
      const chunks = []
      let total = 0
      for await (const chunk of response.body) {
        total += chunk.length
        if (total > limit) throw new Error('下载的附件超过 16 MiB。')
        chunks.push(chunk)
      }
      bytes = Buffer.concat(chunks)
      check(ref,bytes)
      await this.put(settings,ref.blobId,bytes)
    }
    const name = basename(ref.name || '').replace(/[\u0000-\u001f/\\:]/g,'_').replace(/^\.+/,'') || 'attachment'
    return {path,name,size:bytes.length,mime:mediaType(name)}
  }
}
