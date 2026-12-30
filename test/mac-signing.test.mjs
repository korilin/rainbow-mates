import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkArchive, signingIdentity } from '../scripts/prepare-signing.mjs'

test('公开证书可独立验证，错误的签名要求和备份不能导入', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rainbow-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pinned = await signingIdentity()
  await copyFile('build/signing/certificate.pem', join(dir, 'certificate.pem'))
  const metadata = join(dir, 'identity.json')
  await writeFile(metadata, JSON.stringify(pinned))
  assert.deepEqual(await signingIdentity(dir), pinned)
  const archive = join(dir, 'identity.p12')
  await assert.rejects(checkArchive(archive, pinned), /原始备份/)
  await writeFile(archive, 'invalid')
  await assert.rejects(checkArchive(archive, pinned), /校验失败/)
  for (const field of ['identity', 'requirement']) {
    await writeFile(metadata, JSON.stringify({ ...pinned, [field]: 'invalid' }))
    await assert.rejects(signingIdentity(dir), /不匹配/)
  }
})

test('CI 缺少临时钥匙串时禁止使用本机身份', { skip: process.platform !== 'darwin' }, () => {
  const result = spawnSync(process.execPath, ['scripts/prepare-signing.mjs'], {
    env: { GITHUB_ACTIONS: 'true' }, encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /未指定签名钥匙串/)
})
