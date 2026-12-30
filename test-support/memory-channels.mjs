import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { RoleMemory } from '../partner-server/memory/service.mjs'

const zone = 'Asia/Shanghai'
const at = Date.parse('2026-12-03T14:00:00+08:00')
export async function allPages(url,query) {
  const pages = []
  let after
  do {
    const rpc = await (await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query,after,limit:1}}})})).json()
    assert.ok(!rpc.result.isError,JSON.stringify(rpc))
    const page = JSON.parse(rpc.result.content[0].text)
    assert.ok(page.memories.length <= 1)
    assert.ok(!page.nextCursor || !pages.some(previous => previous.nextCursor === page.nextCursor))
    pages.push(page)
    after = page.nextCursor
  } while (after)
  return pages
}

export async function channels(t,model,clock=()=>at) {
  const directory = await mkdtemp(join(tmpdir(),'rainbow-multi-target-'))
  const apiKey='coordinate-api-key'
  async function start() {
    const server=createPartnerServer({apiKey, serviceOptions:{inferenceLimits:{day:2000,month:4000,role:1000,wake:100,background:500,event:100,promptBytes:2000000},dataDirectory:directory,clock,
      createMemory:options=>new RoleMemory({...options,tickMs:0,encoder:{encode:async()=>{throw new Error('offline')},close(){}}}),
      locate:()=>'/fixture',readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run:model}})
    server.http.listen(0,'127.0.0.1')
    await once(server.http,'listening')
    return server
  }
  let server=await start()
  const stop=()=>new Promise(resolve=>server.http.close(resolve))
  t.after(async()=>{await stop();await rm(directory,{recursive:true,force:true})})
  async function api(path,method='GET',body,credential=apiKey) {
    const resp=await fetch('http://127.0.0.1:'+server.http.address().port+path,{method,
      headers:{'content-type':'application/json',authorization:'Bearer '+credential},...(body && {body:JSON.stringify(body)})})
    const result=await resp.json()
    assert.ok(resp.ok,JSON.stringify(result))
    return result
  }
  const role='dragon'
  await api('/v1/roles/'+role,'PUT',{name:'龙娘',type:'codex',model:'fixture'})
  const channel=(spaceId,visibility,actorName,actorId='user',humanIds)=>api('/v2/channels','POST',{clientId:'test',spaceId,spaceName:spaceId,
    actorId,actorName,humanIds,...(humanIds && {disclosure:'participants'}),template:'现场测试',visibility,members:[role],timeZone:zone})
  let eventId=0
  async function send(binding,text,question=false,replyToId,delivery={}) {
    const id='input-'+(++eventId)
    await api('/v2/messages','POST',{id,text,replyToId,...delivery},binding.credential)
    const until=Date.now()+5000
    while (Date.now()<until) {
      const {outputs}=await api('/v2/outputs','GET',undefined,binding.credential)
      const issue=outputs.find(o => o.type==='issue' && o.messageId===id)
      assert.ok(!issue,JSON.stringify(issue))
      const completed=outputs.find(o=>question ? o.type==='message' && o.replyToId===id && o.actorId===role :
        o.type==='received' && o.messageId===id && o.roleId===role)
      if (completed) return question ? completed.text : id
      await delay(10)
    }
    assert.fail('未收到本条消息的处理结果 '+text+JSON.stringify(server.service.memory.database.state(server.service.owner(role))))
  }

  return {channel,send,outputs:binding=>api('/v2/outputs','GET',undefined,binding.credential),
    deliver:envelope=>api('/v2/channel-deliveries','POST',envelope),get service(){return server.service},async reopen() {
    await server.service.memory.ready(server.service.owner(role),AbortSignal.timeout(5000))
    assert.equal(server.service.memory.status().pending,0,JSON.stringify(server.service.memory.database.state(server.service.owner(role))))
    await stop()
    server=await start()
  }}
}
