import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { createPartnerServer } from '../partner-server/server.mjs'
import { workerCatalog } from '../partner-server/runtime/worker.mjs'
import { MemoryMcp } from '../partner-server/memory/mcp.mjs'
import { connect } from '../device-agent/agent.mjs'
import { Journal } from '../device-agent/journal.mjs'

// Both CLI fixtures speak their normal wire protocols and invoke a real
// per-job MCP endpoint. Neither has a model or provider credentials.
const fixture = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
const emit = value => console.log(JSON.stringify(value))
async function query(url) {
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:2,jsonrpc:'2.0',method:'tools/call',params:{name:'memory_search',arguments:{query:'hello'}}})})
  const rpc=await r.json()
  return JSON.parse(rpc.result.content[0].text).answer
}
if (process.argv.includes('--dump-config')) {
  console.log('- id: agent-default-model\\n  provider: test')
} else if (process.argv.includes('--patch')) {
  const patches=JSON.parse(readFileSync(process.argv[process.argv.indexOf('--patch')+1]))
  const entry=patches.flatMap(p=>p.insert||[]).find(p=>p.id==='rainbow-memory')
  const answer=await query(entry.config.url)
  emit({type:'final',text:answer,sessionId:'mock-native',reason:{kind:'completed'}})
} else {
  const threadId = 'mock-native'
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method}=JSON.parse(line)
    if (id == null) continue
    const reply = result => emit({id,result})
    if (method==='model/list') reply({data:[{id:'example'}]})
    else if (method==='session/new') reply({configOptions:[{category:'model',options:[{name:'Example',value:'["test","example"]'}]}]})
    else if (method==='thread/start') reply({thread:{id:threadId}})
    else if (method==='turn/start') {
      reply({turn:{id:'turn'}})
      const url=JSON.parse(process.argv.find(arg=>arg.startsWith('mcp_servers.rainbow_memory.url=')).split('=')[1])
      const text=await query(url)
      emit({method:'item/completed',params:{threadId,turnId:'turn',item:{type:'agentMessage',id:'1',text}}})
      emit({method:'turn/completed',params:{threadId,turn:{id:'turn',status:'completed'}}})
    } else reply({})
  }
}
`

test('Codex and DSH process adapters traverse an enrolled worker socket and MCP callback without a live provider', {
  skip: process.platform === 'win32', timeout: 20000,
}, async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(),'rainbow-worker-flow-'))
  const {http,fleet,service} = createPartnerServer({apiKey:'test-key',cloud:true,serviceOptions:{dataDirectory,createMemory:null}})
  const journal = new Journal(':memory:')
  const ctl = new AbortController()
  const mcp = new MemoryMcp()
  let connected
  try {
    http.listen(0,'127.0.0.1')
    await once(http,'listening')
    const base='http://127.0.0.1:'+http.address().port
    const binary=join(dataDirectory,'cli.mjs')
    await writeFile(binary,fixture,{mode:0o700})
    const pair=fleet.pair({code:fleet.code('agent').code,name:'device',kind:'agent'})
    const config={...pair,base,runtimes:{codex:binary,deepseek:binary},dataDirectory,workspaces:[]}
    const catalogs=await workerCatalog(config)
    assert.equal(catalogs.codex.models[0].id,'example')
    assert.equal(catalogs.deepseek.models[0].id,'example')
    connected=connect({config,token:pair.token,catalogs,journal,services:{resources:[]},
      resolveWorkspace:()=>dataDirectory,signal:ctl.signal,report:()=>{}})
    for (let i=0; i<100 && !fleet.select('codex'); i++) await delay(20)
    assert.equal(fleet.select('codex'),pair.deviceId)
    for (const entry of service.roles()) {
      const role = service.saveRole(entry.id,{...entry,model:'example'})
      const options=await service.runtime(role)
      const grant=await mcp.grant(ctl.signal,async query=>({answer:query+'-'+role.id}))
      const result=await service.inference.invoke(role.id,'chat',{...options,prompt:'hello',ephemeral:true,
        signal:ctl.signal,memoryUrl:grant.url,reasoningOnly:true,timeoutMs:5000})
      grant.close()
      assert.equal(result.text,'hello-'+role.id)
    }
    assert.equal(service.companion.one("SELECT count(*) n FROM inference_job j JOIN inference_dispatch d ON d.job_id=j.id WHERE j.state='done' AND d.state='done'").n,2)
  } finally {
    ctl.abort()
    await connected
    mcp.close()
    journal.close()
    await new Promise(resolve=>http.close(resolve))
    await rm(dataDirectory,{recursive:true,force:true})
  }
})
