import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { gzip, gunzip } from 'node:zlib'

const magic = Buffer.from('RAINBOW02')
const names = ['partner.json', 'social.sqlite', 'experience.sqlite']
const derive = promisify(scrypt)
const compress = promisify(gzip)
const decompress = promisify(gunzip)

function password(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 1024) {
    throw Object.assign(new Error('备份口令长度应为 12 到 1024 个字符。'), { status: 400 })
  }
  return value
}

function snapshot(service) {
  // Synchronous snapshots share a single server event-loop turn with the JSON configuration read.
  const directory = mkdtempSync(join(tmpdir(), 'rainbow-snapshot-'))
  try {
    const files = { 'partner.json': Buffer.from(JSON.stringify({ ...service.data, sessions: {} })).toString('base64') }
    service.companion.backup(join(directory, 'social.sqlite'))
    const memory = join(dirname(service.file), 'experience.sqlite')
    if (existsSync(memory)) {
      const db = new DatabaseSync(memory, { readOnly: true })
      try { db.prepare('VACUUM INTO ?').run(join(directory, 'experience.sqlite')) } finally { db.close() }
    }
    for (const name of names.slice(1)) {
      if (existsSync(join(directory, name))) files[name] = readFileSync(join(directory, name)).toString('base64')
    }
    return Buffer.from(JSON.stringify(files))
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

export async function exportBackup(service, passphrase) {
  password(passphrase)
  if (service.exporting) throw Object.assign(new Error('已有备份正在生成。'), { status: 409 })
  service.exporting = true
  try {
    const bytes = await compress(snapshot(service))
    const salt = randomBytes(16), iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', await derive(passphrase, salt, 32), iv)
    cipher.setAAD(magic)
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
    return Buffer.concat([magic, salt, iv, cipher.getAuthTag(), encrypted])
  } finally { service.exporting = false }
}

export async function restoreBackup(bytes, passphrase, parent) {
  password(passphrase)
  if (bytes.length <= 53 || !bytes.subarray(0, 9).equals(magic)) throw new Error('未知备份格式。')
  const decipher = createDecipheriv('aes-256-gcm', await derive(passphrase, bytes.subarray(9, 25), 32), bytes.subarray(25, 37))
  decipher.setAAD(magic)
  decipher.setAuthTag(bytes.subarray(37, 53))
  const files = JSON.parse(await decompress(Buffer.concat([decipher.update(bytes.subarray(53)), decipher.final()])))
  if (!files['partner.json'] || !files['social.sqlite'] || Object.keys(files).some(name =>
    !names.includes(name) || typeof files[name] !== 'string')) throw new Error('角色备份内容不完整。')
  const folder = mkdtempSync(join(resolve(parent), 'rainbow-restored-'))
  try {
    for (const [name, encoded] of Object.entries(files)) {
      const filename = join(folder, name)
      writeFileSync(filename, Buffer.from(encoded, 'base64'), { mode: 0o600, flag: 'wx' })
      if (name.endsWith('.sqlite')) {
        const db = new DatabaseSync(filename, { readOnly: true })
        try {
          if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('备份中的数据库未通过一致性检查。')
        } finally { db.close() }
      }
    }
    chmodSync(folder, 0o700)
    return folder
  } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error }
}

async function main() {
  const [command, file, parent] = process.argv.slice(2)
  if (!file || !['save', 'restore'].includes(command)) throw new Error('用法：node backup.mjs save <新文件> 或 restore <备份文件> [父目录]')
  const passphrase = password(process.env.PARTNER_BACKUP_PASSWORD)
  if (command === 'restore') {
    console.log(await restoreBackup(readFileSync(file), passphrase, parent || '.'))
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
  writeFileSync(file, Buffer.from(await response.arrayBuffer()), { mode: 0o600, flag: 'wx' })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
