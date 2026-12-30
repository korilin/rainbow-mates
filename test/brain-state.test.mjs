import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompanionCore } from '../partner-server/companion/core.mjs'
import { publicSelf } from '../partner-server/companion/public-experience.mjs'
import { CognitiveBrain } from '../partner-server/companion/brain.mjs'
function world(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rainbow-self-'))
  let now = Date.UTC(2026, 11, 4, 10)
  let core, brain
  const open = () => {
    core = new CompanionCore({ filename: join(directory, 'social.sqlite'), clock: () => now })
    brain = new CognitiveBrain(core)
  }
  open()
  t.after(() => {
    core.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const observe = (id, props = {}) => {
    const event = {
      id,
      kind: 'message',
      spaceId: 'studio',
      spaceName: '工作室',
      actorId: 'user',
      text: '我来描述一下进展。',
      observerIds: ['dragon', 'fish'],
      visibility: 'group',
      timeZone: 'Asia/Shanghai',
      at: now,
      ...props
    }
    core.observe(event)
    return core.eventFor(event.observerIds[0], id)
  }
  const outcome = (id, role, choiceEventId, status, domain = 'task', extra = {}) =>
    observe(id, {
      kind: 'outcome',
      actorId: 'system',
      observerIds: [role],
      visibility: 'direct',
      spaceId: 'tasks',
      clientId: 'partner-runtime',
      text: status === 'success' ? '测试通过，文件已经交付。' : '测试未通过，交付已中止。',
      outcome: { choiceEventId, actorId: role, domain, status, evidenceId: id },
      ...extra
    })
  return {
    get core() {
      return core
    },
    get brain() {
      return brain
    },
    observe,
    outcome,
    choose(role, event, proposal, policy = {}) {
      const publicOptions = []
      const candidates = proposal.candidates.map((candidate) => {
        if (!['speak', 'ask', 'work'].includes(candidate.kind)) return candidate
        const { skill, topic, audience, ...rating } = candidate
        const optionId = event.id + '/' + publicOptions.length
        publicOptions.push({
          optionId,
          kind: candidate.kind,
          skill: skill || candidate.kind,
          topic: topic || '',
          audience: audience || 'group',
          text: '核对预定行动。'
        })
        return { ...rating, optionId }
      })
      return brain.choose(role, event, { ...proposal, candidates }, { ...policy, publicOptions })
    },
    advance(ms) {
      now += ms
    },
    reopen() {
      core.close()
      open()
    }
  }
}

function candidate(kind, params = {}) {
  return {
    kind,
    utility: 0.5,
    effort: 0.4,
    confidence: 0.5,
    identityFit: 0.5,
    reason: '评估这次具体行动',
    expectation: '对方可以核实行动结果。',
    ...params
  }
}

const proposal = (candidates, appraisal = {}) => ({ appraisal, candidates })
const ownWork = (topic) =>
  proposal([candidate('work', { skill: '绘图', topic, utility: 0.9 }), candidate('listen')], {
    focus: '画好第一张示意图',
    uncertainty: 'medium'
  })
const quiet = (appraisal) => proposal([candidate('reflect'), candidate('listen')], appraisal)

test('the same work can be selected with or without a bound utterance and each learns only from its own receipt', t => {
  const w = world(t)
  const role = 'dragon'
  const event = w.observe('coordinate', {mentionIds:[role]})
  const work = {kind:'work', optionId:'task', topic:'排期', skill:'核对便笺', audience:'group', text:'',
    used:[{id:'date',version:1,reason:'确定核对对象'},{id:'document',version:2,reason:'找到便笺'}],
    action:{kind:'update',taskId:'schedule',version:1,instructions:'核对便笺'}}
  const speech = {kind:'speak',optionId:'answer',topic:'窗口',skill:'解释上线时间',audience:'fish',text:'计划周五上线。',
    used:[{id:'date',version:1,reason:'回答排期'}]}
  const publicOptions = [work, speech]
  const pair = candidate('work', {optionId:'task', speechOptionId:'answer', speechConfidence:0.22,
    speechExpectation:'小绿能确认时间', utility:1, confidence:0.94, identityFit:1, effort:0})
  const solo = candidate('work', {optionId:'task',utility:0})
  const talk = candidate('speak', {optionId:'answer',utility:0})
  const listen = candidate('listen', {utility:0})
  const decide = (first, allowedKinds, rest = [solo,talk,listen]) => w.brain.choose(role,event,
    proposal([first,...rest], {socialDemand:0.9}), {publicOptions,allowedKinds})
  assert.throws(() => decide({...pair,speech:{...speech,text:'改变原话'}}), {status:422})
  assert.throws(() => decide({...pair,speechOptionId:'not-from-this-turn'}), {status:422})
  assert.throws(() => decide({...pair,speechOptionId:'task'}), {status:422})
  assert.throws(() => decide({...talk,speechOptionId:'answer'}), {status:422})
  assert.throws(() => decide(pair,undefined,[pair,listen]), {status:422})
  for (const only of ['work','speak','listen']) assert.throws(()=>decide(pair,[only]),{status:422})
  const intent = decide(pair)
  assert.deepEqual(intent.selected.speech,{...speech,when:'work_accepted'})
  assert.deepEqual(intent.selected.publicOption,work)
  assert.equal(intent.attentionSignals.mentioned,true)
  const response = {kind:'work',text:'',audience:work.audience,action:work.action,speech:intent.selected.speech}
  w.core.applyDecision(role,w.core.sceneFor(role,event.id),{participation:'speak',audience:speech.audience},
    response,() => w.brain.commit(role,event,intent))
  const publish = (messageId, delivery) => w.brain.recordPublication(role,event.id,{messageId,spaceId:event.spaceId,at:event.at,delivery})
  w.observe('utterance',{actorId:role,choiceEventId:event.id,audience:'fish',text:speech.text})
  assert.equal(publish('utterance',false),true)
  assert.equal(publish('utterance',false),false)
  const reaction = w.observe('fish-reply',{actorId:'fish',replyToId:'utterance',text:'懂了，谢谢说明。'})
  w.brain.commit(role,reaction,w.choose(role,reaction,quiet({feedback:{status:'success',quote:'懂了'}})))
  const early = w.outcome('execution-failed',role,event.id,'failure')
  assert.equal(w.brain.learnOutcome(role,early),false)
  assert.deepEqual(w.brain.context(role).development.capabilities.map(c => c.skill),[speech.skill])
  assert.equal(w.brain.recordWork(role,event.id),true)
  assert.equal(w.brain.recordWork(role,event.id),false)
  w.observe('artifact',{actorId:role,choiceEventId:event.id,text:speech.text})
  assert.equal(publish('artifact',true),true)
  assert.equal(w.brain.publishedRecall('message:utterance',role,speech.text),true)
  assert.equal(w.brain.publishedRecall('message:artifact',role,speech.text),false)
  assert.equal(w.brain.publishedRecall('message:utterance',role,'替换的正文'),false)
  const review = w.observe('reflection')
  w.brain.commit(role,review,w.choose(role,review,quiet({preferenceEvidence:{stance:'support',sourceIds:['utterance',early.id]}})))
  const state = w.brain.context(role,event)
  const byKind = Object.fromEntries(state.predictions.filter(p => p.eventId === event.id).map(p => [p.kind,p]))
  assert.equal(byKind.speak.publishedMessageId,'utterance')
  assert.equal(byKind.speak.predicted,0.22)
  assert.equal(byKind.speak.outcome,'success')
  assert.equal(byKind.work.publishedMessageId,'artifact')
  assert.equal(byKind.work.predicted,0.94)
  assert.equal(byKind.work.outcome,'failure')
  assert.deepEqual(state.development.preferences.map(p => [p.kind,p.skill,p.samples]).sort(),[['speak',speech.skill,1],['work',work.skill,1]])
  w.reopen()
  assert.deepEqual(w.brain.context(role,event),state)
  assert.equal(JSON.stringify(decide({...pair,speechOptionId:'tampered'}).selected),JSON.stringify(intent.selected))
  assert.deepEqual(w.core.turnResult(role,event.id),response)
})

test('the planner owns the choice and sees distinct state after publication and rest', (t) => {
  const w = world(t)
  w.core.updateIdentity('dragon', { baselineValence: 1, baselineArousal: 0.15, interests: ['与朋友聊天'] })
  w.core.updateIdentity('fish', { baselineValence: -1, baselineArousal: 0.75 })
  const event = w.observe('idea')
  const options = proposal([candidate('speak'), candidate('listen')])
  const social = w.choose('dragon', event, options)
  const reserved = w.choose('fish', event, options)
  assert.equal(social.selected.kind, 'speak')
  assert.equal(reserved.selected.kind, 'speak')
  assert.notEqual(social.before.affect.valence,reserved.before.affect.valence)
  const before = w.brain.context('dragon', event)
  assert.equal(
    w.core.transaction(() => w.brain.commit('dragon', event, social)),
    true
  )
  assert.equal(w.brain.commit('dragon', event, social), false)
  const intended = w.brain.context('dragon', event)
  assert.equal(intended.recentPublicActs, 0)
  assert.equal(intended.predictions[0].publishedMessageId, null)
  assert.equal(intended.drives.connection, before.drives.connection)
  assert.equal(intended.drives.rest, before.drives.rest)
  const receipt = { messageId: 'actual-id', spaceId: event.spaceId, at: event.at }
  assert.equal(w.brain.recordPublication('dragon', event.id, receipt), true)
  assert.equal(w.brain.recordPublication('dragon', event.id, receipt), false)
  const after = w.brain.context('dragon', event)
  assert.equal(after.predictions[0].publishedMessageId, 'actual-id')
  assert.deepEqual(after.drives,before.drives)
  assert.equal(after.recentPublicActs, 1)
  w.advance(12 * 3_600_000)
  const rested = w.brain.context('dragon', event)
  assert.deepEqual(rested.drives,before.drives)
  assert.equal(rested.recentPublicActs, 0)
  assert.deepEqual(w.choose('dragon', event, options), social)
  assert.throws(() => w.choose('stranger', event, options), { status: 403 })
  assert.throws(()=>w.choose('fish',event,options,{allowedKinds:['listen']}),{status:422})
  assert.throws(() => w.choose('fish', event, options, { allowedKinds: ['work'] }), { status: 422 })
})

test('independent outcomes change future predictions, contradict earlier evidence and survive a restart', (t) => {
  const w = world(t)
  const topic = '团队绘图'
  for (const role of ['dragon', 'fish']) w.core.updateIdentity(role, { baselineValence: 0, baselineArousal: 0.35 })
  for (let n = 0; n < 5; n++) {
    const question = w.observe('job' + n)
    for (const role of ['dragon', 'fish']) {
      const intent = w.choose(role, question, ownWork(topic), { allowedKinds: ['work'] })
      w.brain.commit(role, question, intent)
      w.brain.recordWork(role, question.id)
      const signal = w.outcome(role + n, role, question.id, role === 'dragon' ? 'success' : 'failure')
      assert.equal(w.brain.learnOutcome(role, signal), true)
      assert.equal(w.brain.learnOutcome(role, signal), false)
    }
    w.advance(48 * 3_600_000)
  }
  const decision = w.observe('new-room', { spaceId: 'pet' })
  const options = proposal([candidate('work', { skill: '绘图', topic }), candidate('listen', { utility: 0.45 })], {
    goalRelevance: 0.6
  })
  const preferWork = w.choose('dragon', decision, options)
  const preferWait = w.choose('fish', decision, options)
  assert.equal(preferWork.selected.kind, 'work')
  assert.equal(preferWait.selected.kind, 'work')
  assert.ok(preferWait.predicted < preferWork.predicted)
  const good = w.brain.context('dragon').development
  const bad = w.brain.context('fish').development
  assert.deepEqual(good.traits,bad.traits)
  assert.ok(good.capabilities[0].estimate > 0.7)
  assert.ok(bad.capabilities[0].estimate < 0.3)
  assert.equal(good.history[0].sourceId, 'dragon4')
  assert.equal(good.history[0].choiceEventId, 'job4')
  assert.equal(good.history[0].changes.surprise > 0, true)
  const before = good.traits.persistence.value
  w.reopen()
  assert.deepEqual(w.brain.context('dragon').development, good)
  const next = w.observe('job5')
  w.brain.commit('dragon', next, w.choose('dragon', next, ownWork(topic), { allowedKinds: ['work'] }))
  w.brain.recordWork('dragon', next.id)
  w.brain.learnOutcome('dragon', w.outcome('counterexample', 'dragon', 'job5', 'failure'))
  assert.equal(w.brain.context('dragon').development.traits.persistence.value,before)
  assert.ok(w.brain.context('dragon').development.capabilities[0].estimate<good.capabilities[0].estimate)
})

test('a final result supersedes correlated tool receipts; reported stories cannot train another role', (t) => {
  const w = world(t)
  const action = w.observe('paint')
  const proposal = w.choose('dragon', action, ownWork('绘图'), { allowedKinds: ['work'] })
  const early = w.outcome('tool-before-commit', 'dragon', action.id, 'success', 'tool')
  assert.equal(w.brain.learnOutcome('dragon', early), false)
  w.brain.commit('dragon', action, proposal)
  assert.equal(w.brain.context('dragon').development.capabilities.length, 0)
  w.brain.recordWork('dragon', action.id)
  assert.equal(w.brain.context('dragon').development.capabilities[0].samples, 1)
  for (let i = 0; i < 9; i++) {
    assert.equal(
      w.brain.learnOutcome('dragon', w.outcome('step' + i, 'dragon', action.id, 'success', 'tool')),
      true
    )
  }
  assert.equal(w.brain.context('dragon').development.capabilities[0].samples, 1)
  const final = w.outcome('final', 'dragon', action.id, 'failure')
  assert.equal(w.brain.learnOutcome('dragon', final), true)
  w.advance(100)
  const late = w.outcome('late-tool', 'dragon', action.id, 'success', 'tool')
  assert.equal(w.brain.learnOutcome('dragon', late), true)
  const [cap] = w.brain.context('dragon').development.capabilities
  assert.equal(cap.samples, 1)
  assert.equal(cap.estimate, 0.4)
  assert.equal(w.brain.context('dragon').development.history[0].changes.effective, false)
  assert.equal(w.brain.learnOutcome('fish', final), false)
  const wrong = w.outcome('other-outcome', 'fish', action.id, 'success', 'task', {
    actorId: 'user',
    outcome: {
      choiceEventId: action.id,
      actorId: 'dragon',
      domain: 'task',
      status: 'success',
      evidenceId: 'wrong'
    }
  })
  assert.equal(w.brain.learnOutcome('fish', wrong), false)
  const hearsay = w.observe('story', { text: '别人说这个图画得很好', replyToId: action.id })
  assert.equal(w.brain.learnOutcome('dragon', { ...hearsay, outcome: final.outcome }), false)
  assert.equal(w.brain.context('fish').development.capabilities.length, 0)
})

test('social feedback requires a published act and the exact capability retains the counterexample', (t) => {
  const w = world(t)
  const opening = w.observe('question')
  const s = w.choose('dragon', opening, proposal([candidate('speak', { skill: '解释' }), candidate('listen')]), {
    allowedKinds: ['speak']
  })
  w.brain.commit('dragon', opening, s)
  w.observe('actual-reply', {
    actorId: 'dragon',
    replyToId: opening.id,
    choiceEventId: opening.id,
    text: '我再举个例子。'
  })
  const unconfirmed = w.observe('unconfirmed', { replyToId: 'actual-reply', text: '我听懂了' })
  w.brain.commit(
    'dragon',
    unconfirmed,
    w.choose('dragon', unconfirmed, quiet({ feedback: { status: 'success', quote: '听懂了' } }))
  )
  assert.equal(w.brain.context('dragon').development.history.length, 0)
  w.brain.recordPublication('dragon', opening.id, {
    messageId: 'actual-reply',
    spaceId: opening.spaceId,
    at: opening.at
  })
  const response = w.observe('thanks', { replyToId: 'actual-reply', text: '这个例子帮我弄懂了' })
  w.brain.commit(
    'dragon',
    response,
    w.choose('dragon', response, quiet({ feedback: { status: 'success', quote: '帮我弄懂了' } }))
  )
  assert.equal(w.brain.context('dragon').development.capabilities[0].skill, '解释')
  assert.equal(w.brain.context('dragon').development.history[0].reporter, 'user')
  const stranger = w.observe('unknown', { text: '大家都喜欢这个解释' })
  w.brain.commit(
    'dragon',
    stranger,
    w.choose(
      'dragon',
      stranger,
      quiet({
        feedback: { status: 'success', quote: '都喜欢' }
      })
    )
  )
  const next = w.observe('another-explanation')
  w.brain.commit(
    'dragon',
    next,
    w.choose('dragon', next, proposal([candidate('speak', { skill: '解释' }), candidate('listen')]), {
      allowedKinds: ['speak']
    })
  )
  w.observe('another-reply', { actorId: 'dragon', replyToId: next.id, choiceEventId: next.id })
  w.brain.recordPublication('dragon', next.id, { messageId: 'another-reply', spaceId: next.spaceId, at: next.at })
  const counter = w.observe('doubt', { replyToId: 'another-reply', text: '这个例子仍不容易懂' })
  w.brain.commit(
    'dragon',
    counter,
    w.choose(
      'dragon',
      counter,
      quiet({
        feedback: { status: 'failure', quote: '不容易懂' }
      })
    )
  )
  const [ability] = w.brain.context('dragon').development.capabilities
  assert.equal(ability.samples, 2)
  assert.equal(ability.estimate, 0.5)
  assert.deepEqual(new Set(ability.sources.map((r) => r.status)), new Set(['success', 'failure']))
  assert.deepEqual(w.brain.context('dragon').development.preferences, [])
  assert.equal(w.brain.context('dragon').development.history.length, 2)
})

test('a preference citing a provisional tool result loses that vote when the final task contradicts it', (t) => {
  const w = world(t)
  const initial = w.observe('task')
  w.brain.commit('dragon', initial, w.choose('dragon', initial, ownWork('绘图'), { allowedKinds: ['work'] }))
  w.brain.recordWork('dragon', initial.id)
  w.brain.learnOutcome('dragon', w.outcome('tool', 'dragon', 'task', 'success', 'tool'))
  const reflection = w.observe('reflect-on-drawing')
  const preferenceEvidence = { stance: 'support', sourceIds: ['task', 'message:tool'] }
  w.brain.commit('dragon', reflection, w.choose('dragon', reflection, quiet({ preferenceEvidence })))
  assert.equal(w.brain.context('dragon').development.preferences[0].samples, 1)
  w.brain.learnOutcome('dragon', w.outcome('delivery', 'dragon', 'task', 'failure'))
  const development = w.brain.context('dragon').development
  assert.equal(development.preferences[0].samples, 0)
  assert.equal(development.preferences[0].sources[0].valid, 0)
  assert.equal(development.preferences[0].confidence, 0.5)
  assert.deepEqual(
    development.capabilities[0].sources.map((s) => [s.outcomeId, s.status]),
    [['delivery', 'failure']]
  )
})

test('a single action is valid, a mention is auditable while silence remains possible', (t) => {
  const w = world(t)
  const original = w.observe('general')
  const notification = w.observe('cc', { mentionIds: ['dragon'] })
  const offered = proposal([
    candidate('listen'),
    candidate('speak', { audience: 'fish' })
  ])
  const scores = (event) => w.choose('dragon', event, offered)
  const plain = scores(original)
  const cc = scores(notification)
  const speech = (choice) => choice.alternatives.find((a) => a.kind === 'speak')
  assert.equal(plain.attentionSignals.mentioned,false)
  assert.ok(cc.attentionSignals.mentioned)
  assert.equal(speech(cc).audience, 'fish')
  assert.deepEqual(cc.attentionSignals, { mentioned: true, audience: null, sourceId: 'cc' })
  assert.equal(cc.selected.kind, 'listen')
  assert.equal(scores({ ...original, mentionIds: ['dragon'] }).attentionSignals.mentioned,false)
  assert.equal(w.choose('dragon',original,proposal([candidate('work')])).selected.kind,'work')
  assert.throws(()=>w.choose('dragon',original,proposal([])),{status:422})
})

test('a direct social reaction to a published work result is attributable but cannot certify task performance', (t) => {
  const w = world(t)
  const work = w.observe('work')
  w.brain.commit('dragon', work, w.choose('dragon', work, ownWork('绘图'), { allowedKinds: ['work'] }))
  w.brain.recordWork('dragon', work.id)
  assert.equal(
    w.brain.recordPublication('dragon', work.id, { messageId: 'delivery', spaceId: work.spaceId, at: work.at }),
    true
  )
  w.observe('delivery', { actorId: 'dragon', choiceEventId: work.id, text: '图发出来了' })
  const reply = w.observe('reply', { replyToId: 'delivery', text: '我喜欢这张图' })
  w.brain.commit(
    'dragon',
    reply,
    w.choose('dragon', reply, quiet({ feedback: { status: 'success', quote: '我喜欢这张图' } }))
  )
  const learned = w.brain.context('dragon', work)
  assert.equal(learned.recentPublicActs, 1)
  assert.equal(learned.development.history[0].domain, 'social')
  assert.equal(learned.development.history[0].changes.effective, false)
  assert.equal(learned.predictions.find((p) => p.eventId === 'work').outcome, null)
  assert.deepEqual(learned.development.capabilities, [])
  w.brain.learnOutcome('dragon', w.outcome('actual', 'dragon', work.id, 'failure'))
  assert.ok(w.brain.context('dragon', work).development.capabilities[0].estimate < 0.5)
})

test('an audience can hear grounded learned preferences, practiced skills and habits without seeing the private reflection', (t) => {
  const w = world(t)
  const visible = '漆线画',
    skill = '起草提纲',
    privateReflection = '上次无人知晓的感想-PRIVATE'
  const room = { humanIds: ['human:alice'], actorId: 'human:alice', disclosure: 'participants' }
  for (let n = 0; n < 3; n++) {
    w.advance(86400000)
    const anchor = w.observe('topic' + n, { ...room, text: '请聊聊' + visible + '的工艺。' })
    const choice = w.choose(
      'dragon',
      anchor,
      proposal([candidate('speak', { skill, topic: visible, reason: privateReflection }), candidate('listen')]),
      { allowedKinds: ['speak'] }
    )
    w.brain.commit('dragon', anchor, choice)
    const spoken = w.observe('spoken' + n, {
      ...room,
      actorId: 'dragon',
      choiceEventId: anchor.id,
      text: '讨论' + visible + '时，我先' + skill + '。'
    })
    w.brain.recordPublication('dragon', anchor.id, {
      messageId: spoken.id,
      spaceId: spoken.spaceId,
      at: spoken.at
    })
    const reply = w.observe('reply' + n, { ...room, replyToId: spoken.id, text: '这个提纲能看懂。' })
    const appraisal = {
      feedback: { status: 'success', quote: '提纲能看懂' },
      preferenceEvidence: { stance: 'support', sourceIds: [spoken.id] }
    }
    const next = w.choose('dragon', reply, quiet(appraisal))
    const note = {
      activity: 'speech',
      key: privateReflection,
      text: privateReflection,
      stance: 'support',
      sourceId: spoken.id,
      quote: '我先起草提纲'
    }
    w.core.applyDecision(
      'dragon',
      w.core.sceneFor('dragon', reply.id),
      { participation: 'listen', habit: note, narrative: note },
      { text: '' },
      () => w.brain.commit('dragon', reply, next)
    )
  }
  const direct = (id) =>
    w.observe('dm-' + id, {
      visibility: 'direct',
      observerIds: ['dragon'],
      spaceId: 'other-client/' + id,
      directPeerId: id,
      humanIds: [id],
      actorId: id,
      text: '你最近学到了什么？'
    })
  const exposed = (id) =>
    publicSelf(
      { companion: w.core, brain: w.brain },
      { id: 'dragon', name: '小龙娘' },
      w.core.sceneFor('dragon', direct(id).id)
    )
  const alice = exposed('human:alice')
  assert.equal(alice.learned.preferences[0].topic, visible)
  assert.equal(alice.learned.practicedSkills[0].skill, skill)
  assert.equal(alice.learned.practicedSkills[0].practice, 3)
  assert.equal(alice.learned.practicedSkills[0].examples[0].response.evidence.quote, '这个提纲能看懂。')
  assert.equal(alice.learned.habits[0].occurrences, 3)
  assert.equal(alice.learned.narrative[0].actorId, 'dragon')
  assert.ok(!JSON.stringify(alice).includes(privateReflection))
  const bob = exposed('human:bob')
  assert.deepEqual(bob.learned, { preferences: [], practicedSkills: [], habits: [], narrative: [] })
  assert.ok(bob.capabilities.some((cap) => cap.kind === 'speak' && cap.samples === 3))
  assert.ok([visible, skill, privateReflection].every((word) => !JSON.stringify(bob).includes(word)))
})

test('work receipt alone does not decide motive satisfaction and a silent task does not count as a speech act', (t) => {
  const w = world(t)
  const e = w.observe('authorized')
  const choice = w.choose('dragon', e, ownWork('绘图'), { allowedKinds: ['work'] })
  w.brain.commit('dragon', e, choice)
  const before = w.brain.context('dragon', e)
  assert.equal(before.predictions[0].workStartedAt, null)
  assert.equal(w.brain.recordWork('dragon', e.id), true)
  const after = w.brain.context('dragon', e)
  assert.equal(w.brain.recordWork('dragon', e.id), false)
  assert.equal(w.brain.recordWork('fish', e.id), false)
  assert.deepEqual(after.drives,before.drives)
  assert.equal(after.recentPublicActs, 0)
  assert.equal(after.predictions[0].publishedMessageId, null)
  assert.equal(after.predictions[0].workStartedAt, e.at)
})

test('two release checks cannot certify a migration or confer a preference for it', (t) => {
  const w = world(t),
    role = 'dragon',
    topic = '发布排期',
    skill = '核对日期',
    other = '数据库迁移'
  for (let n = 1; n <= 2; n++) {
    const e = w.observe('release' + n, { text: topic + '需要' + skill })
    const action = w.choose(role, e, proposal([candidate('work', { skill, topic }), candidate('listen')]), {
      allowedKinds: ['work']
    })
    w.brain.commit(role, e, action)
    w.brain.recordWork(role, e.id)
    const receipt = w.outcome('verified' + n, role, e.id, 'success')
    assert.equal(w.brain.learnOutcome(role, receipt), true)
    const spoken = w.observe('published' + n, {
      actorId: role,
      choiceEventId: e.id,
      text: topic + '：已' + skill + '。'
    })
    w.brain.recordPublication(role, e.id, { messageId: spoken.id, spaceId: spoken.spaceId, at: spoken.at })
  }
  function reflect(id, appraisal) {
    const e = w.observe(id)
    w.brain.commit(role, e, w.choose(role, e, quiet(appraisal)))
  }
  const bad = {
    key: other,
    preferredKind: 'speak',
    statement: '我已经学会数据库迁移',
    stance: 'support',
    sourceIds: ['verified1', 'verified2']
  }
  reflect('invented', { selfUpdate: { kind: 'selfBelief', ...bad }, preferenceEvidence: bad })
  const state = () => w.brain.context(role).development
  assert.deepEqual(
    state().capabilities.map((c) => [c.kind, c.skill, c.topic, c.samples]),
    [['work', skill, topic, 2]]
  )
  assert.deepEqual(state().preferences, [])
  assert.ok(!JSON.stringify(state()).includes(other))
  const next = w.observe('test-scope')
  function rating(kind, skill, topic) {
    const proposalForScope = proposal([candidate(kind, { skill, topic, confidence: 0.5 }), candidate('listen')])
    return w.choose(role, next, proposalForScope).alternatives.find((candidate) => candidate.kind === kind)
  }
  assert.ok(rating('work', skill, topic).predicted > 0.5)
  for (const options of [
    ['work', other, topic],
    ['work', skill, other],
    ['speak', skill, topic]
  ]) {
    const candidate = rating(...options)
    assert.equal(candidate.predicted, 0.5)
  }
  reflect('my-taste', {
    preferenceEvidence: { stance: 'support', sourceIds: ['message:verified1', 'published2', 'release2'] }
  })
  assert.deepEqual(
    state().preferences.map((p) => [p.kind, p.topic, p.samples, p.support]),
    [['work', topic, 2, 2]]
  )
  const projected = publicSelf(
    { companion: w.core, brain: w.brain },
    { id: role, name: '小龙娘' },
    w.core.sceneFor(role, next.id)
  )
  assert.ok(
    projected.learned.practicedSkills.some((c) => c.kind === 'work' && c.skill === skill && c.practice === 2)
  )
  assert.deepEqual(projected.learned.preferences,[])
  assert.ok(!JSON.stringify(projected).includes(other))
  reflect('changed-mind', { preferenceEvidence: { stance: 'challenge', sourceIds: ['verified1'] } })
  assert.equal(state().preferences[0].samples, 2)
  assert.equal(state().preferences[0].confidence, 0.5)
  assert.equal(state().capabilities[0].samples, 2)
})

test('private planning cannot decouple a conditional utterance from its own accepted work',t => {
  const w=world(t)
  const e=w.observe('pair')
  const task={kind:'work',optionId:'work-a',topic:'阅读',skill:'阅读说明',action:{kind:'update',taskId:'a',version:1}}
  const other={...task,optionId:'work-b',action:{kind:'update',taskId:'b',version:1}}
  const dependent={kind:'speak',optionId:'words',topic:'阅读',skill:'同步进度',text:'我已开始阅读说明。',audience:'fish',when:'work_accepted',workOptionId:task.optionId}
  const independent={...dependent,optionId:'observation',text:'小绿，你想看哪一节？',when:'independent',workOptionId:undefined}
  const publicOptions=[task,other,dependent,independent]
  const decision=(kind,args)=>w.brain.choose('dragon',e,proposal([candidate(kind,{
    utility:1,effort:0,identityFit:1,...args}),candidate('listen',{utility:0,identityFit:0})]),{publicOptions})
  assert.throws(()=>decision('speak',{optionId:'words'}),{status:422})
  assert.throws(()=>decision('work',{optionId:'work-b',speechOptionId:'words'}),{status:422})
  assert.throws(()=>decision('work',{optionId:'work-a',speechOptionId:'words',when:'independent'}),{status:422})
  assert.throws(()=>decision('work',{optionId:'work-a',speechOptionId:'words',speechWhen:'independent'}),{status:422})
  assert.equal(decision('work',{optionId:'work-a',speechOptionId:'words'}).selected.speech.when,'work_accepted')
  const choice=decision('work',{optionId:'work-b',speechOptionId:'observation'})
  w.brain.commit('dragon',e,choice)
  w.reopen()
  assert.deepEqual(JSON.parse(w.core.one('SELECT body FROM brain_choice WHERE event_id=?',e.id).body).selected.speech,
    JSON.parse(JSON.stringify(independent)))
})

test('the planner can keep asking or working at depth twenty without automatic penalties',t => {
  const w=world(t),role='dragon'
  const first=w.observe('first')
  const firstChoice=w.choose(role,first,proposal([candidate('speak',{utility:1}),candidate('listen',{utility:0})]))
  w.brain.commit(role,first,firstChoice)
  w.brain.recordPublication(role,first.id,{messageId:'initial',spaceId:first.spaceId,at:first.at})
  const e=w.observe('later',{actorId:'fish',replyToId:'initial',mentionIds:[role]})
  const personal = {consecutivePeerTurns:20,topicReplies:40,topicWork:8}
  const choose=(kind,socialPressure)=>w.choose(role,e,proposal([candidate(kind,{utility:1,identityFit:1,effort:0}),
    candidate('listen',{utility:0,identityFit:0})],{socialDemand:.7}),{socialPressure})
  const tired = choose('ask',personal).selected
  assert.equal(tired.kind,'ask')
  assert.deepEqual(tired,choose('ask',{}).selected)
  assert.equal(choose('work',personal).selected.kind,'work')
  w.advance(12*3600000)
  assert.equal(choose('ask',personal).selected.kind,'ask')
})

const feeling=(id,extra={})=>({
  impact:'threat',intensity:'medium',novelty:'high',needs:{duty:'increased'},support:[id],...extra
})
function experience(w,event,appraisal,role='dragon') {
  const choice=w.choose(role,event,proposal([candidate('listen')],appraisal))
  return w.core.applyDecision(role,w.core.sceneFor(role,event.id),{participation:'listen'},
    undefined,()=>w.brain.commit(role,event,choice))
}

test('one grounded appraisal per observer, one mood projection for all readers, and clock decay without inference',t=>{
  const w=world(t)
  const e=w.observe('release')
  for (const role of ['dragon','fish']) w.core.updateIdentity(role,{baselineValence:.2,baselineArousal:.3})
  const pressure=feeling(e.id)
  experience(w,e,pressure)
  assert.equal(experience(w,e,pressure).duplicate,true)
  experience(w,e,feeling(e.id,{impact:'benefit',needs:{curiosity:'satisfied'}}),'fish')
  const snapshot=w.brain.context('dragon')
  assert.deepEqual(snapshot.affect,{valence:.1,arousal:.375})
  assert.equal(snapshot.drives.duty,.195)
  assert.deepEqual(w.core.profile('dragon').affect,snapshot.affect)
  assert.deepEqual(w.core.context('dragon',w.core.sceneFor('dragon',e.id)).affect,snapshot.affect)
  assert.equal(w.brain.context('fish').affect.valence,.3)
  assert.equal(w.brain.context('fish').drives.curiosity,.525)
  assert.equal(w.core.one('SELECT COUNT(*) n FROM mind_impact').n,2)
  w.advance(3*3600000)
  w.reopen()
  assert.deepEqual(w.brain.context('dragon').affect,{valence:.15,arousal:.327})
  const wrong=w.observe('wrong')
  assert.throws(()=>experience(w,wrong,feeling('made-up')),{status:403})
  assert.throws(()=>experience(w,wrong,pressure),{status:422})
  assert.throws(()=>experience(w,wrong,feeling('wrong',{needs:{duty:.5}})),{status:422})
})

test('a repeated appraisal attenuates until a novel event resets that context',t=>{
  const w=world(t)
  for (const [id,novelty] of [['a','high'],['b','low'],['c','high']])
    experience(w,w.observe(id),feeling(id,{contextKey:'deadline',novelty}))
  const history=w.core.rows('SELECT snapshot FROM mind_impact ORDER BY seq').map(x=>JSON.parse(x.snapshot))
  assert.deepEqual(history.map(x=>x.repetitions),[0,1,0])
  assert.ok(history[1].before.valence-history[1].after.valence < .1)
  assert.equal(w.brain.context('dragon').affect.valence,-.271)
})

test('corrected receipt removes only its own emotional contribution and replays later experience once',t=>{
  const w=world(t), role='dragon', e=w.observe('work')
  w.brain.commit(role,e,w.choose(role,e,ownWork('release')))
  w.brain.recordWork(role,e.id)
  const first=w.outcome('tool',role,e.id,'success','tool')
  w.brain.learnOutcome(role,first)
  experience(w,w.observe('reflect'),feeling(first.id,{impact:'benefit'}))
  experience(w,w.observe('dup'),feeling(first.id,{impact:'benefit'}))
  assert.equal(w.core.profile(role).affect.valence,.1)
  w.advance(3600000)
  experience(w,w.observe('other'),feeling('other'))
  const final=w.outcome('final',role,e.id,'failure')
  w.brain.learnOutcome(role,final)
  assert.equal(w.core.profile(role).affect.valence,-.1)
  assert.equal(w.core.one('SELECT superseded_by FROM mind_impact WHERE source_id=?',first.id).superseded_by,'final')
  assert.throws(()=>experience(w,w.observe('stale'),feeling(first.id)),{status:422})
  experience(w,w.observe('current'),feeling(final.id))
  assert.equal(w.core.profile(role).affect.valence,-.2)
  assert.equal(w.brain.learnOutcome(role,final),false)
  w.reopen()
  assert.equal(w.core.profile(role).affect.valence,-.2)
})

test('preference growth needs three separate actions, two days and respects a seven-day change limit',t=>{
  const w=world(t)
  function learn(i) {
    const e=w.observe('act'+i)
    w.brain.commit('dragon',e,w.choose('dragon',e,ownWork('ink')))
    w.brain.recordWork('dragon',e.id)
    experience(w,w.observe('reflect'+i),{preferenceEvidence:{stance:'support',sourceIds:[e.id]}})
    return w.brain.context('dragon').development.preferences[0]
  }
  for (let i=0;i<3;i++) assert.equal(learn(i).confidence,.5)
  w.advance(86400000)
  assert.equal(learn(3).confidence,.55)
  assert.equal(learn(4).confidence,.55)
  w.advance(7*86400000)
  assert.equal(learn(5).confidence,.6)
})
