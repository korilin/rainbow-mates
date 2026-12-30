import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompanionCore, hideCompanionDraft } from '../partner-server/companion/core.mjs'

function world(t) {
  const folder=mkdtempSync(join(tmpdir(),'rainbow-cognition-'))
  const filename=join(folder,'state.sqlite')
  const clock={now:Date.UTC(2026,11,4,7)}
  let core=new CompanionCore({filename,clock:()=>clock.now})
  t.after(()=>{core.close();rmSync(folder,{recursive:true,force:true})})
  const event=(id,options={})=>({id,spaceId:'studio',visibility:'group',observerIds:['fish','dragon'],actorId:'user',
    mentionIds:[],kind:'message',text:'我对这件事有个想法',at:clock.now,...options})
  return {get core(){return core},clock,event,reopen(){core.close();core=new CompanionCore({filename,clock:()=>clock.now})},folder}
}
const listen={participation:'listen',reason:'群友表达了自己的看法'}
const privateRoom={visibility:'direct',spaceId:'private',observerIds:['dragon']}
test('group members receive individually, can think in silence and keep different perspectives',t=>{
  const w=world(t)
  const e=w.event('meeting',{mentionIds:['dragon']})
  assert.equal(w.core.observe(e).duplicate,false)
  assert.deepEqual(w.core.observe(e).observerIds,['dragon','fish'])
  assert.equal(w.core.observe(e).duplicate,true)
  assert.throws(()=>w.core.observe({...e,text:'changed'}),{status:409})
  assert.equal(w.core.one('SELECT count(*) AS n FROM observation').n,2)
  assert.equal(w.core.sceneFor('newcomer','meeting'),null)
  w.core.applyDecision('dragon',w.core.sceneFor('dragon','meeting'),{...listen,episode:'我想进一步了解她的观点',affect:{valence:.4,arousal:.1},importance:4})
  w.core.applyDecision('fish',w.core.sceneFor('fish','meeting'),{participation:'speak',audience:'dragon',reason:'我有个不同的观点',affect:{valence:-.25,arousal:.2}})
  assert.equal(w.core.applyDecision('fish',w.core.sceneFor('fish','meeting'),listen).duplicate,true)
  assert.equal(w.core.profile('fish').decisions[0].audience,'dragon')
  assert.equal(w.core.history('dragon','studio')[0].id,'meeting')
  assert.equal(w.core.history('fish','studio')[0].id,'meeting')
  w.reopen()
  assert.equal(w.core.profile('dragon').decisions[0].participation,'listen')
  assert.equal(w.core.profile('dragon').affect.valence,0)
  assert.equal(w.core.profile('fish').affect.valence,0)
})
test('a role keeps personally received sources across audience changes and can cite them later',t=>{
  const w=world(t)
  const shared=w.event('shared')
  const received=[]
  w.core.onObservation=(role,event)=>received.push([role,event.id])
  w.core.observe(shared,['fish'])
  assert.equal(w.core.sceneFor('dragon','shared'),null)
  w.core.observe(shared,['dragon'])
  w.core.observe(shared,['dragon'])
  assert.deepEqual(received,[['fish','shared'],['dragon','shared']])
  w.core.observe(w.event('correction',privateRoom))
  w.core.observe(w.event('expanded',{observerIds:['dragon','newcomer']}))
  const scene=w.core.sceneFor('dragon','expanded')
  assert.deepEqual(w.core.decisionSources('dragon',['message:correction']),['correction'])
  w.core.applyDecision('dragon',scene,{...listen,sourceIds:['message:correction']})
  assert.deepEqual(w.core.history('dragon','studio').map(x=>x.id),['shared','expanded'])
  assert.deepEqual(w.core.history('fish','studio').map(x=>x.id),['shared'])
  assert.deepEqual(w.core.history('newcomer','studio').map(x=>x.id),['expanded'])
  assert.equal(w.core.history('fish','private').length,0)
  assert.throws(()=>w.core.applyDecision('newcomer',w.core.sceneFor('newcomer','expanded'),{...listen,sourceIds:['shared']}),{status:403})
})
test('identity has persistent versions and growth needs repeated evidence',t=>{
  const w=world(t)
  const before=w.core.contextEpoch('dragon')
  const identity=w.core.updateIdentity('dragon',{interests:['绘画'],expectedVersion:0})
  assert.equal(identity.version,1)
  assert.throws(()=>w.core.updateIdentity('dragon',{expectedVersion:0,quietEnd:0}),{status:409})
  assert.throws(()=>w.core.updateIdentity('dragon',{timeZone:'nonsense'}),{status:400})
  assert.ok(w.core.contextEpoch('dragon')>before)
  let view
  for (let i=1;i<=3;i++) {
    w.clock.now+=86400000
    const spoken=w.event('fish'+i,{actorId:'fish',text:'我想验证这项结果。',at:++w.clock.now})
    w.core.observe(spoken)
    const e=w.event('test'+i,{kind:'outcome',actorId:'system',text:'已完成一次验证。',at:++w.clock.now,
      outcome:{domain:'task',status:'success',actorId:'dragon',evidenceId:'verified'+i,choiceEventId:'attempt'+i}})
    w.core.observe(e)
    view=w.core.sceneFor('dragon',e.id)
    const selfEvidence={sourceId:e.id,quote:e.text,stance:'support'}
    const peerEvidence={sourceId:spoken.id,quote:spoken.text,origin:'reported',confidence:1}
    const d={...listen,habit:{key:'test-first',text:'运行测试使我的结论更可靠',...selfEvidence},
      narrative:i===3?{key:'tests',text:'这几次测试让我养成了先验证的习惯',...selfEvidence}:undefined,
      relationships:[{subject:'fish',fields:{desire:{value:'想验证结果',...peerEvidence}},
        trust:{...peerEvidence,delta:.1}}]}
    w.core.applyDecision('dragon',view,d)
    if(i<3) assert.equal(w.core.context('dragon',view).habits.length,0)
  }
  const state=w.core.context('dragon',view)
  assert.equal(state.habits[0].count,3)
  assert.deepEqual(state.relationships[0].reliability,[])
  assert.equal(state.narrative.length,1)
  const snapshot=join(w.folder,'backup.sqlite')
  w.core.backup(snapshot)
  const backup=new CompanionCore({filename:snapshot})
  try {assert.deepEqual(backup.profile('dragon').identity.interests,['绘画'])} finally {backup.close()}
})
test('a future action is tied to its origin, survives restart, and follows cancellation',t=>{
  const w=world(t)
  const event=w.event('promise',{at:++w.clock.now})
  w.core.observe(event)
  const scene=w.core.sceneFor('dragon',event.id)
  w.core.applyDecision('dragon',scene,{...listen,goals:[{key:'follow',kind:'commitment',text:'明天问候',status:'open',
    dueAt:w.clock.now+3600000,expiresAt:w.clock.now+86400000,followUpText:'了解最近情况'}]})
  const first=w.core.one('SELECT a.id,a.status,a.event_id,anchor.event_id AS anchor FROM action a JOIN action_anchor anchor ON anchor.action_id=a.id')
  assert.deepEqual([first.status,first.event_id,first.anchor],['pending','promise','promise'])
  w.reopen()
  assert.equal(w.core.one('SELECT id FROM action').id,first.id)
  const cancel=w.event('cancel',{at:++w.clock.now})
  w.core.observe(cancel)
  w.core.applyDecision('dragon',w.core.sceneFor('dragon',cancel.id),{...listen,goals:[{key:'follow',status:'cancelled'}]})
  assert.equal(w.core.one('SELECT status FROM action WHERE id=?',first.id).status,'cancelled')
})
test('control blocks remain private in drafts, complete replies and broken JSON',()=>{
  const body='@龙娘 我也想到这个问题。'
  assert.equal(hideCompanionDraft(body+'\n<companion-'),body)
  const full=body+'\n<companion-decision>{"participation":"speak"}</companion-decision>'
  assert.equal(hideCompanionDraft(full),body)
  assert.equal(hideCompanionDraft(body+'\n<companion-decision>{broken}'),body)
})

test('ingress atomically records every recipient or rolls back all observations',t=>{
  const {core,event}=world(t)
  core.db.exec('CREATE TABLE hook(role TEXT PRIMARY KEY)')
  core.onObservation=role=>{
    assert.ok(core.db.isTransaction)
    core.run('INSERT INTO hook VALUES(?)',role)
    if (role==='fish') throw new Error('capture failed')
  }
  assert.throws(()=>core.observe(event('failure')),/capture failed/)
  for (const table of ['hook','event','observation']) assert.equal(core.one('SELECT count(*) AS n FROM '+table).n,0)
})

test('working memory keeps a long-distance explicit reference without importing an unseen message',t=>{
  const {core,event,clock}=world(t)
  core.observe(event('old',{text:'功能A'}),['dragon'])
  for (let n=0;n<40;n++) core.observe(event('filler'+n,{at:++clock.now,text:'x'.repeat(1200)}))
  core.observe(event('new',{text:'计划周五上线。',at:++clock.now,replyToId:'old'}))
  const view=role=>core.context(role,core.sceneFor(role,'new')).workingMemory
  assert.ok(view('dragon').some(m=>m.id==='old'))
  assert.ok(!view('fish').some(m=>m.id==='old'))
})

test('a previous database is refused before schema writes',t=>{
  const folder=mkdtempSync(join(tmpdir(),'incompatible-role-'))
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  const filename=join(folder,'social.sqlite')
  const old=new DatabaseSync(filename)
  old.exec('CREATE TABLE decision(role, valence, arousal)')
  old.close()
  assert.throws(()=>new CompanionCore({filename}),/版本不匹配/)
  const check=new DatabaseSync(filename,{readOnly:true})
  assert.equal(check.prepare('PRAGMA user_version').get().user_version,0)
  assert.equal(check.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n,1)
  check.close()
})
