import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Conversations } from '../desktop/conversations.mjs'
import { PartnerClient } from '../desktop/partner-client.mjs'
import { Store } from '../desktop/store.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'
import { modelReply } from '../test-support/brain-model.mjs'

async function until(check) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = check()
    if (value) return value
    await delay(10)
  }
  assert.fail('等待桌面会话同步超时')
}

async function fixture(t,run = async ({prompt}) => modelReply(prompt,{kind:'listen'})) {
  const dir = await mkdtemp(join(tmpdir(),'rainbow-retire-desktop-'))
  const server = createPartnerServer({apiKey:'test',serviceOptions:{
    dataDirectory:join(dir,'service'),workspaceRoot:dir,createMemory:null,
    locate:() => '/test', readCatalog:async () => ({models:[{id:'model',efforts:[]}]}),run
  }})
  server.http.listen(0,'127.0.0.1')
  await once(server.http,'listening')
  const url = 'http://127.0.0.1:' + server.http.address().port
  server.service.saveRole('codex',{name:'龙娘',type:'codex',model:'model'})
  let app
  const reopen = () => {
    app?.stopAll()
    const store = new Store(join(dir,'workspace.json'))
    const partner = new PartnerClient(() => store.value.settings)
    app = new Conversations({store,defaultDirectory:dir,partner})
    return app
  }
  reopen()
  app.store.mutate(state => Object.assign(state.settings,{partnerApiKey:'test',partnerUrl:url}))
  await app.dispatch('partnerRefresh')
  t.after(async () => {
    app.stopAll()
    await new Promise(resolve => server.http.close(resolve))
    await rm(dir,{recursive:true,force:true})
  })
  return {
    app, reopen, server, url,
    thread:id => app.snapshot().threads.find(t => t.id === id),
    say:(threadId,id,text = id) => app.dispatch('send',{threadId,clientMessageId:id,text})
  }
}

test('an offline desktop retains the whole deleted room tree until its service acknowledges the batch, then sends old observations after a lost receipt and restart', async t => {
  const w = await fixture(t)
  let app = w.app
  const room = 'clubroom'
  await w.say(room,'anchor')
  await until(() => w.thread(room).messages.find(m => m.id === 'anchor'))
  const child = app.dispatch('reply',{threadId:room,messageId:'anchor'})
  await w.say(child,'sub-anchor')
  await until(() => w.thread(child).messages.find(m => m.id === 'sub-anchor'))
  const nested = app.dispatch('reply',{threadId:child,messageId:'sub-anchor'})
  const family = [room,child,nested]

  app = w.reopen()
  await assert.rejects(w.say(room,'observed-main'),/保存在本机/)
  await assert.rejects(w.say(nested,'observed-nested'),/保存在本机/)
  assert.ok(app.store.value.outbox.find(item => item.message.id === 'observed-main').binding)
  assert.ok(!app.store.value.outbox.find(item => item.message.id === 'observed-nested').binding)
  await app.dispatch('deleteThread',{threadId:room})
  const at = app.store.value.roomRetirements[0].at
  assert.ok(family.every(id => w.thread(id)?.pendingDeletion))
  assert.equal(w.thread(room).messages[0].text,'anchor')
  assert.equal(app.snapshot().activeThreadId,nested)
  await assert.rejects(w.say(child,'too-late'),/待删除/)
  assert.equal(app.dispatch('reply',{threadId:room,messageId:'anchor'}),child)
  assert.throws(() => app.dispatch('threadRoles',{threadId:child,roleIds:[]}),/待删除/)
  assert.equal(w.server.channels.core.rows('SELECT * FROM channel_retirement').length,0)

  const attempts = []
  app = w.reopen()
  const retire = app.partner.retireRooms.bind(app.partner)
  app.partner.retireRooms = async (body,settings) => {
    attempts.push(body)
    await retire(body,settings)
    throw new Error('回执连接中断')
  }
  const traffic = []
  const trace = app => {
    const request = app.partner.request.bind(app.partner)
    app.partner.request = (path,input) => {
      traffic.push([path,input?.body])
      return request(path,input)
    }
  }
  trace(app)
  await app.dispatch('partnerRefresh')
  assert.ok(w.thread(room).pendingDeletion.includes('回执连接中断'))
  assert.ok(family.every(id => w.thread(id)?.pendingDeletion))
  assert.equal(w.server.channels.core.rows('SELECT * FROM channel_retirement').length,3)
  assert.ok(!traffic.some(([path,body]) => path === '/v2/channels' && family.includes(body.spaceId)))
  assert.ok(!traffic.some(([path]) => path === '/v2/channel-deliveries'))
  assert.ok(traffic.some(([path,body]) => path === '/v2/channels' && body.spaceId === 'ideas'))

  app = w.reopen()
  trace(app)
  const start = traffic.length
  await app.dispatch('partnerRefresh')
  const replay = traffic.slice(start).filter(([path]) => path.startsWith('/v2/'))
  assert.equal(replay[0][0],'/v2/channel-retirements')
  assert.deepEqual(replay[0][1],attempts[0])
  assert.deepEqual(replay[0][1].spaceIds,family)
  assert.equal(replay[0][1].at,at)
  assert.ok(replay.some(([path,body]) => path === '/v2/channel-versions' && body.spaceId === nested))
  assert.ok(!replay.some(([path,body]) => path === '/v2/channels' && family.includes(body.spaceId)))
  assert.deepEqual(app.store.value.outbox,[])
  assert.ok(family.every(id => !w.thread(id)))
  assert.match(app.snapshot().deletionNotice.text,/已删除/)
  assert.deepEqual(app.store.value.roomRetirements,[])
  assert.equal(app.snapshot().activeThreadId,'ideas')
  for (const id of ['anchor','observed-main','observed-nested']) {
    const source = w.server.channels.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')=?",id)
    assert.ok(source)
    await until(() => w.server.channels.core.eventFor('codex',source.id))
  }
  await w.say('ideas','still-live')
  await until(() => w.thread('ideas').messages.some(m => m.id === 'still-live'))
})

test('deleting a parent with work running in a child reports the service refusal and preserves the entire room tree', async t => {
  const running = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const w = await fixture(t,async ({prompt,signal}) => {
    if (prompt.includes('在本任务会话执行已授权工作')) {
      running.resolve()
      await Promise.race([release.promise,new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}))])
      return {text:'已处理'}
    }
    return prompt.includes('整理会话记录')
      ? modelReply(prompt,{kind:'work',action:{kind:'start',title:'整理记录',instructions:'整理会话记录',access:'read'}})
      : modelReply(prompt,{kind:'listen'})
  })
  let app = w.app
  await w.say('clubroom','anchor')
  await until(() => w.thread('clubroom').messages.find(m => m.id === 'anchor'))
  const child = app.dispatch('reply',{threadId:'clubroom',messageId:'anchor'})
  await w.say(child,'work','请整理会话记录。')
  await running.promise
  // Close and reopen offline. The desktop may have missed the task-status output.
  app = w.reopen()
  await app.dispatch('deleteThread',{threadId:'clubroom'})
  await app.dispatch('partnerRefresh')
  assert.equal(app.store.value.roomRetirements.length,0)
  assert.match(app.snapshot().deletionNotice.text,/已保留.*进行中的任务/)
  assert.ok(w.thread('clubroom') && w.thread(child))
  assert.equal(w.server.channels.core.rows('SELECT * FROM channel_retirement').length,0)
  const task = await until(() => w.thread(child).tasks.find(t => t.status === 'running'))
  await app.dispatch('stopTask',{threadId:child,taskId:task.id})
  await app.dispatch('deleteThread',{threadId:'clubroom'})
  assert.ok(!w.thread('clubroom') && !w.thread(child))
  assert.equal(w.server.channels.core.rows('SELECT * FROM channel_retirement').length,2)
})

test('changing the configured service never applies another service’s pending deletion and moving or closing the app keeps live rooms active', async t => {
  const a = await fixture(t)
  const b = await fixture(t)
  const app = a.reopen()
  const groupCount = app.store.value.threadGroups.length
  app.dispatch('createThreadGroup',{name:'工作'})
  const folder = app.store.value.threadGroups[groupCount].id
  app.dispatch('moveThread',{threadId:'clubroom',groupId:folder})
  app.dispatch('deleteThreadGroup',{groupId:folder})
  assert.equal(a.server.channels.core.rows('SELECT * FROM channel_retirement').length,0)
  await app.dispatch('deleteThread',{threadId:'clubroom'})
  app.store.mutate(state => { state.settings.partnerUrl = b.url })
  await app.dispatch('partnerRefresh')
  assert.ok(a.thread('clubroom').pendingDeletion.includes(a.url))
  assert.equal(b.server.channels.core.rows('SELECT * FROM channel_retirement').length,0)
  assert.equal(app.store.value.roomRetirements[0].servers.length,1)
  const clientId = 'rainbow-mates:' + app.store.value.localProfileId
  assert.ok(!b.server.channels.core.one("SELECT * FROM channel WHERE client=? AND space='clubroom'",clientId))
  await app.dispatch('deleteThread',{threadId:'ideas'})
  assert.ok(a.thread('ideas').pendingDeletion.includes(a.url))
  assert.equal(b.server.channels.core.rows('SELECT * FROM channel_retirement').length,1)
  app.store.mutate(state => { state.settings.partnerUrl = a.url })
  await app.dispatch('partnerRefresh')
  assert.ok(!a.thread('clubroom') && !a.thread('ideas'))
  assert.equal(a.server.channels.core.rows('SELECT * FROM channel_retirement').length,2)
  assert.ok(b.thread('clubroom'))
})

test('the first live registration is tracked before its response, so deleting during that request closes the channel', async t => {
  const w = await fixture(t)
  const app = w.app
  const id = app.dispatch('room',{name:'正在连接',roleIds:['codex']})
  const registered = Promise.withResolvers(), release = Promise.withResolvers()
  const bind = app.partner.bind.bind(app.partner)
  app.partner.bind = async (config,settings) => {
    const receipt = await bind(config,settings)
    if (config.spaceId === id) {
      registered.resolve()
      await release.promise
    }
    return receipt
  }
  const configuring = app.dispatch('threadSettings',{threadId:id,description:'等待绑定回执'})
  await registered.promise
  assert.equal(app.store.value.threads.find(thread => thread.id === id).deliveryBinding,undefined)
  await app.dispatch('deleteThread',{threadId:id})
  release.resolve()
  await assert.rejects(configuring)
  assert.ok(!w.thread(id))
  assert.equal(w.server.channels.core.rows('SELECT * FROM channel_retirement WHERE space=?',id).length,1)
  await app.dispatch('partnerRefresh')
  assert.ok(!app.subscriptions.has(id))
})
