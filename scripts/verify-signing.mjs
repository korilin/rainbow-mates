import { execFileSync, spawnSync } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleId, signingIdentity } from './prepare-signing.mjs'

export async function verifySigning(app) {
  if (!app) throw new Error('请提供待验签的 .app 路径。')
  const { identity, requirement } = await signingIdentity()
  const leaf = '=certificate leaf = H"' + identity + '"'
  const verify = (...args) => execFileSync('/usr/bin/codesign', ['--verify', '--strict', ...args])
  verify('--deep', '-R', leaf + ' and identifier "' + bundleId + '"', app)
  const result = spawnSync('/usr/bin/codesign', ['--display', '-r-', app], { encoding: 'utf8' })
  if (result.error) throw result.error
  const actual = /^#?\s*(designated => .+)$/m.exec(result.stdout + '\n' + result.stderr)?.[1]
  if (result.status !== 0 || actual !== requirement) throw new Error('应用签名要求与既有版本不一致。')
  const frameworks = join(app, 'Contents', 'Frameworks')
  for (const entry of await readdir(frameworks, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() && /\.(app|framework|xpc)$/.test(entry.name)) {
      verify('-R', leaf, join(entry.parentPath, entry.name))
    }
  }
  console.log('签名验证通过', actual)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await verifySigning(process.argv[2])
