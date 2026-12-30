import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store } from '../desktop/store.mjs'

function directory(t) {
  const dir=mkdtempSync(join(tmpdir(),'mates-login-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('桌面凭证仅存入私有登录表，重启保留，退出登录后清除',t=>{
  const file=join(directory(t),'app.sqlite')
  const first=new Store(file)
  first.mutate(s=>Object.assign(s.settings,{partnerUrl:'https://example.org',partnerApiKey:'fixture-login-token'}))
  assert.equal(first.db.prepare("SELECT count(*) AS n FROM projection WHERE data LIKE '%fixture-login-token%'").get().n,0)
  first.close()
  assert.equal(statSync(file).mode&0o777,0o600)
  const second=new Store(file)
  assert.equal(second.value.settings.partnerApiKey,'fixture-login-token')
  second.mutate(s=>{s.settings.partnerApiKey=''})
  second.close()
  const third=new Store(file)
  assert.equal(third.db.prepare('SELECT count(*) AS n FROM device_login').get().n,0)
  third.close()
})

test('Agent 拒绝权限过宽和其他服务器的凭证',t=>{
  execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import { chmodSync,statSync } from 'node:fs'
    import { home,checkDirectory,credential } from './device-agent/config.mjs'
    assert.ok(home.startsWith(process.env.HOME+'/'))
    checkDirectory(home)
    const config={base:'https://example.org',deviceId:'fixture'}
    credential(config,'fixture-login-token')
    const file=home+'/credential.json'
    assert.equal(statSync(file).mode&0o777,0o600)
    assert.equal(credential(config),'fixture-login-token')
    assert.throws(()=>credential({...config,base:'https://example.net'}),/不匹配/)
    chmodSync(file,0o644)
    assert.throws(()=>credential(config),/0600/)
  `],{env:{...process.env,HOME:directory(t)}})
})
