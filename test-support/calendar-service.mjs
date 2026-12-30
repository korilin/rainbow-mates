import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { drafting, planning, modelPlan, optionsReply } from './brain-model.mjs'

export function op(root,object,quote,index,timeText,action='上线') {
  const slot=(slot,value)=>({slot,value,source:root.id,quote:value,derivation:'direct'})
  return {op:'add',reason:'上线日程',targets:[],root:root.id,eventIndex:index,eventQuote:quote,sources:[root.id],
    kind:'plan',factKey:'上线'+object,subject:'团队',scope:'',cardinality:'multiple',body:quote,aliases:[],importance:9,complexity:1,
    slots:[slot('object',object),slot('action',action)],times:timeText ? [{role:'target_time',text:timeText,quote:timeText,
      source:root.id,derivation:'direct',direction:'future'}] : []}
}

export async function calendarService(t,initialAt,extract,options={}) {
  const directory=options.directory ?? await mkdtemp(join(tmpdir(),'calendar-phrases-'))
  const key='calendar-test',reads=new Map()
  let now=initialAt
  async function run({prompt,memoryUrl}) {
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [root]=JSON.parse(prompt.split('\n').find(s=>s.startsWith('本条经历：')).slice('本条经历：'.length))
      const operations=extract(root)
      return {text:JSON.stringify({operations})}
    }
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const ask=event.text?.endsWith('？')
    if (planning(prompt)) return modelPlan(prompt,ask?'speak':'listen')
    if (!ask) return optionsReply([])
    const rows=[]
    let after
    do {
      const rpc=await (await fetch(memoryUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query:event.text,after}}
      })})).json()
      assert.ok(!rpc.result.isError)
      const page=JSON.parse(rpc.result.content[0].text)
      rows.push(...page.memories)
      after=page.nextCursor
    } while (after)
    reads.set(event.text,rows)
    return optionsReply([{kind:'speak',factId:'answer'}])
  }
  const {http,service}=createPartnerServer({apiKey:key,serviceOptions:{inferenceLimits:{day:2000,month:4000,role:1000,wake:100,background:500,event:100,promptBytes:2000000},clock:()=>now,dataDirectory:directory,modelDirectory:join(directory,'offline'),
    locate:()=>'/fixture/runtime',readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run}})
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  t.after(async()=>{await new Promise(r=>http.close(r));await rm(directory,{recursive:true,force:true})})
  const api=async(path,credential,body)=>{
    const response=await fetch('http://127.0.0.1:'+http.address().port+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},body:body && JSON.stringify(body)})
    const data=await response.json()
    assert.ok(response.ok,JSON.stringify(data))
    return data
  }
  service.saveRole('fish',{name:'大鱼',type:'codex',model:'fixture'})
  const bind=async(visibility)=>(await api('/v2/channels',key,{visibility,clientId:visibility+(options.suffix ?? ''),spaceId:visibility+(options.suffix ?? ''),members:['fish'],
    actorId:'user',disclosure:'participants',timeZone:options.timeZone ?? 'Asia/Shanghai',template:'自行决定是否发言。'})).credential
  const meeting=await bind('group'),pet=await bind('direct')
  const send=async(key,id,text)=>{
    now++
    await api('/v2/messages',key,{id,text})
    for(let i=0;i<300;i++){
      const {outputs}=await api('/v2/outputs',key)
      const issue=outputs.find(o=>o.type==='issue' && o.messageId===id)
      assert.ok(!issue,issue?.error)
      if (outputs.some(o=>o.type==='received' && o.roleId==='fish' && o.messageId===id))
        return outputs.find(o=>o.type==='message' && o.actorId==='fish' && o.replyToId===id)?.text
      await delay(12)
    }
    assert.fail(JSON.stringify(service.memory.status()))
  }
  return {send,meeting,pet,service,reads,directory,get now(){return now}}
}
