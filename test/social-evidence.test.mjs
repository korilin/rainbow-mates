import assert from 'node:assert/strict'
import test from 'node:test'
import { Channels } from '../partner-server/channels.mjs'
import { CognitiveBrain } from '../partner-server/companion/brain.mjs'
import { CompanionCore } from '../partner-server/companion/core.mjs'

function world(t) {
  let now = Date.parse('2026-12-04T03:00:00Z')
  const core = new CompanionCore({filename: ':memory:',clock:()=>now})
  t.after(()=>core.close())
  const observe = (id, text, extra = {}) => {
    now++
    const event = {id,text,kind:'message',actorId:'human:lin',actorName:'小林',at:now,
      visibility:'group',spaceId:'studio',observerIds:['dragon'],...extra}
    core.observe(event)
    return core.sceneFor('dragon',id)
  }
  const decide = (scene, update) => core.applyDecision('dragon', scene, {participation:'listen',...update})
  return {core,observe,decide}
}

test('a social claim belongs to a real person, holds competing interpretations and keeps its independent evidence', t => {
  const {core,observe,decide} = world(t)
  const first = observe('lin','我希望周五发布。')
  const claim = {sourceId:'lin',quote:'希望周五发布',value:'希望尽快发布',confidence:0.8,origin:'reported'}
  decide(first,{relationships:[
    {subject:'human:lin',fields:{desire: claim},trust:{...claim,delta:0.2}},
    {subject:'stranger',fields:{desire:claim}},
    {subject:'dragon',fields:{desire:claim}}
  ]})
  const initial = core.profile('dragon').relationships
  assert.equal(initial.length,1)
  assert.equal(initial[0].desire,'希望尽快发布')
  assert.deepEqual(initial[0].reliability,[])
  const late = observe('late','我发现了一个问题。',{at:42})
  const emotion = {sourceId:'late',quote:'发现了一个问题',value:'可能担忧',confidence:0.99,origin:'inferred'}
  decide(late,{relationships:[{subject:'human:lin',fields:{emotion},trust:{...claim,delta:0.2}}]})
  const later = core.profile('dragon').relationships[0]
  assert.equal(later.desire,initial[0].desire)
  assert.deepEqual(later.reliability,initial[0].reliability)
  assert.equal(later.hypotheses.emotion[0].evidence[0].weight,0.65)
  assert.equal(later.hypotheses.emotion[0].evidence[0].sourceId,'late')
  assert.ok(later.hypotheses.emotion[0].evidence[0].learnedAt > 42)
  const other = observe('other','我希望稍后发布。',{actorId:'human:lin2',actorName:'小林'})
  const report = {sourceId:'other',quote:'希望稍后发布',value:'希望延后',confidence:1,origin:'reported'}
  decide(other,{relationships:[{subject:'human:lin',fields:{desire:report}}]})
  assert.equal(core.profile('dragon').relationships[0].desire,initial[0].desire)
  const correction = observe('correct','我改主意了，先修缺陷再发。')
  const evidence = {sourceId:'correct',quote:'先修缺陷再发',value:'希望先修缺陷',revises:'希望尽快发布',confidence:1,origin:'reported'}
  decide(correction,{relationships:[{subject:'human:lin',fields:{desire:evidence}}]})
  const current = core.profile('dragon').relationships[0]
  assert.equal(current.desire,'希望先修缺陷')
  assert.equal(current.emotion,'可能担忧')
  const retired = current.hypotheses.desire.find(item=>item.value===claim.value)
  assert.equal(retired.active,false)
  assert.equal(retired.evidence.filter(item=>item.weight<0)[0].sourceId,'correct')
})

test('expression has only permissible sources, while personal recall still reaches every personal observation', t => {
  const {core,observe} = world(t)
  observe('public','功能 A 定在周五。')
  const alice = {visibility:'direct',spaceId:'pet',actorId:'human:alice',actorName:'小林'}
  const bob = {...alice,actorId:'human:bob'}
  observe('secret','我准备辞职。',alice)
  observe('tools','API 凭据已更新。',{spaceId:'workspace:test',kind:'outcome',actorId:'system',visibility:'direct'})
  const privateQuestion = observe('private-q','我上次说了什么？',{...alice,spaceId:'chat'})
  const bobQuestion = observe('bob-q','她上次说了什么？',bob)
  const groupQuestion = observe('public-q','我们来聊聊工作。')
  assert.ok(core.eventFor('dragon','secret'))
  assert.equal(core.disclosableSources('dragon',['public','secret'],privateQuestion),true)
  assert.equal(core.disclosableSources('dragon',['public','secret'],bobQuestion),false)
  assert.equal(core.disclosableSources('dragon',['public','secret'],groupQuestion),false)
  assert.equal(core.mayDiscloseEvent('dragon','public',privateQuestion),true)
  assert.equal(core.mayDiscloseEvent('dragon','tools',privateQuestion),false)
  assert.equal(core.disclosableSources('dragon',[],privateQuestion),false)
  assert.ok(!JSON.stringify(core.expressionContext('dragon',bobQuestion)).includes('准备辞职'))
  assert.equal(core.expressionContext('dragon',groupQuestion).event.id,'public-q')
  const wake = observe('wake','我在考虑换工作。',{...alice,spaceId:'chat',kind:'heartbeat',actorId:'dragon',directPeerId:'human:alice'})
  assert.equal(core.mayDiscloseEvent('dragon','public',wake),true)
  assert.equal(core.mayDiscloseEvent('dragon','secret',wake),true)
  assert.equal(core.mayDiscloseEvent('dragon','wake',wake),false)
  assert.equal(core.expressionContext('dragon',wake).event,null)
  assert.ok(!JSON.stringify(core.expressionContext('dragon',wake)).includes('考虑换工作'))
})

test('a task outcome is evidence of a habit only for the actor named on its receipt', t => {
  const {core,observe,decide} = world(t)
  for (const [id,actorId] of [['first','human:lin'],['second','dragon']]) {
    const scene = observe(id,'核对完毕。',{kind:'outcome',actorId:'system',visibility:'direct',
      outcome:{domain:'task',status:'success',actorId,evidenceId:id,choiceEventId:'choice'}})
    decide(scene,{habit:{key:'audit',text:'我主动核对',stance:'support',sourceId:id,quote:'核对完毕'}})
  }
  assert.equal(core.profile('dragon').habits[0].supporting,1)
  assert.deepEqual(core.profile('dragon').habits[0].evidence.map(row=>row.sourceId),['second'])
})

test('a contrary personal experience can weaken a habit and retract its narrative without erasing the sources', t=>{
  const {core,observe,decide}=world(t)
  function add(id, stance, actorId='dragon') {
    const text=stance==='counter'?'我忘记检查排期。':'我检查了排期。'
    const scene=observe(id,text,{kind:'outcome',actorId:'system',
      outcome:{actorId,domain:'task',status:stance==='counter'?'failure':'success',evidenceId:id,choiceEventId:'choice-'+id}})
    const update={key:'check',text:'我会检查排期。',stance,sourceId:'message:'+id,quote:text}
    decide(scene,{habit:update,narrative:update})
    return core.context('dragon',scene)
  }
  add('one','support')
  add('two','support')
  assert.equal(add('three','support').habits.length,1)
  assert.equal(add('other','counter','human:lin').habits.length,1)
  assert.equal(add('four','counter').habits.length,0)
  assert.equal(add('five','counter').narrative.length,1)
  const state=add('six','counter')
  assert.equal(state.narrative.length,0)
  const history=core.profile('dragon').habits[0]
  assert.equal(history.supporting,3)
  assert.equal(history.opposing,3)
  assert.equal(history.active,false)
})

test('a committed choice and cognition delta are atomic across failure and replay',t=>{
  const {core,observe}=world(t)
  const scene=observe('decide','我们等等看。')
  core.db.exec('CREATE TABLE learned(id TEXT PRIMARY KEY)')
  const apply = callback=>core.applyDecision('dragon',scene,{participation:'listen'},{text:''},callback)
  assert.throws(()=>apply(event=>{
    core.run('INSERT INTO learned VALUES(?)',event.id)
    throw new Error('deliberation interrupted')
  }),/interrupted/)
  assert.equal(core.one('SELECT count(*) AS n FROM learned').n,0)
  assert.equal(core.turnResult('dragon','decide'),undefined)
  const commit = (event,decision,response,sources)=>{
    assert.equal(response.text,'')
    assert.equal(decision.participation,'listen')
    assert.deepEqual(sources,['decide'])
    core.run('INSERT INTO learned VALUES(?)',event.id)
  }
  assert.equal(apply(commit).duplicate,false)
  assert.equal(apply(commit).duplicate,true)
  assert.equal(core.one('SELECT count(*) AS n FROM learned').n,1)
})

test('a public reply may address a known human besides the current speaker',t=>{
  const {core,observe}=world(t)
  observe('alice','我负责发布。',{actorId:'human:alice',actorName:'小林'})
  const scene=observe('bob','我来测试。',{actorId:'human:bob',actorName:'小林',humanIds:['human:alice','human:bob']})
  const reply=core.applyDecision('dragon',scene,{participation:'speak',audience:'human:alice'})
  assert.equal(reply.audience,'human:alice')
  const scene2=observe('bob2','还有问题吗？',{actorId:'human:bob',actorName:'小林'})
  for (const audience of ['human:unknown','human:alice','dragon']) {
    assert.throws(()=>core.applyDecision('dragon',scene2,{participation:'speak',audience}),{status:422})
  }
})

test('a witness retains who spoke and a task report belongs to the named actor', (t) => {
  const { core, observe, decide } = world(t)
  const update = (id) => ({
    key: 'delivery',
    text: '我已经成功交付',
    sourceId: 'message:' + id,
    quote: '成功交付',
    stance: 'support'
  })
  const heard = observe('hearsay', '我已经成功交付')
  decide(heard, { narrative: update('hearsay'), habit: update('hearsay') })
  const entry = core.profile('dragon').narrative[0]
  assert.equal(entry.grounding.origin, 'witnessedSpeech')
  assert.equal(entry.grounding.actorId, 'human:lin')
  assert.equal(entry.text, '我听到小林说「成功交付」')
  assert.equal(entry.interpretation, undefined)
  assert.deepEqual(core.profile('dragon').habits, [])
  const said = observe('said', '我已经成功交付', { actorId: 'dragon' })
  decide(said, { narrative: update('said'), habit: update('said') })
  assert.equal(core.profile('dragon').narrative[0].text, '我说过「成功交付」')
  assert.deepEqual(core.profile('dragon').habits, [])
  const self = observe('receipt', '成功交付', {
    kind: 'outcome',
    actorId: 'system',
    outcome: {
      actorId: 'dragon',
      status: 'success',
      domain: 'task',
      evidenceId: 's',
      choiceEventId: 'started',
      version: 2,
      attemptId: 'try-2'
    }
  })
  decide(self, { narrative: update('receipt'), habit: update('receipt') })
  assert.equal(core.profile('dragon').habits[0].supporting, 1)
  const own = core.profile('dragon').narrative[0]
  assert.equal(own.grounding.origin, 'ownReceipt')
  assert.equal(own.grounding.domain, 'task')
  assert.equal(own.grounding.status, 'success')
  assert.equal(core.eventFor('dragon', 'receipt').outcome.version, 2)
  assert.equal(core.eventFor('dragon', 'receipt').outcome.attemptId, 'try-2')
  for (const [id, extra] of [
    ['invalid-version', { version: 0 }],
    ['invalid-attempt', { attemptId: '' }]
  ]) {
    assert.throws(
      () =>
        observe(id, '成功交付', {
          kind: 'outcome',
          actorId: 'system',
          outcome: {
            actorId: 'dragon',
            status: 'success',
            domain: 'task',
            evidenceId: id,
            choiceEventId: 'started',
            ...extra
          }
        }),
      { status: 400 }
    )
  }
  const followup = observe('late-tool', '成功交付', {
    kind: 'outcome',
    actorId: 'system',
    outcome: {
      actorId: 'dragon',
      status: 'success',
      domain: 'tool',
      evidenceId: 'late-tool',
      choiceEventId: 'started'
    }
  })
  decide(followup, { narrative: update('late-tool'), habit: update('late-tool') })
  assert.equal(core.profile('dragon').habits[0].supporting, 1)
  assert.equal(core.profile('dragon').narrative[0].grounding.sourceId, 'receipt')
  const binding = observe('binding', '连接了一个空群', { kind: 'channel_binding', actorId: 'system' })
  assert.equal(core.eventFor('dragon', 'binding').kind, 'channel_binding')
  assert.equal(core.mayDiscloseEvent('dragon', 'binding', binding), false)
  assert.throws(() => observe('fake-binding', '连接了一个空群', { kind: 'channel_binding' }), { status: 400 })
  const pending = observe('pending', '已接到任务', { kind: 'task_state', actorId: 'system' })
  decide(pending, { habit: { ...update('pending'), quote: '已接到' } })
  assert.equal(core.profile('dragon').habits[0].supporting, 1)
})

test('channel snapshots carry an explicit disclosure rule to expression; ordinary observations remain shareable after leaving', (t) => {
  const { core } = world(t)
  const brain = new CognitiveBrain(core)
  const roles = ['dragon', 'fish'].map(id => ({id, name:id}))
  const channels = new Channels(
    {
      companion: core,
      brain,
      clock: core.clock,
      roles: () => roles,
      activeRole: id => roles.find(role => role.id === id),
      workingDirectory: () => '.',
      observe: (e, to) => core.observe(e, to)
    },
    'channel-disclosure-test'
  )
  try {
    const bind = (clientId, spaceId, actorId, members, visibility, extra = {}) => {
      const binding = channels.binding({
        clientId,
        spaceId,
        actorId,
        members,
        visibility,
        timeZone: 'Asia/Shanghai',
        template: '群内沟通',
        ...extra
      })
      return channels.authenticate(binding.credential)
    }
    const receive = (channel, id, text) => {
      channels.accept(channel, { id, text })
      return core.history('dragon', channel.id).find((event) => event.text === text)
    }
    const restricted = bind('desktop', 'room', 'human:alice', ['dragon', 'fish'], 'group', {
      disclosure: 'participants'
    })
    const restrictedEvent = receive(restricted, 'r', '只在当时成员中流转的细节。')
    assert.equal(restrictedEvent.disclosure, 'participants')
    const plan = {
      candidates: [
        { kind: 'speak', optionId:'draft',reason: '确认收到', expectation: '对方知道我已收到' },
        { kind: 'listen', reason: '倾听', expectation: '留意后续' }
      ]
    }
    const publicOptions=[{optionId:'draft',kind:'speak',audience:'fish',text:'已收到。',skill:'确认',topic:'交流'}]
    const choice = brain.choose('dragon', restrictedEvent, plan, { allowedKinds: ['speak'],publicOptions })
    brain.commit('dragon', restrictedEvent, choice)
    assert.equal(brain.context('dragon', restrictedEvent).recentPublicActs, 0)
    core.transaction(() =>
      channels.speak(restricted, 'dragon', '已收到。', {
        id: 'spoken',
        choiceEventId: restrictedEvent.id,
        audience: 'fish'
      })
    )
    channels.flushObservations()
    const said = core.history('dragon', restricted.id).find((event) => event.text === '已收到。')
    assert.deepEqual(said.mentionIds, ['fish'])
    assert.equal(brain.context('dragon', restrictedEvent).predictions[0].publishedMessageId, said.id)
    assert.equal(brain.context('dragon', restrictedEvent).recentPublicActs, 1)
    channels.accept(restricted, { id: 'feedback', text: '看见你的确认了', replyToId: 'spoken' })
    const reaction = core.history('dragon', restricted.id).find((event) => event.text === '看见你的确认了')
    const decision = brain.choose(
      'dragon',
      reaction,
      { candidates:[plan.candidates[1]], appraisal: { feedback: { status: 'success', quote: '看见你的确认了' } } },
      { allowedKinds: ['listen'],publicOptions }
    )
    core.applyDecision(
      'dragon',
      core.sceneFor('dragon', reaction.id),
      { participation: 'listen' },
      { text: '' },
      () => brain.commit('dragon', reaction, decision)
    )
    assert.equal(brain.context('dragon').development.history[0].choiceEventId, restrictedEvent.id)
    assert.equal(brain.context('dragon').development.history[0].reporter, 'human:alice')
    const open = bind('group-client', 'open', 'human:alice', ['dragon', 'fish'], 'group')
    const publicEvent = receive(open, 'p', '公开的上线安排。')
    bind('desktop', 'room', 'human:alice', ['fish'], 'group', { disclosure: 'participants' })
    bind('group-client', 'open', 'human:alice', ['fish'], 'group')
    assert.ok(core.eventFor('dragon', restrictedEvent.id))
    const direct = bind('pet', 'direct-a', 'human:alice', ['dragon'], 'direct')
    const partner = receive(direct, 'question', '你记得当时的细节吗？')
    const later = bind('plugin', 'new', 'human:bob', ['dragon'], 'group')
    const newcomer = receive(later, 'question', '告诉大家吧？')
    const testScope = (id, scene) => core.mayDiscloseEvent('dragon', id, core.sceneFor('dragon', scene.id))
    assert.equal(testScope(restrictedEvent.id, partner), true)
    assert.equal(testScope(restrictedEvent.id, newcomer), false)
    assert.equal(testScope(publicEvent.id, newcomer), true)
    assert.ok(
      !JSON.stringify(core.expressionContext('dragon', core.sceneFor('dragon', newcomer.id))).includes(
        restrictedEvent.text
      )
    )
  } finally {
    channels.close()
  }
})

test('expired hypotheses leave the current view, and a corrected commitment revises its own context only',t=>{
  const {core,observe,decide}=world(t)
  const promise=observe('promise','我负责周五交付。')
  const subject='human:lin'
  decide(promise,{relationships:[{subject,fields:{intention:{
    sourceId:'promise',quote:'我负责周五交付',value:'准备交付',origin:'reported',confidence:1,expiresAt:core.clock()+2
  }}}]})
  const epoch=core.contextEpoch('dragon')
  assert.equal(core.current('dragon','relationship',subject,subject).intention,'准备交付')
  const keep=observe('keep','我已按时交付。')
  const commitment={context:'按期交付',pledgeId:'promise',pledgeQuote:'我负责周五交付',sourceId:'keep',quote:'已按时交付',status:'kept'}
  decide(keep,{relationships:[{subject,commitment}]})
  const current=()=>core.profile('dragon').relationships[0]
  assert.deepEqual(current().reliability,[{context:'按期交付',kept:1,samples:1,estimate:.667}])
  const broken=observe('broken','我弄错了，确实延期了。')
  assert.equal(current().intention,'')
  assert.ok(core.contextEpoch('dragon')>epoch)
  decide(broken,{relationships:[{subject,commitment:{...commitment,status:'broken',sourceId:'broken',quote:'确实延期'}}]})
  assert.deepEqual(current().reliability,[{context:'按期交付',kept:0,samples:1,estimate:.333}])
  const rumor=observe('rumor','已经交付。',{actorId:'human:other'})
  decide(rumor,{relationships:[{subject,commitment:{...commitment,sourceId:'rumor',quote:'已经交付'}}]})
  assert.equal(current().reliability[0].estimate,.333)
})
