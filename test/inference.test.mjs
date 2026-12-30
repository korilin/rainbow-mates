import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CompanionCore } from '../partner-server/companion/core.mjs'
import { Inference } from '../partner-server/inference.mjs'
import { LifeScheduler } from '../partner-server/companion/life.mjs'

function fixture(t,limits={},execute=async()=>({text:'ok'})) {
  let now=Date.parse('2026-12-03T10:00Z'),core,gate,calls=0
  const directory=mkdtempSync(join(tmpdir(),'rainbow-inference-'))
  const open=()=>{
    core?.close()
    core=new CompanionCore({filename:join(directory,'test.db'),clock:()=>now})
    gate=new Inference(core,options=>{calls++;return execute(options)},limits)
  }
  open()
  t.after(()=>{core.close();rmSync(directory,{recursive:true,force:true})})
  return {open,get gate(){return gate},get calls(){return calls},get core(){return core},
    advance:()=>now+=86400000,
    run:(role='fish',purpose='chat',type='deepseek')=>gate.invoke(role,purpose,{type,prompt:'你好'})}
}
const stopped={code:'INFERENCE_STOPPED'}

test('reserve before concurrent dispatch, persist day and month limits without saving prompts',async t=>{
  const w=fixture(t,{day:2,month:3})
  const results=await Promise.allSettled([w.run(),w.run(),w.run()])
  assert.deepEqual(results.map(r=>r.status),['fulfilled','fulfilled','rejected'])
  w.open()
  await assert.rejects(w.run(),stopped)
  w.advance()
  await w.run()
  await assert.rejects(w.run(),stopped)
  assert.equal(w.calls,3)
  assert.equal(w.gate.status().monthCount,3)
  assert.ok(!JSON.stringify(w.core.rows('SELECT * FROM inference_log')).includes('你好'))
})
test('a billing failure stops this runtime across restarts; explicit resume keeps the debit',async t=>{
  const w=fixture(t,{},async()=>{if (!w.ready) throw Error('HTTP 402')})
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
test('background, event and role limits are independent and preserve foreground capacity',async t=>{
  const w=fixture(t,{role:3,event:1,wake:1,background:2})
  await w.gate.scope({event:'a',wake:true},()=>w.run())
  await assert.rejects(w.gate.scope({event:'b',wake:true},()=>w.run()),stopped)
  await w.run('fish','extract')
  await assert.rejects(w.run('dragon','organize'),stopped)
  await assert.rejects(w.gate.scope({event:'a'},()=>w.run()),stopped)
  await w.run()
  await assert.rejects(w.run(),stopped)
  await w.run('dragon')
  assert.equal(w.calls,4)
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

test('peer discussion has its own ceiling and cannot spend the next human turn',async t=>{
  const w=fixture(t,{peerTopic:1})
  const peer=()=>w.gate.scope({peerTopic:'room-A:post-1'},()=>w.run())
  await peer()
  w.open()
  await assert.rejects(peer(),stopped)
  await w.run()
  assert.equal(w.calls,2)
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
