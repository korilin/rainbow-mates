import { createHash, X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const folder = fileURLToPath(new URL('../build/signing/', import.meta.url))
export const bundleId = 'build.rainbowdeskmates.desktop'

export async function signingIdentity(directory = folder) {
  const pinned = JSON.parse(await readFile(join(directory, 'identity.json'), 'utf8'))
  const certificate = new X509Certificate(await readFile(join(directory, 'certificate.pem')))
  const identity = certificate.fingerprint.replaceAll(':', '')
  const requirement = 'designated => identifier "' + bundleId + '" and certificate root = H"' + identity.toLowerCase() + '"'
  if (pinned.identity !== identity || pinned.requirement !== requirement) throw new Error('公开证书、指纹或签名要求不匹配。')
  if (Date.now() < Date.parse(certificate.validFrom) || Date.now() > Date.parse(certificate.validTo)) {
    throw new Error('固定签名证书不在有效期内。')
  }
  return pinned
}

export async function checkArchive(path, pinned) {
  const bytes = await readFile(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('钥匙串缺少固定签名身份。请从维护者处取得原始备份，放到 build/signing/identity.p12 后运行 npm run setup:mac。')
  })
  if (createHash('sha256').update(bytes).digest('hex') !== pinned.archiveSha256) {
    throw new Error('签名备份校验失败，已停止导入。')
  }
}

export async function prepareSigning() {
  if (process.platform !== 'darwin') throw new Error('固定签名初始化需要 macOS。')
  const pinned = await signingIdentity()
  const ci = process.env.GITHUB_ACTIONS === 'true'
  const keychain = ci ? process.env.RAINBOW_SIGNING_KEYCHAIN :
    execFileSync('/usr/bin/security', ['default-keychain', '-d', 'user'], { encoding: 'utf8' }).trim().replace(/^"|"$/g, '')
  if (!keychain) throw new Error('未指定签名钥匙串。')
  const hasIdentity = () => execFileSync('/usr/bin/security', ['find-identity', '-p', 'codesigning', keychain],
    { encoding: 'utf8' }).split('\n').some(line => line.trim().split(/\s+/)[1] === pinned.identity)
  if (!hasIdentity()) {
    if (ci) throw new Error('临时钥匙串缺少指定的签名身份。')
    const archive = join(folder, 'identity.p12')
    await checkArchive(archive, pinned)
    const temporary = await mkdtemp(join(tmpdir(), 'rainbow-import-signing-'))
    try {
      const helper = join(temporary, 'Rainbow Signing Restore')
      execFileSync('/usr/bin/swiftc', [fileURLToPath(new URL('./import-signing.swift', import.meta.url)), '-o', helper], { stdio: 'inherit' })
      console.log('请在系统弹窗中输入签名备份密码并完成钥匙串授权。')
      execFileSync(helper, [archive, keychain], { stdio: 'inherit' })
    } finally { await rm(temporary, { recursive: true, force: true }) }
    if (!hasIdentity()) throw new Error('未能恢复指定的固定签名身份。')
  }
  console.log('签名身份已就绪', pinned.name, pinned.identity)
  return { ...pinned, keychain }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await prepareSigning()
