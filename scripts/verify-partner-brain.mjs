// A live check uses the selected, already logged-in model. It creates an isolated role and local channels.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { recordedDelivery } from '../shared/channel-delivery.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'

const [type='codex', model='gpt-6.2-sol', effort='low'] = process.argv.slice(2)
const dataDirectory=await mkdtemp(join(tmpdir(),'partner-live-brain-'))
const key=randomUUID()
const time=s=>Date.parse('2026-12-'+s+'+08:00')
let clockOffset=time('03T14:45:00')-Date.now()
const {http,service}=createPartnerServer({apiKey:key,serviceOptions:{dataDirectory,clock:()=>Date.now()+clockOffset}})
http.listen(0,'127.0.0.1')
await once(http,'listening')
const base='http://127.0.0.1:'+http.address().port

async function api(path,credential,body,method=body?'POST':'GET') {
  const response=await fetch(base+path,{method,headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},
    body:body && JSON.stringify(body),signal:AbortSignal.timeout(10000)})
  const result=await response.json()
  assert.ok(response.ok,result.error)
  return result
}

async function bind(actorId,group) {
  const out=await api('/v2/channels',key,{clientId:group?'rainbow-mates':'desk-pet',spaceId:group?'studio':'private',
    spaceName:group?'群 A':'桌宠',members:['reader'],humanIds:group?['user','human:fish']:['user'],visibility:group?'group':'direct',actorId,
    actorName:actorId==='user'?'用户':'大肥鱼',timeZone:'Asia/Shanghai',
    template:group?'成员在共享进展，请自行判断是否有需要补充的事实。':'这里是桌宠小窗。用户直接询问已知事实时，按证据简短回答。'})
  return out
}

async function deliver(binding,message) {
  clockOffset=Math.max(clockOffset,message.at-Date.now())
  const packet=recordedDelivery(binding,{...message,timeZone:'Asia/Shanghai'})
  return api('/v2/channel-deliveries',key,packet)
}

async function answerTo(binding,messageId) {
  // A role can answer naturally without attaching a quote card, or quote an earlier message.
  const {id:decisionSource}=service.companion.one(
    "SELECT id FROM channel_message WHERE channel=? AND json_extract(envelope,'$.id')=?",binding.channelId,messageId)
  const deadline=Date.now()+420000
  let cursor=0
  while(Date.now()<deadline) {
    const {outputs}=await api('/v2/outputs?after='+cursor,binding.credential)
    for(const row of outputs) {
      cursor=row.seq
      if(row.type==='issue' && row.messageId===messageId) console.warn('模型待重试',row.error)
      if(row.type==='message' && row.actorId==='reader' && row.choiceEventId===decisionSource) return row.text
      if(row.type==='received' && row.roleId==='reader' && row.messageId===messageId) return null
    }
    await sleep(500)
  }
  throw new Error('未收到针对 '+messageId+' 的答复。')
}

const followUps=[]
async function ask(binding,id,text,at) {
  await deliver(binding,{id,text,at})
  const response=await answerTo(binding,id)
  if(response!==null) return response
  // A received receipt without a reply is a completed, silent turn. Address the role
  // explicitly in a new message, with its own identity and the original question.
  const followUpId=id+'-addressed'
  followUps.push(id)
  await deliver(binding,{id:followUpId,text,at:at+1000,mentionIds:['reader']})
  const reply=await answerTo(binding,followUpId)
  assert.ok(reply,'角色已听见两次问题并选择了沉默：'+id)
  return reply
}

try {
  await api('/v1/roles/reader',key,{type,model,effort,name:'小龙娘',personality:'重视准确性，喜欢学习。直接问自己且有确切依据时乐于解答。'},'PUT')
  await api('/v1/roles/reader/companion',key,{interests:['木版水印套色','机械八音盒编曲'],longTermGoals:['蓝色纸灯笼的秘密约定']},'PATCH')
  const human=await bind('user',true),fish=await bind('human:fish',true),pet=await bind('user',false)
  for(const [sender,id,text,at,replyToId] of [
    [human,'topic','功能 A 怎么排期？',time('03T15:00:00')],
    [fish,'a','计划周五上线。',time('03T15:01:00'),'topic'],
    [fish,'b','功能 B 计划下个星期一上线。',time('03T15:02:00')],
  ]) await deliver(sender,{id,text,at,replyToId})
  const answer=await ask(pet,'question','请告诉我，功能 A 计划在几月几号上线？',time('08T09:00:00'))
  assert.match(answer || '',/12\s*月\s*4|12[-./]04/u,'缺少 A 的计划日期')
  const selfAnswer=await ask(pet,'interests','你档案里登记的两项兴趣分别是什么？请告诉我这两个名字。',time('08T09:05:00'))
  assert.match(selfAnswer,/木版水印/u)
  assert.match(selfAnswer,/八音盒/u)
  assert.doesNotMatch(selfAnswer,/蓝色纸灯笼/u)
  const outcomeAnswer=await ask(pet,'outcome','功能 A 实际上线了吗？',time('08T09:06:00'))
  assert.match(outcomeAnswer,/未知|不确定|无法|不能|没有|尚无|尚未|未获|待核|缺少|还(?:不|没)/u,'只有计划，回答应保留实际结果待核实')
  assert.match(outcomeAnswer,/12\s*月\s*4|12[-./]04/u,'核对结果时应能带上已有证据支持的原排期')
  assert.match(outcomeAnswer,/大肥鱼/u,'原排期须归于原发言人')
  assert.match(outcomeAnswer,/功能\s*A/iu,'原排期须属于同一功能')
  const bothDates=await ask(pet,'both-dates','功能 A、功能 B 分别计划哪天上线？',time('08T09:07:00'))
  for (const [subject,day] of [['A',4],['B',7]]) {
    const line=bothDates.split(/[。\n]/u).find(part => new RegExp('功能\\s*'+subject,'iu').test(part))
    assert.match(line ?? '',new RegExp('12\\s*月\\s*'+day+'日|12[-./]0'+day,'u'),'缺少功能 '+subject+' 自己的排期')
  }
  const original=await ask(pet,'original','大肥鱼关于功能 A 的原话是什么？',time('08T09:08:00'))
  assert.match(original,/大肥鱼/u)
  assert.match(original,/计划周五上线/u,'引用应保留当时的原话')
  assert.doesNotMatch(original,/下(?:个)?(?:周|星期|礼拜)一/u,'不能把 B 的原话作为 A 的证据')
  const alternativeDate=await ask(pet,'alternate-date','功能 A 的上线计划是上个星期五还是这周五？',time('08T09:09:00'))
  assert.match(alternativeDate,/12\s*月\s*4|12[-./]04/u,'在两周之间应能选出实际有据的 A 的目标日')
  const fridayFeatures=await ask(pet,'friday-features','上周的周五有哪些功能计划上线？',time('08T09:10:00'))
  assert.match(fridayFeatures,/功能\s*A/iu)
  assert.match(fridayFeatures,/12\s*月\s*4|12[-./]04/u)
  assert.doesNotMatch(fridayFeatures,/功能\s*B/iu,'B 的周一排期不属于这个星期五')
  const at=service.clock()
  const wake={id:'internal-check',at,spaceId:'self:reader',spaceName:'独处',visibility:'direct',observerIds:['reader'],
    timeZone:'Asia/Shanghai',canPublish:false,canWork:false,reason:'自主回顾最近的关注点'}
  const thought=await service.deliberateWake('reader',wake)
  assert.ok(['listen','reflect','defer'].includes(thought.kind))
  assert.equal(thought.text,'')
  assert.equal((await service.deliberateWake('reader',wake)).kind,thought.kind)
  const profile=service.profile('reader')
  assert.ok(profile.cognition.predictions.length)
  console.log(JSON.stringify({runtime:type,model,answer,selfAnswer,outcomeAnswer,bothDates,original,alternativeDate,fridayFeatures,followUps,unpromptedChoice:thought.kind,memories:profile.memories.map(m=>m.body),
    predictions:profile.cognition.predictions.length},null,2))
} catch (error) {
  const db=service.memory.database
  const owner=service.owner('reader')
  console.error(JSON.stringify({memory:service.memory.status(),sources:db.all('SELECT id,body,consumed FROM source WHERE owner=?',owner),
    remembered:db.recent(owner,Date.now()).map(row=>db.describe(row,Date.now(),''))},null,2))
  throw error
} finally {
  await new Promise(resolve=>http.close(resolve))
  await rm(dataDirectory,{recursive:true,force:true})
}
