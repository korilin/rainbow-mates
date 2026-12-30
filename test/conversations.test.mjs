import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Conversations, mentionTargets } from '../desktop/conversations.mjs'
import { Store } from '../desktop/store.mjs'
import { dshArgs, parseDshEvent } from '../partner-server/runtime/runtimes.mjs'
import { parseChatAction } from '../partner-server/chat-action.mjs'
import { PartnerClient } from '../desktop/partner-client.mjs'
import { References } from '../desktop/references.mjs'

function workspace(t) {
  const folder = mkdtempSync(join(tmpdir(), 'rainbow-client-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = join(folder, 'workspace.json')
  const store = new Store(file)
  const app = new Conversations({ store, defaultDirectory: folder })
  return { file, store, app }
}

function receive(app, threadId, id, text, additional = {}) {
  const thread = app.store.value.threads.find((t) => t.id === threadId)
  app.receive(threadId, {
    seq: (thread.channelCursor || 0) + 1,
    type: 'message',
    actorId: 'user',
    at: Date.now(),
    id,
    text,
    ...additional
  })
}

test('appearance settings preserve partner credentials without exposing them in the renderer', (t) => {
  const { app, file, store } = workspace(t)
  app.partner = {}
  store.mutate((current) =>
    Object.assign(current.settings, { partnerUrl: 'http://127.0.0.1:47821', partnerApiKey: 'test-key' })
  )
  app.dispatch('appearanceSettings', { theme: 'dark' })
  assert.equal(new Store(file).value.settings.partnerApiKey, 'test-key')
  assert.equal(app.snapshot().settings.partnerApiKey, undefined)
  assert.equal(app.snapshot().settings.theme, 'dark')
  assert.throws(() => app.dispatch('appearanceSettings', { theme: 'system' }), /请选择浅色或深色/)
  app.dispatch('appearanceSettings', { theme: 'light' })
  assert.equal(new Store(file).value.settings.theme, 'light')
})

test('mentions are exact, case insensitive and can target names containing spaces', () => {
  const roles = [
    { id: 'a', name: 'DeepSeek' },
    { id: 'b', name: 'DeepSeek 娘' },
    { id: 'c', name: '研发龙' }
  ]
  assert.deepEqual(mentionTargets('你好 @deepseek 娘，@{研发龙} 请确认。', roles).sort(), ['b', 'c'])
  assert.deepEqual(mentionTargets('@DeepSeekX @研发龙测试', roles), [])
})

test('DSH adapter parses native event fields and preserves the resume permission preset', () => {
  assert.equal(
    parseDshEvent({ type: 'final', reason: { kind: 'completed' }, sessionId: 'dsh-1', text: '好' }).answer,
    '好'
  )
  assert.equal(parseDshEvent({ type: 'final', reason: {
    kind: 'error', error: { code: 'ACCOUNT_QUOTA', status: 402, message: 'Insufficient Balance' },
  } }).error, 'Insufficient Balance')
  assert.deepEqual(dshArgs({ sessionId: 'd', writeAccess: true }).slice(-3), ['--session-id', 'd', '-'])
  assert.ok(dshArgs({ sessionId: 'd', writeAccess: false }).includes('read-only'))
})

test('rename retains thread identity and deleting a room removes its nested replies', (t) => {
  const { app, file } = workspace(t)
  receive(app, 'clubroom', 'm1', '原消息')
  const original = app.snapshot().threads[0].messages[0]
  const branch = app.dispatch('reply', { threadId: 'clubroom', messageId: original.id })
  receive(app, branch, 'm2', '分支消息')
  const child = app.snapshot().threads.find((thread) => thread.id === branch)
  const nested = app.dispatch('reply', { threadId: branch, messageId: child.messages[0].id })
  app.dispatch('renameThread', { threadId: 'clubroom', name: ' 新会话 ' })
  assert.equal(app.snapshot().threads[0].name, '新会话')
  assert.equal(app.snapshot().threads[0].messages[0].id, original.id)
  assert.equal(app.snapshot().activeThreadId, nested)

  app.dispatch('deleteThread', { threadId: 'clubroom' })
  let reopened = new Store(file)
  assert.deepEqual(
    reopened.value.threads.map((thread) => thread.id),
    ['ideas', 'code']
  )
  assert.equal(reopened.value.activeThreadId, 'ideas')
  app.dispatch('deleteThread', { threadId: 'ideas' })
  app.dispatch('deleteThread', { threadId: 'code' })
  reopened = new Store(file)
  assert.deepEqual(reopened.value.threads, [])
  assert.equal(reopened.value.activeThreadId, null)
})

test('new conversations preserve membership without handoff settings', (t) => {
  const { app } = workspace(t)
  const id = app.dispatch('room', { name: '新会话', roleIds: ['codex'] })
  assert.equal(app.snapshot().threads.at(-1).autoHandoff, undefined)
  app.dispatch('threadSettings', { threadId: id, name: '计划', description: '协作目标和约束', autoHandoff: false })
  let thread = app.snapshot().threads.at(-1)
  assert.equal(thread.autoHandoff, undefined)
  assert.equal(thread.description, '协作目标和约束')
  assert.deepEqual(thread.roleIds, ['codex'])
  app.dispatch('threadRoles', { threadId: id, roleIds: ['deepseek', 'codex'] })
  thread = app.snapshot().threads.at(-1)
  assert.deepEqual(thread.roleIds, ['deepseek', 'codex'])
  assert.equal(thread.autoHandoff, undefined)
})

test('reply links, actor identities, tasks and read cursor survive restart and export', (t) => {
  const { app, file } = workspace(t)
  receive(app, 'clubroom', 'a', '接口何时上线')
  receive(app, 'clubroom', 'b', '周五', { actorId: 'deepseek', replyToId: 'a' })
  app.receive('clubroom', {
    seq: 3,
    type: 'task',
    task: { id: 'task', roleId: 'deepseek', title: '验证接口', status: 'running' }
  })
  const again = new Conversations({ store: new Store(file), defaultDirectory: app.defaultDirectory })
  again.receive('clubroom', { seq: 2, type: 'message', id: 'b', text: '重复交付' })
  const dump = again.exportThread('clubroom').conversations[0]
  assert.equal(dump.messages.length, 2)
  assert.equal(dump.messages[1].author.id, 'deepseek')
  assert.equal(dump.messages[1].replyToId, 'a')
  assert.equal(dump.tasks[0].status, 'running')
  assert.equal(again.store.value.threads[0].channelCursor, 3)
})

test('task control validation requires the actual task version', () => {
  const block = (action) => '<rainbow-action>' + JSON.stringify(action) + '</rainbow-action>'
  const action = { kind: 'update', taskId: 't', instructions: '切换资源组' }
  assert.ok(parseChatAction(block(action)).error)
  assert.deepEqual(parseChatAction('收到。\n' + block({ ...action, version: 2 })), {
    text: '收到。',
    action: { ...action, version: 2 }
  })
})

test('inline attachments stay distinct from mentions and are sent to all present roles', async (t) => {
  const { app, store } = workspace(t)
  app.references = new References()
  const [plugin] = app.references.register('clubroom', [
    { kind: 'plugin', name: 'Codex 龙娘', runtime: 'codex', key: 'plugin' }
  ])
  store.mutate((state) => {
    state.partnerServerId = 's'
    state.partnerServerUrl = 'http://localhost:47821'
    state.settings.partnerUrl = state.partnerServerUrl
  })
  const received = []
  app.partnerState = { id: 's', roles: store.value.roles }
  app.bindThread = async () => ({
    server: 's', config: app.config(store.value.threads[0]), binding: { credential: 'token', channelVersion: 'v1' }
  })
  app.partner = {
    registerVersion: async () => ({channelId:'room',actorId:'user',channelVersion:'v1',authorProof:'proof'}),
    deliver: async ({message}) => { received.push(message); return {accepted:true,id:message.id} }
  }
  const text = '@Codex 龙娘 看看这个插件'
  const span = { kind: 'plugin', symbol: '@', start: 0, end: '@Codex 龙娘'.length, id: plugin.id }
  await assert.rejects(app.send({ threadId: 'clubroom', text, inlineReferences: [{ ...span, end: 2 }] }), /失效/)
  await app.send({ threadId: 'clubroom', text, inlineReferences: [span] })
  assert.deepEqual(received[0].mentionIds, [])
  assert.equal(Object.hasOwn(received[0],'to'),false)
  assert.equal(received[0].references[0].key, 'plugin')
  assert.deepEqual(received[0].inlineReferences, [span])
})

test('offline outbox preserves the sender clock, room binding and paired server', async (t) => {
  const { app, store, file } = workspace(t)
  store.mutate((state) => {
    state.partnerServerId = 'paired'
    state.partnerServerUrl = 'http://localhost:47821'
    state.settings.partnerUrl = state.partnerServerUrl
  })
  await assert.rejects(
    app.send({ threadId: 'clubroom', text: '计划周五上线', clientMessageId: 'friday' }),
    /保存在本机/
  )
  const [pending] = new Store(file).value.outbox
  assert.equal(pending.server, 'paired')
  assert.equal(Object.hasOwn(pending.message,'to'),false)
  let sent
  app.partner = {
    registerVersion: async config => {
      assert.deepEqual(config,{...pending.config,observation:{id:pending.message.id,at:pending.message.at}})
      return {channelId:'room',channelVersion:'v1',actorId:'user',authorProof:'proof'}
    },
    deliver: async ({message}) => {
      sent = message
      return {accepted:true,id:message.id}
    }
  }
  await assert.rejects(app.flushMessage(pending, { server: 'another' }), /其他角色服务/)
  assert.equal(sent, undefined)
  await app.flushMessage(pending, { binding: { channelVersion: 'v1' }, config: pending.config, server: 'paired' })
  assert.equal(sent.at, pending.user.at)
  assert.equal(new Store(file).value.outbox[0].accepted, true)
  receive(app, 'clubroom', sent.id, sent.text)
  assert.equal(new Store(file).value.outbox.length, 0)
})

test('desktop acceptance is addressed to the exact delivered attempt with its channel credential', async t => {
  const {app}=workspace(t)
  const client=new PartnerClient(()=>({partnerUrl:'http://127.0.0.1:1',partnerApiKey:'admin'}))
  const review={taskId:'task-3',version:2,attemptId:'attempt-2',verdict:'accepted'}
  app.connectThread=async thread=>{assert.equal(thread.id,'clubroom'); return {binding:{credential:'recipient-token'}}}
  client.request=async (path,request)=>{
    assert.equal(path,'/v2/tasks/review')
    assert.equal(request.method,'POST')
    assert.equal(request.settings.partnerApiKey,'recipient-token')
    assert.deepEqual(request.body,review)
    return {json:async()=>review}
  }
  app.partner=client
  assert.deepEqual(await app.dispatch('reviewTask',{threadId:'clubroom',...review}),review)
})

test('an old unconfirmed queue entry without a sending snapshot cannot choose recipients on replay', async (t) => {
  const { app, store } = workspace(t)
  const pending = {
    server: 'paired', threadId: 'clubroom', key: 'clubroom/old',
    message: { id: 'old', text: '原消息', channelVersion: 'possibly-stale' }
  }
  store.mutate(state => {
    state.partnerServerId = 'paired'
    state.outbox = [pending]
  })
  app.partner = { message: () => assert.fail('attempted to replay an ambiguous old message') }
  await assert.rejects(app.flushMessage(pending, {server:'paired'}), /无法确定收件人/)
  receive(app, 'clubroom', 'old', '原消息', { observerIds:['codex','deepseek'] })
  assert.deepEqual(store.value.outbox, [])
  assert.deepEqual(store.value.threads[0].messages[0].observerIds, ['codex','deepseek'])
})
