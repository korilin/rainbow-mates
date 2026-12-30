import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CompanionCore } from '../partner-server/companion/core.mjs'
import { Inference } from '../partner-server/inference.mjs'
import { LifeScheduler } from '../partner-server/companion/life.mjs'

function fixture(t,execute=async()=>({text:'ok'})) {
  let now=Date.parse('2026-12-03T10:00Z'),core,gate,calls=0
  const directory=mkdtempSync(join(tmpdir(),'rainbow-inference-'))
  const open=()=>{
    core?.close()
    core=new CompanionCore({filename:join(directory,'test.db'),clock:()=>now})
    gate=new Inference(core,options=>{calls++;return execute(options)})
  }
  open()
  t.after(()=>{core.close();rmSync(directory,{recursive:true,force:true})})
  return {open,get gate(){return gate},get calls(){return calls},get core(){return core},
    advance:()=>now+=86400000,
    run:(role='fish',purpose='chat',type='deepseek')=>gate.invoke(role,purpose,{type,prompt:'你好'})}
}
const stopped={code:'INFERENCE_STOPPED'}

test('dispatch counts survive restart and day rollover without blocking calls or storing prompts',async t=>{
  const w=fixture(t)
  w.core.transaction(()=>{
    for(let i=0;i<960;i++) w.core.run("INSERT INTO inference_log(day,role,provider,purpose,background) VALUES(?,'fish','deepseek','chat',0)",w.gate.day())
  })
  w.open()
  assert.equal(w.gate.suspended('deepseek'),false)
  await Promise.all([w.run(),w.run(),w.run()])
  assert.equal(w.gate.status().usage[0].n,963)
  w.advance()
  await w.run()
  assert.equal(w.gate.status().usage[0].n,1)
  assert.equal(w.gate.status().monthCount,964)
  assert.ok(!('limits' in w.gate.status()))
  assert.ok(!JSON.stringify(w.core.rows('SELECT * FROM inference_log')).includes('你好'))
})
test('a billing failure stops this runtime across restarts; explicit resume keeps usage history',async t=>{
  const w=fixture(t,async()=>{if (!w.ready) throw Error('HTTP 402')})
  await assert.rejects(w.run(),stopped)
  w.open()
  w.ready=true
  await assert.rejects(w.run('dragon','task'),stopped)
  await w.run('dragon','task','codex')
  w.gate.resume('deepseek')
  await w.run()
  assert.equal(w.calls,3)
  assert.equal(w.gate.status().monthCount,3)
})
test('wake, topic, event and memory counts are for reporting only',async t=>{
  const w=fixture(t)
  await w.gate.scope({event:'a',wake:true,peerTopic:'room:post'},async()=>{
    for(let i=0;i<40;i++) await w.run()
  })
  await w.run('fish','extract')
  await w.run('fish','organize')
  assert.equal(w.core.one("SELECT count(*) n FROM inference_log WHERE background=1 AND purpose='wake' AND peer_topic='room:post' AND event='a'").n,40)
  assert.equal(w.calls,42)
})
test('disabled initiative and quiet hours create no background thoughts',t=>{
  const {core}=fixture(t)
  const scheduler=new LifeScheduler({core,service:{clock:core.clock,roles:()=>[{id:'fish',model:'x'}]}})
  core.updateIdentity('fish',{initiativeEnabled:false,routineEnabled:true,quietStart:0,quietEnd:0})
  scheduler.enroll(core.clock())
  core.updateIdentity('fish',{initiativeEnabled:true,timeZone:'UTC',quietStart:9,quietEnd:11})
  scheduler.enroll(core.clock())
  assert.equal(core.one('SELECT count(*) n FROM life_clock').n,0)
})

test('manual pause survives restart and resume permits dispatch',async t=>{
  const w=fixture(t)
  w.gate.setPaused(true)
  w.open()
  await assert.rejects(w.run(),{code:'WAITING_WORKER'})
  assert.equal(w.gate.status().monthCount,0)
  w.gate.setPaused(false)
  await w.run()
  assert.equal(w.calls,1)
})

test('lookup reuse depends on the exact owner and evidence; a tool miss cannot start inference',async()=>{
  const {RoleMemory}=await import('../partner-server/memory/service.mjs')
  let calls=0
  const memory={lookups:new WeakMap(),inferQuery:async()=>++calls}
  const turn=new AbortController()
  const lookup=(owner,evidence,tool=false)=>RoleMemory.prototype.queryModel.call(memory,owner,'judge',evidence,turn.signal,tool)
  assert.equal(await lookup('dragon','public',true),null)
  assert.equal(await lookup('dragon','private'),1)
  assert.equal(await lookup('dragon','private',true),1)
  assert.equal(await lookup('dragon','public',true),null)
  assert.equal(await lookup('fish','private',true),null)
  assert.equal(calls,1)
})
