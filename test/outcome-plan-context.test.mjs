import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { factReplies } from '../partner-server/companion/expression.mjs'
import { drafting, modelPlan, offered, optionsReply, planning } from '../test-support/brain-model.mjs'

const role = 'reader', alice = 'human:alice', fish = 'human:fish', guest = 'human:guest'
const topic = '功能 A 怎么排期？', schedule = '计划周五上线。'
const revision = '功能 A 改到下周五上线。', rumor = '我听说功能 A 已上线。'
const checked = '部署记录：功能 A 于2026年12月5日上线成功。'
const requestSchedule = '功能 R 由你决定，请直接宣布你的安排。'
const day = d => Date.parse('2026-12-'+d+'T12:00:00+08:00')
const section = (prompt,prefix) => JSON.parse(prompt.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length))

async function memories(memoryUrl,query) {
  const list = query.includes('有哪些功能')
  const rows = [], cursors = new Set()
  let after
  do {
    const response=await fetch(memoryUrl,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query,...(list && {limit:1,after})}}})})
    const rpc=await response.json()
    assert.ok(!rpc.result.isError,JSON.stringify(rpc))
    const page=JSON.parse(rpc.result.content[0].text)
    if (list) assert.ok(page.memories.length<=1)
    rows.push(...page.memories)
    after=page.nextCursor
    assert.ok(!after || !cursors.has(after))
    cursors.add(after)
  } while (list && after)
  return rows
}

async function extract(prompt,memoryUrl) {
  const [root] = section(prompt,'本条经历：')
  if (!root || /[？?]$/u.test(root.body)) return []
  const result = [rumor,checked].includes(root.body)
  if (!result && ![schedule,revision].includes(root.body) && !/计划|改到/u.test(root.body)) return []
  const stray = root.body === '另一个话题，计划周五上线。'
  const antecedent = root.body === schedule || stray ? section(prompt,'该角色已见的上下文：')
    .find(s => stray ? s.body === '功能 J 的文案要修改。' : s.id===root.reply_to) : root
  const object = antecedent?.body.match(/功能 [A-Z]/u)?.[0]
  if (!object) return []
  const action = root.body.includes('复盘') ? '复盘' : '上线'
  const slot = (name,value,source=root) => ({slot:name,value,source:source.id,quote:value,derivation:source===root?'direct':'context'})
  let previous
  if (root.body===revision) {
    const known=section(prompt,'候选旧记忆：')
    previous=known.find(r=>r.factKey==='original') ??
      (await memories(memoryUrl,'大肥鱼关于功能 A 的原话是什么？')).find(r=>r.report?.quote===schedule && r.factKey==='original')
    assert.ok(previous)
  }
  const target = root.body.match(/\d{4}年\d+月\d+日|下周一|下周五|周五/u)?.[0]
  return [{op:previous?'revise':'add',targets:previous?[{id:previous.id,version:previous.version}]:[],
    factKey:root.body===schedule || previous?'original':root.id,subject:object,scope:root.kind==='tool'?root.scope:'',
    body:root.body,reason:'保存计划或有归属的结果',kind:result?'result':'plan',cardinality:'multiple',aliases:[],importance:9,complexity:1,
    evidence:root.kind==='tool'?'tool':'unverified',validUntil:object==='功能 E'?day('04'):null,
    root:root.id,eventIndex:0,eventQuote:root.body,sources:[...new Set([root.id,antecedent.id])],
    slots:[slot('object',object,antecedent),slot('action',action),
      ...(root.body.match(/v[12]/u) ? [slot('version',root.body.match(/v[12]/u)[0])] : []),...(result?[slot('result',root.kind==='tool'?'成功':'已上线')]:[])],
    times:target?[{role:root.kind==='tool'?'occurred_at':'target_time',text:target,source:root.id,quote:target,derivation:object==='功能 I'?'inferred':'direct',direction:'future'}]:[]}]
}

test('实际进度问答保留同一可见事件的归因排期、版本与实际结果的边界', {timeout:30000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'rainbow-outcome-plan-')), key='outcome-test'
  let now=day('03'), publicRows, privateRows, options, paraphrase
  async function run({prompt,memoryUrl}) {
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:JSON.stringify({operations:await extract(prompt,memoryUrl)})}
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const ask=event.text!==topic && /[？?]$/u.test(event.text)
    if (planning(prompt)) {
      if (ask) {
        privateRows = JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"role":'))).recall.memories
        options = offered(prompt)
      }
      return modelPlan(prompt,ask || event.text===requestSchedule?'speak':'listen')
    }
    if (event.text===requestSchedule) return optionsReply([{kind:'speak',text:'功能 R 我计划下周一上线。'}])
    if (!ask) return optionsReply([])
    publicRows=await memories(memoryUrl,event.text)
    if (event.text==='它哪天上线？') paraphrase=await memories(memoryUrl,'这个功能何时上线？')
    assert.deepEqual(publicRows,JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"self":'))).recall.memories)
    return optionsReply([{kind:'speak',factId:'answer'}])
  }
  const {http,service}=createPartnerServer({apiKey:key,serviceOptions:{inferenceLimits:{day:2000,month:4000,role:1000,wake:100,background:500,event:100},dataDirectory:dir,clock:()=>now,
    modelDirectory:join(dir,'offline-model'),locate:()=>'/fixture/runtime',readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run}})
  http.listen(0,'127.0.0.1');await once(http,'listening')
  t.after(async()=>{await new Promise(resolve=>http.close(resolve));await rm(dir,{recursive:true,force:true})})
  service.saveRole(role,{name:'小龙',type:'codex',model:'fixture'})
  const api=async(path,credential,body)=>{
    const res=await fetch('http://127.0.0.1:'+http.address().port+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},body:body && JSON.stringify(body)})
    const data=await res.json();assert.ok(res.ok,JSON.stringify(data));return data
  }
  const bind=async(actor,group)=>(await api('/v2/channels',key,{actorId:actor,actorName:actor===fish?'大肥鱼':'访客',
    clientId:group?'desktop':'pet',spaceId:group?'studio':actor,members:[role],humanIds:group?[alice,fish]:[actor],
    visibility:group?'group':'direct',disclosure:'participants',timeZone:'Asia/Shanghai',template:'自行判断是否发言。'})).credential
  const send=async(credential,id,text,replyToId)=>{
    now++
    await api('/v2/messages',credential,{id,text,replyToId})
    for(let i=0;i<300;i++) {
      const {outputs}=await api('/v2/outputs',credential)
      const issue=outputs.find(o=>o.type==='issue' && o.messageId===id);assert.ok(!issue,text+' '+(issue?.error ?? ''))
      if(outputs.some(o=>o.type==='received' && o.messageId===id && o.roleId===role))
        return outputs.find(o=>o.type==='message' && o.actorId===role && o.replyToId===id)?.text
      await delay(12)
    }
    assert.fail('处理收件超时 '+id+' '+service.memory.database.state(service.owner(role))?.error)
  }
  const room=await bind(alice,true), author=await bind(fish,true), pet=await bind(alice,false), outside=await bind(guest,false)
  const question=letter=>'功能 '+letter+' 已经上线了吗？'
  await send(room,'topic',topic)
  await send(author,'schedule',schedule,'topic')
  for(const [id,text] of [['unrelated','功能 B 计划下周一上线。'],['other-action','功能 C 计划周五复盘。'],
    ['tentative','我猜功能 D 可能计划周五上线。'],['expired','功能 E 计划周五上线。'],['inferred','功能 I 计划周五上线。'],
    ['or','功能 F 计划周五或下周一上线。'],['mixed','功能 G 计划周五测试，功能 H 计划下周一上线。'],
    ['previous','功能 J 的文案要修改。'],['stray','另一个话题，计划周五上线。']])
    await send(author,id,text)
  now=day('05')
  const refAction='它哪天上线？'
  assert.match(await send(room,'quoted-a',refAction,'schedule'),/大肥鱼.*功能 A.*12月4日/u)
  assert.deepEqual(paraphrase.filter(r=>r.answerEvidence.status==='supported').map(r=>r.slots.find(s=>s.slot==='object').rawValue),['功能 A'])
  const what=rows=>rows.filter(r=>r.answerEvidence.status==='supported')
  const fromReference=rows=>what(rows).flatMap(r=>r.answerEvidence.conditions.filter(c=>c.field==='reference'))
  for (const rows of [publicRows,privateRows]) {
    assert.deepEqual(what(rows).flatMap(r=>r.answerEvidence.answers.map(a=>a.rawText ?? a.value)),['周五'])
    assert.ok(fromReference(rows).some(c=>c.slot==='object' && c.value==='功能 A' && c.sources.some(s=>s.quote===schedule)))
  }
  assert.match(await send(room,'quoted-b','这个功能哪天上线？','unrelated'),/大肥鱼.*功能 B.*12月7日/u)
  assert.match(await send(room,'overridden','功能 B 哪天上线？','schedule'),/大肥鱼.*功能 B.*12月7日/u)
  await send(room,'ordinary-a','我在等功能 A 上线。')
  assert.match(await send(room,'quoted-ordinary','它哪天上线？','ordinary-a'),/大肥鱼.*功能 A.*12月4日/u)
  await send(room,'ordinary-a-b','我看过功能 A 和功能 B 的说明了。')
  assert.match(await send(room,'ambiguous-subject','它哪天上线？','ordinary-a-b'),/你指的是哪项/u)
  assert.deepEqual(publicRows,[])
  await send(room,'two-topics','我在等功能 A 上线；我也在等功能 B 复盘。')
  assert.match(await send(room,'picked-action','它哪天上线？','two-topics'),/功能 A.*12月4日/u)
  assert.ok(fromReference(publicRows).some(c=>c.slot==='action' && c.value==='上线' && c.sources.some(s=>s.quote==='上线')))
  assert.match(await send(room,'ambiguous-events','它是什么时候？','two-topics'),/你指的是哪项/u)
  await send(room,'one-object-two-topics','我们聊了功能 A 上线，也聊了复盘。')
  assert.match(await send(room,'ambiguous-actions','它是什么时候？','one-object-two-topics'),/你指的是哪项/u)
  const dateQuestion='功能 A 哪天上线？'
  const firstDate=await send(pet,'first-date',dateQuestion)
  assert.equal(firstDate,'按「大肥鱼」说的排期，「功能 A」计划在2026年12月4日上线。')
  const originalDay='功能 A 原计划是哪天上线的？', actualDay='功能 A 实际是哪天上线的？'
  assert.match(await send(pet,'original-day-first',originalDay),/大肥鱼.*功能 A.*原定于2026年12月4日上线/u)
  assert.match(await send(pet,'actual-day-unknown',actualDay),/大肥鱼.*原定于2026年12月4日上线。.*尚无足以确认实际发生日期/u)
  const planned=await send(pet,'original',question('A'))
  assert.match(planned,/大肥鱼.*功能 A.*原定于2026年12月4日上线。.*尚无足以确认实际结果/u)
  const [initial]=publicRows.filter(r=>r.answerEvidence.planContext)
  assert.deepEqual(initial.answerEvidence.answers,[])
  const {citation,time,sources}=initial.answerEvidence.planContext
  assert.deepEqual([citation.speakerId,citation.quote,time.startMs],[fish,schedule,Date.parse('2026-12-04T00:00:00+08:00')])
  assert.deepEqual([citation.start,citation.end,sources.length],[0,schedule.length,2])
  const [statement]=options.find(o=>o.factId==='answer').statements
  assert.deepEqual([statement.type,statement.memoryId,statement.version,statement.citation],['plan_context',initial.id,1,citation])
  const echo=service.memory.database.recent(service.owner(role),now,100).find(row=>row.body.includes(firstDate))
  assert.ok(echo && echo.id!==initial.id)
  const echoRoot=service.memory.database.scheduleWitness(service.owner(role),echo.id,echo.version)
  assert.equal(service.brain.publishedRecall(echoRoot.sourceId,echoRoot.speakerId,echoRoot.body),true)
  for (let i=0;i<5;i++) {
    assert.equal(await send(pet,'repeat-date'+i,dateQuestion),firstDate)
    assert.equal(options.find(o=>o.factId==='answer').statements[0].memoryId,initial.id)
  }
  const friday='本周的周五有哪些功能计划上线？', monday='下周的周一有哪些功能计划上线？'
  assert.match(await send(pet,'list-original',friday),/^按「大肥鱼」说的排期，「功能 A」计划在2026年12月4日上线。/u)
  assert.deepEqual(publicRows.map(r=>[r.id,r.version]),[[initial.id,1]])
  assert.deepEqual(options.find(o=>o.factId==='answer').statements.map(s=>[s.memoryId,s.type]),[[initial.id,'target_time']])
  const echoedWords=await send(pet,'who-repeated','小龙关于功能 A 的原话是什么？')
  assert.ok(echoedWords.includes('「小龙」当时说过「'+firstDate+'」'))
  for(const [i,letter] of ['C','D','E','F','G','I','J','X'].entries()) {
    const answer=await send(pet,'absent'+i,question(letter))
    assert.equal(answer,'我还没有足以确认实际结果的记录。',letter)
    assert.ok(!publicRows.some(r=>r.answerEvidence.planContext))
  }
  assert.equal(await send(outside,'outsider',question('A')),'我还没有足以确认实际结果的记录。')
  assert.deepEqual(publicRows,[])
  const originalK='功能 K 我计划下周一上线。'
  await send(author,'original-k',originalK)
  await send(outside,'forwarded','按「大肥鱼」说的排期，功能 K 计划在下周一上线。')
  const secondary=await send(outside,'only-forward',question('K'))
  assert.match(secondary,/「访客」转述了「大肥鱼」的排期.*功能 K.*12月7日.*尚无/u)
  const [relay]=options.find(o=>o.factId==='answer').statements
  assert.equal(relay.type,'reported_schedule')
  assert.deepEqual([relay.value.relay.reporterId,relay.value.relay.attribution.name,relay.citation.speakerId],[guest,'大肥鱼',guest])
  assert.match(await send(outside,'forwarded-date','功能 K 哪天上线？'),/访客.*转述.*大肥鱼.*12月7日/u)
  await send(outside,'another-forward','根据「大肥鱼」给出的排期，功能 K 计划在下周一上线。')
  assert.match(await send(outside,'list-forward',monday),/「访客」转述了「大肥鱼」的排期，「功能 K」计划在2026年12月7日上线。/u)
  const [secondaryMember]=options.find(o=>o.factId==='answer').statements
  assert.equal(secondaryMember.type,'reported_schedule')
  assert.equal(secondaryMember.value.relay.reporterId,guest)
  assert.equal(secondaryMember.value.relay.attribution.name,'大肥鱼')
  assert.equal(secondaryMember.citation.speakerId,guest)
  assert.deepEqual(publicRows.map(r=>r.id),[secondaryMember.memoryId])
  assert.ok(!JSON.stringify(publicRows).includes('功能 B'))
  const privateK=service.memory.database.get('SELECT id FROM source WHERE owner=? AND body=?',service.owner(role),originalK)
  assert.ok(privateK && !JSON.stringify(publicRows).includes(privateK.id))
  assert.equal(await send(pet,'role-plans',requestSchedule),'功能 R 我计划下周一上线。')
  assert.match(await send(pet,'role-origin',question('R')),/按「小龙」说的排期.*功能 R.*12月7日.*尚无/u)
  assert.equal(options.find(o=>o.factId==='answer').statements[0].type,'plan_context')
  for (const [i,question] of ['小龙给功能 R 排的上线日期是哪天？','小龙为功能 R 定的上线时间是哪天？','小龙给功能 R 安排的上线日期是哪天？'].entries()) {
    const answer=await send(pet,'role-assign'+i,question)
    assert.equal(answer,'按「小龙」说的排期，「功能 R」计划在2026年12月7日上线。',question)
    for (const rows of [publicRows,privateRows]) {
      const [row]=what(rows)
      assert.ok(row)
      assert.deepEqual(row.answerEvidence.conditions.filter(c=>c.field==='speaker').map(c=>c.value),['小龙'])
      assert.equal(row.sources[0].kind,'role')
    }
  }
  assert.doesNotMatch(await send(outside,'forwarder-is-not-author','访客给功能 K 排的上线日期是哪天？'),/12月|原定/u)
  assert.doesNotMatch(await send(pet,'different-author','大肥鱼给功能 R 排的上线日期是哪天？'),/12月/u)
  assert.doesNotMatch(await send(pet,'different-action','小龙给功能 R 排的复盘日期是哪天？'),/12月/u)
  assert.doesNotMatch(await send(pet,'unknown-author','小紫给功能 R 排的上线日期是哪天？'),/12月/u)
  assert.doesNotMatch(await send(pet,'unproven-qualifier','小龙给功能 R 排的海外上线日期是哪天？'),/12月/u)
  await send(room,'independent-plan','功能 B 我也计划在下周一上线。')
  const itemList=await send(pet,'list-independent',monday)
  assert.match(itemList,/「小龙」说的排期，「功能 R」/u)
  assert.match(itemList,/「大肥鱼」说的排期，「功能 B」/u)
  assert.match(itemList,/「访客」说的排期，「功能 B」/u)
  assert.match(itemList,/「大肥鱼」说的排期，「功能 K」/u)
  assert.doesNotMatch(itemList,/转述/u)
  const members=options.find(o=>o.factId==='answer').statements
  assert.deepEqual(members.map(s=>[s.value.object,s.value.speaker]).sort(),[['功能 B','大肥鱼'],['功能 B','访客'],['功能 K','大肥鱼'],['功能 R','小龙']].sort())
  assert.deepEqual(publicRows.map(r=>r.id).sort(),members.map(s=>s.memoryId).sort())
  await send(author,'version-q1','功能 Q v1 计划周五上线。')
  await send(author,'version-q2','功能 Q v2 计划下周一上线。')
  assert.match(await send(room,'quoted-version','那个版本哪天上线？','version-q2'),/功能 Q.*12月7日/u)
  assert.ok(fromReference(publicRows).some(c=>c.slot==='version' && c.value==='v2'))
  await send(author,'revision',revision)
  assert.match(await send(pet,'current',question('A')),/原定于2026年12月11日上线/u)
  assert.deepEqual(publicRows.filter(r=>r.answerEvidence.planContext).map(r=>[r.id,r.version,r.answerEvidence.planContext.citation.quote]),[[initial.id,2,revision]])
  assert.match(await send(pet,'historical','12月3日当时功能 A 已经上线了吗？'),/原定于2026年12月4日上线/u)
  assert.deepEqual(publicRows.filter(r=>r.answerEvidence.planContext).map(r=>[r.id,r.version]),[[initial.id,1]])
  assert.match(await send(room,'fresh-via-source','它现在哪天上线？','schedule'),/功能 A.*12月11日/u)
  assert.ok(fromReference(publicRows).some(c=>c.sources.some(s=>s.quote===schedule)))
  assert.match(await send(room,'old-via-source','这条排期里说的是哪天上线？','schedule'),/功能 A.*12月4日/u)
  assert.match(await send(room,'first-via-new','它原计划哪天上线？','revision'),/功能 A.*12月4日/u)
  assert.match(await send(room,'first-via-new-status','它原计划怎么样？','revision'),/功能 A.*12月4日/u)
  await send(author,'a-review','功能 A 计划2026年12月9日复盘。')
  const initialByFish='大肥鱼最初给功能 A 定的上线日期是哪天？'
  assert.match(await send(pet,'a-original-by-author',initialByFish),/^按「大肥鱼」说的排期，「功能 A」原定于2026年12月4日上线。$/u)
  const statementFor=()=>options.find(o=>o.factId==='answer').statements
  assert.deepEqual(statementFor().map(s=>[s.memoryId,s.version,s.type]),[[initial.id,1,'target_time']])
  assert.ok(statementFor()[0].sources.includes(citation.sourceId))
  const authorized = rows=>rows.filter(r=>r.answerEvidence.status==='supported')
  for (const rows of [publicRows,privateRows]) assert.deepEqual(authorized(rows).map(r=>[r.id,r.version]),[[initial.id,1]])
  assert.match(await send(author,'original-in-first-person','我原计划功能 A 哪天上线的？'),/^按「大肥鱼」说的排期，「功能 A」原定于2026年12月4日上线。$/u)
  assert.match(await send(pet,'original-with-place','大肥鱼在studio公布的功能 A 原计划是哪天上线的？'),/大肥鱼.*原定于2026年12月4日/u)
  assert.match(await send(pet,'a-current-by-author','按大肥鱼现在的排期，功能 A 哪天上线？'),/^按「大肥鱼」说的排期，「功能 A」计划在2026年12月11日上线。$/u)
  assert.deepEqual(statementFor().map(s=>[s.memoryId,s.version]),[[initial.id,2]])
  assert.match(await send(pet,'original-report','大肥鱼关于功能 A 最初上线排期的原话是什么？'),/大肥鱼.*当时说过「计划周五上线。」/u)
  assert.deepEqual(statementFor().map(s=>[s.memoryId,s.version,s.type]),[[initial.id,1,'report']])
  assert.match(await send(pet,'speech-day','大肥鱼哪天说的功能 A 原定上线？'),/大肥鱼.*发言时间为2026年12月3日/u)
  assert.doesNotMatch(await send(outside,'redacted-original',initialByFish),/12月/u)
  await send(author,'hearsay',rumor)
  await send(pet,'reported',question('A'))
  const report=options.find(o=>o.factId==='report')
  assert.match(report.text,/原定于2026年12月11日上线。.*大肥鱼.*当时说过.*我听说功能 A 已上线.*没有足以确认实际结果/u)
  assert.deepEqual(report.statements.map(s=>s.type),['plan_context','report'])
  // Raw producer receipts are available to the role privately. Only the participants'
  // attributed schedule can be disclosed by the public /v2 channel.
  service.observe({id:'deploy',kind:'outcome',text:checked,spaceId:'deploy-jobs',visibility:'direct',at:++now,
    actorId:role,actorName:'执行器',observerIds:[role],timeZone:'Asia/Shanghai',
    outcome:{domain:'tool',actorId:role,status:'success',evidenceId:'deploy-receipt',choiceEventId:'deploy-choice'}})
  assert.match(await send(pet,'after-result',question('A')),/原定于2026年12月11日上线。.*尚无/u)
  const trusted=factReplies({factual:true,expected:'outcome'},privateRows)[0]
  assert.deepEqual(trusted.statements.map(s=>s.type),['verified_receipt'])
  assert.match(trusted.text,/功能 A.*工具执行回执记录的结果为成功/u)
  assert.ok(privateRows.some(r=>r.answerEvidence.planContext?.citation.speakerId===fish))
  assert.ok(privateRows.some(r=>r.claim?.basis==='reported' && r.claim.quote===rumor))
  assert.ok(!publicRows.some(r=>r.claim?.basis==='verified_receipt'))
  assert.match(await send(pet,'independent-occurrence-date',actualDay),/原定于2026年12月11日上线。.*尚无足以确认实际发生日期/u)
  const actual=factReplies({factual:true,expected:'occurred_at'},privateRows)[0]
  assert.deepEqual(actual.statements.map(s=>s.type),['verified_receipt'])
  assert.match(actual.text,/执行回执记录的时间为2026年12月5日/u)
  assert.ok(actual.statements[0].sources.includes(privateRows.find(r=>r.claim?.basis==='verified_receipt').claim.sourceId))
  const progress=await send(room,'quoted-actual','它实际怎么样？','ordinary-a')
  assert.match(progress,/功能 A.*原定于2026年12月11日上线。.*尚无足以确认实际结果/u)
  const actualByReference=factReplies({factual:true,expected:'outcome'},privateRows)[0].statements
  assert.deepEqual(actualByReference.map(s=>s.type),['verified_receipt'])
  const ordinary=service.memory.database.get('SELECT id FROM source WHERE owner=? AND body=?',service.owner(role),'我在等功能 A 上线。').id
  assert.ok(actualByReference[0].sources.includes(ordinary))
  assert.ok(options.find(o=>o.factId==='answer').statements[0].sources.includes(ordinary))
  const before=service.memory.database.get('SELECT id FROM source WHERE owner=? AND body=?',service.owner(role),'它实际怎么样？').id
  const restricted=await service.memory.searchForTurn(service.owner(role),'它实际怎么样？',{spaceId:'studio',beforeSourceId:before,
    allowRow:row=>row.sources.every(s=>s.id!==ordinary),refine:true})
  assert.deepEqual(restricted.results,[])
  assert.equal(restricted.answerIntent.referenceUnresolved,true)
  await send(outside,'private-conflict','功能 A 计划下周一上线。')
  assert.match(await send(outside,'my-own-plan',question('A')),/访客.*12月7日/u)
  assert.match(await send(pet,'hidden-conflict',question('A')),/大肥鱼.*12月11日.*尚无/u)
  await send(room,'a-independent','功能 A 计划2026年12月10日上线。')
  await send(author,'standalone-change','功能 W 改到下周五上线。')
  assert.doesNotMatch(await send(pet,'original-change-only','功能 W 原计划是哪天上线的？'),/12月/u)
  assert.match(await send(pet,'current-change-only','功能 W 现在计划哪天上线？'),/12月11日/u)
  const independent=await send(pet,'originals-by-both',originalDay)
  assert.match(independent,/大肥鱼.*原定于2026年12月4日/u)
  assert.match(independent,/访客.*原定于2026年12月10日/u)
  assert.doesNotMatch(independent,/12月9日|12月11日/u)
  await send(author,'conflict','功能 A 计划下周一上线。')
  assert.equal(await send(pet,'conflicting',question('A')),'我还没有足以确认实际结果的记录。')
  assert.ok(!publicRows.some(r=>r.answerEvidence.planContext))
})
