import {createServer} from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Accounts } from '../partner-server/accounts.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'
import { githubLogin } from '../shared/github-login.mjs'

test('GitHub OAuth independent accounts, browser session, native return and revocation',async t=>{
  const root=mkdtempSync(join(tmpdir(),'github-login-'))
  let id=7,challenge
  const github={clientId:'test',clientSecret:'secret',ownerId:'7',transport:async(url,options)=>{
    if(url==='https://github.com/login/oauth/access_token'){
      assert.equal(options.body.get('client_secret'),'secret')
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'),challenge)
      return Response.json({access_token:'github-test'})
    }
    assert.equal(url,'https://api.github.com/user')
    assert.equal(options.headers.Authorization,'Bearer github-test')
    return Response.json({id})
  }}
  const probe=createServer()
  probe.listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=probe.address().port
  await new Promise(r=>probe.close(r))
  const base=github.origin='http://127.0.0.1:'+port
  const {http,fleet}=createPartnerServer({github,apiKey:'internal',cloud:true,serviceOptions:{dataDirectory:root,createMemory:null}})
  http.listen(port,'127.0.0.1')
  await once(http,'listening')
  t.after(async()=>{await new Promise(r=>http.close(r));rmSync(root,{force:true,recursive:true})})
  const get=(url,headers={},method='GET')=>fetch(url,{method,headers,redirect:'manual'})
  const login=async(url)=>{
    const start=await get(url)
    assert.equal(start.status,303)
    const auth=new URL(start.headers.get('location'))
    assert.equal(auth.origin,'https://github.com')
    assert.equal(auth.searchParams.has('scope'),false)
    challenge=auth.searchParams.get('code_challenge')
    const callback=auth.searchParams.get('redirect_uri')+'?code=abc&state='+auth.searchParams.get('state')
    assert.equal((await get(callback)).status,403)
    const headers={cookie:start.headers.get('set-cookie').split(';')[0]}
    const result=await get(callback,headers)
    assert.equal((await get(callback,headers)).status,403)
    return result
  }
  const webHeaders=async result=>{
    const cookie=result.headers.getSetCookie().find(c=>c.startsWith('__Host-rainbow=')).split(';')[0]
    const {proof}=await (await get(base+'/auth/session',{cookie,'X-Rainbow-Web':'1'})).json()
    assert.ok(proof)
    return {cookie,'X-Rainbow-Web':proof}
  }
  id=9
  const guest=await webHeaders(await login(base+'/auth/github'))
  const guestState=await (await get(base+'/v1/state',guest)).json()
  assert.ok(guestState.id)
  assert.notEqual(guestState.id,fleet.accountId)
  const again=await webHeaders(await login(base+'/auth/github'))
  assert.equal((await (await get(base+'/v1/state',again)).json()).id,guestState.id)
  const guestDevices=[]
  for(const kind of ['client','agent']){
    const device=await githubLogin(base,kind,'guest',async url=>{
      const response=await login(url)
      await get(response.headers.get('location'))
    })
    assert.equal(device.accountId,guestState.id)
    guestDevices.push(device)
  }
  const [client,agent]=guestDevices
  const bearer=token=>({Authorization:'Bearer '+token})
  const sync=await (await get(base+'/v3/sync',bearer(client.token))).json()
  assert.equal(sync.accountId,guestState.id)
  assert.equal(sync.devices.length,2)
  assert.equal(fleet.devices().length,0)
  assert.equal((await get(base+'/v3/sync',bearer(client.token.replace('gh.9.','gh.8.')))).status,401)
  const socket=async(path,payload)=>{
    const ws=new WebSocket(base.replace('http','ws')+path)
    await once(ws,'open')
    const first=once(ws,'message')
    ws.send(JSON.stringify(payload))
    const [msg]=await first
    return {ws,data:JSON.parse(msg.data)}
  }
  const worker=await socket('/v3/agent',{type:'hello',token:agent.token,capabilities:['codex'],catalogs:{},resources:[]})
  assert.equal(worker.data.type,'ready')
  assert.equal(fleet.select('codex'),null)
  assert.equal((await (await get(base+'/v3/sync',bearer(client.token))).json()).devices.find(d=>d.kind==='agent').online,true)
  const bound=await fetch(base+'/v2/channels',{method:'POST',headers:{...bearer(client.token),'Content-Type':'application/json'},body:JSON.stringify({spaceId:'clubroom'})})
  const {credential}=await bound.json()
  assert.ok(credential)
  assert.throws(()=>fleet.channels.authenticate(credential))
  const chat=await socket('/v2/connect',{type:'connect',credential,after:0})
  assert.equal(chat.data.type,'connected')
  assert.equal((await get(base+'/v2/outputs',bearer(credential))).status,200)
  const bytes=Buffer.from('guest private document')
  const file=base+'/v3/files/'+createHash('sha256').update(bytes).digest('hex')
  assert.equal((await fetch(file,{method:'PUT',headers:{...bearer(client.token),'Content-Type':'application/octet-stream'},body:bytes})).status,200)
  const other=fleet.issue({name:'owner',kind:'client'})
  assert.equal((await get(file,bearer(other.token))).status,404)
  assert.equal(await (await get(file,bearer(client.token))).text(),bytes.toString())
  await get(base+'/v3/devices/'+other.deviceId,bearer(client.token),'DELETE')
  assert.equal(fleet.active(other.deviceId),true)
  await get(base+'/v3/devices/'+client.deviceId,bearer(client.token),'DELETE')
  assert.equal((await get(base+'/v2/outputs',bearer(credential))).status,401)
  worker.ws.close()
  chat.ws.close()
  id=7
  const result=await login(base+'/auth/github')
  assert.equal(result.status,303)
  const cookie=result.headers.getSetCookie().find(c=>c.startsWith('__Host-rainbow='))
  assert.match(cookie,/HttpOnly; Secure; SameSite=Lax/)
  const headers=await webHeaders(result)
  assert.equal((await get(base+'/v1/state',{...guest,cookie:headers.cookie})).status,401)
  assert.equal((await (await get(base+'/v1/state',headers)).json()).id,fleet.accountId)
  assert.equal((await get(base+'/v1/settings',headers)).status,200)
  const binding=await fetch(base+'/v2/channels',{method:'POST',headers:{...headers,Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({clientId:'companion-web',spaceId:'private:codex',spaceName:'私聊',visibility:'direct',members:['codex'],
      actorId:'user',actorName:'用户',timeZone:'Asia/Shanghai',template:'test'})})
  const webChannel=await binding.json()
  assert.ok(webChannel.credential,JSON.stringify(webChannel.error))
  assert.equal((await get(base+'/v2/outputs',bearer(webChannel.credential))).status,200)
  assert.equal((await get(base+'/auth/logout',headers,'POST')).status,401)
  assert.equal((await get(base+'/auth/logout',{...headers,Origin:base},'POST')).status,200)
  assert.equal((await get(base+'/v1/settings',headers)).status,401)
  assert.equal((await get(base+'/v2/outputs',bearer(webChannel.credential))).status,401)
  for(const kind of ['client','agent']){
    const device=await githubLogin(base,kind,'Mac',async url=>{
      const response=await login(url)
      const target=new URL(response.headers.get('location'))
      assert.equal(target.hostname,'127.0.0.1')
      assert.equal(target.searchParams.has('token'),false)
      const redeem=()=>fetch(base+'/auth/device',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ticket:target.searchParams.get('ticket'),verifier:'x'.repeat(43)})})
      assert.equal((await redeem()).status,403)
      await get(target)
    })
    assert.equal(fleet.auth(device.token,kind).id,device.deviceId)
    fleet.revoke(device.deviceId)
    assert.throws(()=>fleet.auth(device.token,kind))
  }
})

test('账号回收和重启后仍保留独立记忆、角色、设备与消息',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mates-tenants-'))
  const options={ownerId:'7',apiKey:'internal',cloud:true,serviceOptions:{dataDirectory:root,inferenceLimits:{day:0}}}
  let accounts=new Accounts(options)
  t.after(()=>{accounts.close();rmSync(root,{force:true,recursive:true})})
  const a=accounts.get('7'),b=accounts.get('8')
  const token=accounts.issue({githubId:'8',kind:'client',name:'desktop'}).token
  const accountId=b.service.data.id
  const channel=b.directory.bind({spaceId:'clubroom'})
  const message={id:'m-test',text:'只属于第二个账号'}
  b.channels.accept(b.channels.authenticate(channel.credential),message)
  b.service.deliverMemory()
  b.service.saveRole('codex',{...b.service.roles().find(r=>r.id==='codex'),name:'另一个名字'})
  assert.notEqual(a.service.owner('codex'),b.service.owner('codex'))
  assert.ok(!a.service.roles().some(r=>r.name==='另一个名字'))
  assert.equal(a.service.companion.one('SELECT COUNT(*) n FROM channel_message').n,0)
  const count=s=>s.memory.database.get('SELECT count(*) n FROM source WHERE body=?',message.text).n
  assert.ok(count(b.service)>0)
  assert.equal(count(a.service),0)
  const release=accounts.hold(b)
  accounts.sweep(true)
  assert.equal(accounts.get('8'),b)
  release()
  accounts.sweep(true)
  assert.equal(accounts.active.size,0)
  accounts.close()
  assert.throws(()=>new Accounts({...options,ownerId:'8'}),/所有者/)
  accounts=new Accounts(options)
  const reopened=accounts.resolve(token)
  assert.equal(reopened.account.fleet.accountId,accountId)
  assert.ok(reopened.account.fleet.auth(reopened.value,'client'))
  assert.ok(count(reopened.account.service)>0)
  assert.equal(count(accounts.primary.service),0)
  assert.ok(reopened.account.service.roles().some(r=>r.name==='另一个名字'))
  assert.equal(reopened.account.service.companion.one('SELECT COUNT(*) n FROM channel_message').n,1)
})
