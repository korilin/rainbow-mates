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
import { References } from '../desktop/references.mjs'
import { referencesForSend } from '../shared/composer-references.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'

async function waitFor(read) {
  for (let n = 0; n < 300; n++) {
    const result = read()
    if (result) return result
    await delay(10)
  }
  assert.fail('未收到预期渠道输出。')
}

test('desktop composer, HTTP and WebSocket retain identical text in the original, observation and personal memory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rainbow-verbatim-'))
  const apiKey = 'test-verbatim'
  const {http, service, channels} = createPartnerServer({apiKey, serviceOptions:{
    dataDirectory:join(dir,'service'), modelDirectory:join(dir,'offline-model'), locate:()=>null
  }})
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const url = 'http://127.0.0.1:' + http.address().port
  const store = new Store(join(dir, 'desktop.json'))
  store.mutate(state => Object.assign(state.settings, {partnerUrl:url, partnerApiKey:apiKey}))
  const app = new Conversations({store, defaultDirectory:dir, references:new References(), partner:new PartnerClient(()=>store.value.settings)})
  let socket
  t.after(async () => { socket?.close(); app.stopAll(); await new Promise(resolve=>http.close(resolve)); await rm(dir,{recursive:true,force:true}) })
  await app.dispatch('partnerRefresh')
  const room = 'clubroom'
  const {binding} = await app.bindThread(room)
  const [plugin] = app.references.register(room, [{kind:'plugin', name:'代码🚀助手', runtime:'codex', key:'p'}])
  const inline = '@' + plugin.name
  const desktopText = '    功能 A 周五上线。\n\n🚀 ' + inline + '\n\tif (ok) {\n        ship();  \n    }\n'
  const start = desktopText.indexOf(inline)
  const span = {id:plugin.id, kind:'plugin', symbol:'@', start, end:start + inline.length}
  const draft = referencesForSend(desktopText, [span])
  const desktop = {threadId:room, clientMessageId:'desktop', ...draft}
  await Promise.all([app.dispatch('send',desktop), app.dispatch('send',desktop)])
  const message = await waitFor(()=>store.value.threads[0].messages.find(m=>m.id==='desktop'))
  assert.deepEqual(message.inlineReferences, [span])
  assert.equal(message.text.slice(span.start, span.end), inline)
  assert.equal(message.text, desktopText)
  assert.equal(app.exportThread(room).conversations[0].messages[0].text, desktopText)
  await assert.rejects(app.dispatch('send', {...desktop, text:desktopText.trimEnd()}), /相同消息 ID/)
  const overlong = ' '.repeat(24000) + '尾'
  await assert.rejects(app.dispatch('send', {threadId:room, clientMessageId:'long', text:overlong}), /超过 24000/)
  assert.throws(()=>referencesForSend(overlong, []), /超过 24000/)

  const post = (body) => fetch(url+'/v2/messages', {method:'POST', headers:{
    Authorization:'Bearer '+binding.credential,'Content-Type':'application/json'
  }, body:JSON.stringify(body)})
  const httpText = '    功能 A 周五上线。\n'
  const request = {id:'http', text:httpText, replyToId:desktop.clientMessageId}
  assert.equal((await post(request)).status, 202)
  assert.equal((await post(request)).status, 202)
  assert.equal((await post({...request, text:httpText.trim()})).status, 409)
  assert.equal((await post({id:'bad-span', text:desktopText, references:[plugin],
    inlineReferences:[{...span, start:start - 1, end:span.end - 1}]})).status, 400)
  for (const text of [' \t\n', ' x'.repeat(32001), '\ud83d', '\0正文']) {
    assert.equal((await post({id:'invalid',text})).status, 400)
  }

  socket = new WebSocket(url.replace('http:', 'ws:')+'/v2/connect')
  const frames = []
  socket.addEventListener('message', event => frames.push(JSON.parse(event.data)))
  await once(socket, 'open')
  socket.send(JSON.stringify({type:'connect', credential:binding.credential}))
  await waitFor(()=>frames.find(frame=>frame.type==='connected'))
  const wsText = '\tconst 颜色 = "💡";  \r\n    render(颜色);\r\n\t'
  for (const [requestId, text, expected] of [['first',wsText,'accepted'], ['repeat',wsText,'accepted'], ['changed',wsText.trimEnd(),'error']]) {
    socket.send(JSON.stringify({type:'message.send',requestId,id:'ws',text,replyToId:'http'}))
    assert.equal((await waitFor(()=>frames.find(frame=>frame.requestId===requestId))).type, expected)
  }
  const originals = {desktop:desktopText, http:httpText, ws:wsText}
  const rows = channels.core.rows('SELECT id,envelope FROM channel_message WHERE channel=? ORDER BY rowid',binding.channelId)
  assert.deepEqual(rows.map(row=>JSON.parse(row.envelope).id), Object.keys(originals))
  const eventIds = Object.fromEntries(rows.map(row=>[JSON.parse(row.envelope).id, row.id]))
  for (const {id,envelope} of rows) {
    const saved = JSON.parse(envelope), expected = originals[saved.id]
    const echo = await waitFor(()=>frames.find(f=>f.type==='output' && f.output.type==='message' && f.output.id===saved.id))
    assert.equal(echo.output.text, expected)
    assert.equal(saved.text, expected)
    for (const role of ['codex','deepseek']) {
      const observed = channels.core.eventFor(role,id)
      assert.equal(observed.text, expected)
      assert.equal(observed.replyToId, eventIds[saved.replyToId])
      const scene = channels.core.sceneFor(role,id)
      assert.equal(channels.core.expressionContext(role,scene).event.text, expected)
      const source = service.memory.database.get('SELECT body,hex(body) AS bytes FROM source WHERE owner=? AND id=?',
        service.owner(role), 'message:'+id)
      assert.equal(source.body, expected)
      assert.equal(source.bytes, Buffer.from(expected).toString('hex').toUpperCase())
    }
  }
})
