import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { channelOutbox, recordedDelivery } from '../shared/channel-delivery.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Conversations } from '../desktop/conversations.mjs'
import { PartnerClient } from '../desktop/partner-client.mjs'
import { Store } from '../desktop/store.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'
import { exportBackup, restoreBackup } from '../partner-server/backup.mjs'
import { sourceScene } from '../partner-server/memory/source-scene.mjs'
import { modelReply } from '../test-support/brain-model.mjs'

test('desktop replays offline room edits against the sending membership after both ends restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rainbow-offline-rooms-'))
  const file = join(dir, 'desktop.json')
  const apiKey = 'offline-integration'
  const ab = ['codex', 'deepseek'], ac = ['codex', 'third'], cd = ['fourth', 'third']
  let port, server, app
  const start = async () => {
    server = createPartnerServer({ apiKey, serviceOptions: {
      dataDirectory: join(dir, 'service'), workspaceRoot: dir, allowWrite: true, createMemory: null,
      locate: () => '/test', readCatalog: async () => ({ models: [{id:'mock', efforts:[]}] }),
      run: async ({prompt}) => modelReply(prompt, {kind:'listen'})
    } })
    server.http.listen(port || 0, '127.0.0.1')
    await once(server.http, 'listening')
    port = server.http.address().port
  }
  const close = async () => {
    if (server) await new Promise(resolve => server.http.close(resolve))
    server = null
  }
  const desktop = () => {
    const store = new Store(file)
    return new Conversations({store, defaultDirectory: dir, partner: new PartnerClient(() => store.value.settings)})
  }
  t.after(async () => { app?.stopAll(); await close(); await rm(dir, {recursive: true, force: true}) })
  await start()
  for (const id of [...ab, ...cd]) server.service.saveRole(id, {type:'codex', name:id, model:'mock'})
  app = desktop()
  app.store.mutate(state => Object.assign(state.settings, {partnerUrl:'http://127.0.0.1:' + port, partnerApiKey:apiKey}))
  await app.dispatch('partnerRefresh')

  const room = 'clubroom'
  const say = (threadId, id) => app.dispatch('send', {threadId, text:id, clientMessageId:id})
  const edit = (threadId, roleIds, settings = {}) =>
    app.dispatch('threadSettings', {threadId, roleIds, ...settings})
  const roomConfig = () => app.config(app.store.value.threads.find(th => th.id === room))
  const bKey = (await app.partner.bind({...roomConfig(), actorId:'deepseek'})).credential
  // Drop the ACK and the output stream after enqueuing. The server still commits this exact POST.
  const post = app.partner.deliver.bind(app.partner)
  app.partner.deliver = async (...args) => {
    app.stopAll()
    await post(...args)
    throw new Error('ACK lost')
  }
  await assert.rejects(say(room, 'old-ab'), /ACK lost/)
  const original = structuredClone(app.store.value.outbox[0])
  assert.ok(original.message.channelVersion)

  await close()
  await assert.rejects(edit(room, ac, {description:'AC only', cwd:dir, writeAccess:true}), /无法连接/)
  await assert.rejects(say(room, 'm1'), /无法连接/)
  await assert.rejects(app.dispatch('partnerRefresh'), /无法连接/)
  await edit(room, cd, {description:'CD only', cwd:'', writeAccess:false})
  await assert.rejects(say(room, 'm2'), /保存在本机/)
  // This room has never had a server-side binding at all.
  const fresh = app.dispatch('room', {name:'离线新群', roleIds:ac})
  await assert.rejects(say(fresh, 'fresh-ac'), /保存在本机/)
  await edit(fresh, cd)
  await assert.rejects(say(fresh, 'fresh-cd'), /保存在本机/)
  const queued = new Store(file).value.outbox
  assert.deepEqual(queued.map(p => [p.message.id, p.config.members]), [
    ['old-ab', ab], ['m1', ac], ['m2', cd], ['fresh-ac', ac], ['fresh-cd', cd]
  ])
  assert.equal(queued[1].message.channelVersion, undefined)
  const originalTimes = Object.fromEntries(queued.map(p => [p.message.id, p.message.at]))

  await start()
  app = desktop()
  await app.dispatch('partnerRefresh')
  assert.equal(app.partnerError, '')
  await Promise.all([say(room, 'm1'), say(room, 'm1'), say(room, 'm2'), say(fresh, 'fresh-ac')])
  for (let i = 0; app.store.value.outbox.length && i < 200; i++) await delay(10)
  assert.equal(app.store.value.outbox.length, 0)

  const {channels} = server
  const verify = (threadId, expected, registrations) => {
    const core = channels.core
    const row = core.one('SELECT id,config FROM channel WHERE space=?', threadId)
    assert.deepEqual(JSON.parse(row.config).members, cd)
    const origins = core.rows("SELECT v.config FROM channel_origin o JOIN channel_version v ON v.id=o.binding_version WHERE o.channel=? AND o.kind='binding' ORDER BY o.rowid", row.id)
    assert.deepEqual(origins.map(o => JSON.parse(o.config).members), registrations)
    const records = core.rows('SELECT id,envelope FROM channel_message WHERE channel=? ORDER BY rowid', row.id)
    assert.deepEqual(records.map(r => JSON.parse(r.envelope).id), Object.keys(expected))
    for (const record of records) {
      const envelope = JSON.parse(record.envelope)
      const audience = expected[envelope.id]
      assert.deepEqual(envelope.channel.members, audience)
      assert.equal(envelope.at, originalTimes[envelope.id])
      const receipts = core.rows('SELECT role FROM channel_receipt WHERE message=? AND projected=1 ORDER BY role', record.id)
      assert.deepEqual(receipts.map(r => r.role), audience)
      for (const role of [...ab, ...cd]) assert.equal(Boolean(core.eventFor(role, record.id)), audience.includes(role))
      if (envelope.id === 'm1') {
        assert.match(envelope.channel.template, /AC only/)
        assert.equal(envelope.channel.cwd, server.service.workspaceRoot)
        assert.equal(envelope.channel.writeAccess, true)
      }
    }
  }
  verify(room, {'old-ab':ab, m1:ac, m2:cd}, [ab, cd])
  verify(fresh, {'fresh-ac':ac, 'fresh-cd':cd}, [cd])
  assert.deepEqual(app.store.value.threads.find(th => th.id === room).messages.map(m => [m.id, m.observerIds]),
    [['old-ab', ab], ['m1', ac], ['m2', cd]])

  const {credential:dKey} = await app.partner.bind({...roomConfig(), actorId:'fourth'})
  const request = (path, key, body) => fetch(app.store.value.settings.partnerUrl + path, {
    method:body ? 'POST' : 'GET', headers:{Authorization:'Bearer ' + key, 'Content-Type':'application/json'},
    ...(body && {body:JSON.stringify(body)})
  })
  assert.equal((await request('/v2/channel-versions', dKey, queued[1].config)).status, 401)
  assert.equal((await request('/v2/outputs?after=0', bKey)).status, 403)
  const {outputs} = await (await request('/v2/outputs?after=0', dKey)).json()
  assert.deepEqual(outputs.filter(o => o.type === 'message').map(o => o.id), ['m2'])
  const acVersion = await app.partner.registerVersion({...queued[1].config,observation:{id:queued[1].message.id,at:queued[1].message.at}})
  assert.equal((await request('/v2/messages', dKey, {id:'denied', text:'不在场', channelVersion:acVersion.channelVersion})).status, 403)

  // Hold the earlier HTTP request so two rapid edits would commit out of order without serialization.
  const bind = app.partner.bind.bind(app.partner)
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  const attempts = []
  app.partner.bind = async (config, settings) => {
    attempts.push(config.members)
    if (config.members.includes('codex')) {
      waiting.resolve()
      await release.promise
    }
    return bind(config, settings)
  }
  const toAc = edit(room, ac)
  await waiting.promise
  const sendAc = say(room, 'rapid-ac')
  const toCd = edit(room, cd)
  const sendCd = say(room, 'rapid-cd')
  assert.deepEqual(attempts, [ac])
  release.resolve()
  await Promise.all([toAc, sendAc, toCd, sendCd])
  assert.deepEqual(attempts, [ac, cd])
  const live = channels.core.one('SELECT id,config FROM channel WHERE space=?', room)
  assert.deepEqual(JSON.parse(live.config).members, cd)
  const rapid = channels.core.rows("SELECT envelope FROM channel_message WHERE channel=? AND json_extract(envelope,'$.id') LIKE 'rapid-%' ORDER BY rowid", live.id)
  assert.deepEqual(rapid.map(row => JSON.parse(row.envelope).channel.members), [ac, cd])
})

// The plugin's Storage adapter uses a separate disk file from the server. Reopening it drops all client state.
function pluginStorage(path) {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE IF NOT EXISTS entry(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
  return {
    get length() { return db.prepare('SELECT count(*) AS n FROM entry').get().n },
    key: i => db.prepare('SELECT key FROM entry ORDER BY rowid LIMIT 1 OFFSET ?').get(i)?.key ?? null,
    getItem: key => db.prepare('SELECT value FROM entry WHERE key=?').get(key)?.value ?? null,
    setItem: (key,value) => db.prepare('INSERT OR REPLACE INTO entry VALUES (?,?)').run(key,value),
    removeItem: key => db.prepare('DELETE FROM entry WHERE key=?').run(key),
    close: () => db.close()
  }
}

test('a trusted plugin replays an offline utterance after author and listener leave, without reviving their sessions', async t => {
  const dir = await mkdtemp(join(tmpdir(),'rainbow-plugin-outbox-'))
  const administrator = 'test-plugin-adapter'
  let now = Date.parse('2026-12-04T10:00:00Z')
  let server, base, storage
  const learned=new Map()
  const start = async (dataDirectory=join(dir,'service')) => {
    server = createPartnerServer({apiKey:administrator,serviceOptions:{
      dataDirectory, clock:()=>now, modelDirectory:join(dir,'absent'),locate:()=>'/test',
      readCatalog:async()=>({models:[{id:'mock',efforts:[]}]}),run:async({prompt})=>{
        if (prompt.includes('的独立记忆作业，角色设定')) {
          const section=prefix=>JSON.parse(prompt.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length))
          const [root]=section('本条经历：')
          if (root) learned.set(root.body,{root,context:section('该角色已见的上下文：')})
          return {text:'{"operations":[]}'}
        }
        return modelReply(prompt,{kind:'listen'})
      }
    }})
    server.http.listen(0,'127.0.0.1')
    await once(server.http,'listening')
    base = 'http://127.0.0.1:'+server.http.address().port
  }
  const close = async () => {
    if (server) await new Promise(resolve=>server.http.close(resolve))
    server = null
  }
  const http = (path,key,body) => fetch(base+path,{method:body ? 'POST':'GET',
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},...(body && {body:JSON.stringify(body)})})
  const ok = async (path,key,body,code) => {
    const response=await http(path,key,body)
    const result=await response.json()
    assert.equal(response.status,code,JSON.stringify(result))
    return result
  }
  t.after(async()=>{storage?.close();await close();await rm(dir,{recursive:true,force:true})})
  await start()
  for (const id of ['author','listener','departing','newcomer'])
    server.service.saveRole(id,{name:id,type:'codex',model:'mock'})
  const config={clientId:'plugin',spaceId:'workshop',members:['author','listener','departing'],visibility:'group',
    humanIds:['user'],disclosure:'participants',template:'工作小组',timeZone:'UTC',acceptanceChecks:[]}
  const bind=(actorId,enabled=config)=>ok('/v2/channels',administrator,{actorName:'原排练人',...enabled,actorId},200)
  const [author,listener,departing,human] = await Promise.all(['author','listener','departing','user'].map(id=>bind(id)))
  const serverId=(await ok('/v1/state',administrator,undefined,200)).id
  assert.equal((await fetch(base+'/shared/channel-delivery.mjs')).status,200)
  const messages=async key=>(await ok('/v2/outputs',key,undefined,200)).outputs.filter(row=>row.type==='message')
  now+=1000
  await ok('/v2/messages',human.credential,{id:'reference',text:'先核对日期。'},202)
  now+=1000
  await ok('/v2/messages',human.credential,{id:'cc',text:'大家看一下，@listener 抄送。',mentionIds:['listener']},202)
  await ok('/v2/messages',human.credential,{id:'directed',text:'departing，请核对；抄送 listener。',audience:'departing',mentionIds:['listener']},202)
  await ok('/v2/messages',author.credential,{id:'reply',replyToId:'cc',mentionIds:['departing'],text:'明白，请看下一个日期。'},202)
  for (const key of [author.credential,listener.credential,departing.credential]) {
    const seen=await messages(key)
    assert.deepEqual(seen.filter(row=>row.id!=='reference').map(row=>[row.id,row.audience,row.mentionIds]),
      [['cc','group',['listener']],['directed','departing',['listener']],['reply','user',['departing']]])
  }
  const originalTime=now+200
  const envelope=recordedDelivery(author,{id:'recorded',at:originalTime,timeZone:'Asia/Tokyo',
    text:'  X = 12/9。  ',replyToId:'reference',mentionIds:['listener'],audience:'group'})
  const post=input=>ok('/v2/channel-deliveries',administrator,input,202)
  await close()
  storage=pluginStorage(join(dir,'plugin.db'))
  const offline=channelOutbox(storage,serverId)
  await assert.rejects(offline.deliver(envelope,post))
  assert.equal(storage.length,1)
  assert.throws(()=>offline.record({...envelope,message:{...envelope.message,text:'被覆盖'}}),/其他内容/)
  storage.close()
  storage=null

  await start()
  now=originalTime+1000
  server.service.saveRole('listener',{name:'改名后的角色',type:'codex',model:'mock'})
  const changed={...config,members:['listener','newcomer'],actorName:'新排练人'}
  const newcomer=await bind('newcomer',changed)
  const live=await bind('user',changed)
  assert.notEqual(newcomer.channelVersion,author.channelVersion)
  now+=500
  for (const credential of [author.credential,departing.credential]) {
    assert.equal((await http('/v2/outputs',credential)).status,403)
    assert.equal((await http('/v2/messages',credential,{id:'fresh',text:'现在说话'})).status,403)
    for (const path of ['/v2/tasks/review','/v2/tasks/stop'])
      assert.equal((await http(path,credential,{taskId:'unused'})).status,403)
    assert.equal((await http('/v2/channel-deliveries',credential,envelope)).status,401)
    assert.equal((await http('/v2/channel-versions',credential,config)).status,401)
  }
  assert.equal((await http('/v2/outputs',author.authorProof)).status,401)
  assert.equal((await http('/v2/channel-deliveries',author.authorProof,envelope)).status,401)
  assert.equal((await http('/v2/messages',listener.credential,{id:'live-backfill',text:'旧版本',channelVersion:author.channelVersion})).status,403)
  const tryDelivery = (patch,change={})=>http('/v2/channel-deliveries',administrator,{...envelope,...change,message:{...envelope.message,...patch}})
  for (const [patch,change,code] of [
    [{from:{id:'listener'}},{},403],[{channelVersion:newcomer.channelVersion},{},403],
    [{},{channelId:'other'},403],[{},{authorProof:author.credential},401],
    [{},{authorProof:author.authorProof+'x'},401],[{at:now},{},403],
    [{at:now+1},{},400],[{at:1},{},403],[{at:null},{},400],[{timeZone:''},{},400],
    [{id:''},{},400],[{replyToId:'unknown'},{},400],[{mentionIds:['newcomer']},{},400],
    [{observerIds:['newcomer']},{},400],[{at:originalTime-1200,replyToId:'cc'},{},400]
  ]) assert.equal((await tryDelivery(patch,change)).status,code,JSON.stringify([patch,change]))
  storage=pluginStorage(join(dir,'plugin.db'))
  const restored=channelOutbox(storage,serverId)
  await assert.rejects(restored.replay(async saved=>{
    assert.deepEqual(saved,envelope)
    await post(saved)
    throw new Error('ACK lost')
  }),/ACK lost/)
  assert.equal(storage.length,1)
  await restored.replay(post)
  assert.equal(storage.length,0)
  await post(envelope)
  // Reverse storage enumeration, mixed timestamp formats, and a direct reply in the very same millisecond.
  const iso = new Date(originalTime+1).toISOString()
  for (const [id,replyToId,at] of [['plugin-last','plugin-reply',iso],['plugin-reply','plugin-origin',originalTime+1],
                                    ['plugin-origin','reference',new Date(originalTime).toISOString()]])
    restored.record(recordedDelivery(author,{id,replyToId,at,text:id,timeZone:'UTC'}))
  const order=[]
  await restored.replay(original=>{order.push(original.message.id);return post(original)})
  assert.deepEqual(order,['plugin-origin','plugin-reply','plugin-last'])
  for (const patch of [{text:'另一原话'},{at:originalTime+1},{timeZone:'UTC'},{replyToId:'cc'},{audience:'listener'},{mentionIds:[]}])
    assert.equal((await tryDelivery(patch)).status,409)
  await ok('/v2/messages',live.credential,{id:'now',text:'新群现状'},202)
  const seen=(await messages(listener.credential)).filter(row=>row.id==='recorded')
  assert.equal(seen.length,1)
  assert.deepEqual([seen[0].actorId,seen[0].text,seen[0].replyToId,seen[0].at,seen[0].timeZone,seen[0].observerIds],
    ['author','  X = 12/9。  ','reference',originalTime,'Asia/Tokyo',['author','departing','listener']])
  assert.deepEqual((await messages(newcomer.credential)).map(row=>row.id),['now'])
  const core=server.channels.core
  const source=core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='recorded'").id
  for(const role of ['author','listener','departing']) assert.equal(core.eventFor(role,source).text,'  X = 12/9。  ')
  assert.equal(Boolean(core.eventFor('newcomer',source)),false)
  const later=core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='now'").id
  assert.equal(Boolean(core.eventFor('departing',later)),false)
  assert.equal((await tryDelivery({id:'stolen-reference',replyToId:'now'})).status,400)
  now+=1000
  const rejoined=await bind('author',config)
  assert.equal((await http('/v2/outputs',author.credential)).status,403)
  assert.equal((await http('/v2/messages',author.credential,{id:'using-old-session',text:'新的发言'})).status,403)
  assert.equal((await http('/v2/messages',rejoined.credential,{id:'fresh-session',text:'重新加入'})).status,202)
  // A message that existed before A rejoined still cannot become a reference for A.
  const current=recordedDelivery(rejoined,{id:'unseen-reference',text:'没收到的引用',replyToId:'now',at:now,timeZone:'UTC'})
  assert.equal((await http('/v2/channel-deliveries',administrator,current)).status,403)

  const originalMembers=[{id:'author',name:'author',kind:'role'},{id:'departing',name:'departing',kind:'role'},
    {id:'listener',name:'listener',kind:'role'},{id:'user',name:'原排练人',kind:'human'}]
  function verifySources() {
    const {service}=server, owner=service.owner('listener'), db=service.memory.database
    const read=body=>db.get('SELECT * FROM source WHERE owner=? AND body=?',owner,body)
    const recorded=read(envelope.message.text), reply=read('明白，请看下一个日期。'), copied=read('大家看一下，@listener 抄送。')
    const directed=read('departing，请核对；抄送 listener。')
    for (const [row,audience,audienceSource,mentionIds] of [
      [recorded,'group','explicit',['listener']],[reply,'user','reply',['departing']],
      [copied,'group','channel',['listener']],[directed,'departing','explicit',['listener']]
    ]) {
      const scene=sourceScene(row)
      assert.deepEqual([scene.visibility,scene.members,scene.audience,scene.audienceSource,scene.mentionIds],
        ['group',originalMembers,audience,audienceSource,mentionIds])
    }
    assert.equal(recorded.reply_to,read('先核对日期。').id)
    assert.equal(reply.reply_to,copied.id)
    const [context]=db.queryContext(owner,recorded.space_id,recorded.at,row=>row.sources.some(s=>s.id===recorded.id))
    assert.deepEqual([context.speakerId,context.reply_to,context.scene],[recorded.speaker,recorded.reply_to,sourceScene(recorded)])
    assert.deepEqual(sourceScene(read('新群现状')).members.map(p=>p.name),['改名后的角色','newcomer','新排练人'])
    assert.equal(db.get('SELECT count(*) AS n FROM source WHERE owner=? AND id=?',service.owner('newcomer'),recorded.id).n,0)
    return recorded
  }
  const reader=server.service.owner('listener')
  assert.equal(await server.service.memory.ready(reader),undefined,server.service.memory.database.state(reader)?.error)
  const recorded=verifySources()
  const draft=learned.get(recorded.body)
  assert.ok(draft,'提炼模型应收到原发消息')
  assert.equal(draft.root.reply_to,recorded.reply_to)
  assert.deepEqual(draft.root.scene,sourceScene(recorded))
  const preceding=draft.context.find(row=>row.id===recorded.reply_to)
  assert.deepEqual(preceding.scene.members,originalMembers)
  assert.equal(preceding.scene.audienceSource,'channel')
  const passphrase='test restored source scene'
  const folder=await restoreBackup(await exportBackup(server.service,passphrase),passphrase,dir)
  await close()
  await start(folder)
  assert.deepEqual(verifySources(),recorded)
})
