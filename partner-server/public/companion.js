import { channelOutbox } from '/shared/channel-delivery.mjs'
import { subscribeChannel } from './channel-connection.mjs'
import { messageText } from './message-text.mjs'
import { bindPrivate, privateMessage, request, sendRecorded } from './partner-api.js'

const element = (id) => document.getElementById(id)
const login = element('login')
const chat = element('chat')
const picker = element('role-picker')
const compose = element('text')
const messages = element('messages')
const retry = element('retry')
const quiet = element('quiet')
const requestedRole = new URLSearchParams(location.search).get('role')
const announcement = element('notice')
let session
let view
let roles = []

function notice(message = '', error = false) {
  announcement.textContent = message
  announcement.dataset.kind = error ? 'error' : ''
}
function report(context, error) {
  if (view === context && !context.session.abort.signal.aborted) notice(error.message || '连接失败。', true)
}
function setBusy(context, busy) {
  if (view !== context) return
  picker.disabled = busy
  compose.disabled = busy || !context.binding
  element('send').hidden = busy
  retry.hidden = busy || !context.retry
}
function reset() {
  session?.abort.abort()
  session = undefined
  view = undefined
  roles = []
  login.hidden = false
  chat.hidden = true
  messages.replaceChildren()
  compose.value = ''
  element('api-key').value = ''
  element('portrait').removeAttribute('src')
  notice()
}
function renderHistory(context, rows) {
  if (view !== context) return
  const visible = rows.filter(
    (row) =>
      row.kind === 'message' &&
      row.spaceId === context.spaceId &&
      row.visibility === 'direct' &&
      (row.actorId === 'user' || row.actorId === context.role.id)
  )
  const byId=new Map(visible.map(row=>[row.id,row]))
  const ids = visible.map((row) => row.id).join('\n')
  if (ids === context.rendered) return
  const scrolledDown = messages.scrollTop + messages.clientHeight >= messages.scrollHeight - 40
  context.rendered = ids
  messages.replaceChildren(
    ...visible.map((row) => {
      const mine = row.actorId === 'user'
      const item = document.createElement('article')
      const header = document.createElement('small')
      const body = document.createElement('p')
      item.className = mine ? 'chat-message mine' : 'chat-message'
      header.textContent =
        (mine ? '你' : context.role.name) +
        ' · ' +
        new Date(row.at).toLocaleString('zh-CN', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        })
      body.textContent = row.text
      item.append(header)
      const quoted=byId.get(row.replyToId)
      if (quoted) {
        const quote=document.createElement('blockquote')
        quote.textContent=(quoted.actorId==='user'?'你':context.role.name)+'：'+quoted.text
        item.append(quote)
      }
      item.append(body)
      return item
    })
  )
  if (!visible.length) {
    const empty = document.createElement('p')
    empty.className = 'history-empty quiet'
    empty.textContent = '这里是你和' + context.role.name + '的私聊。'
    messages.append(empty)
  }
  if (scrolledDown) messages.scrollTop = messages.scrollHeight
}
async function connectView(context) {
  context.close?.()
  const attempt = ++context.attempt
  const binding = await bindPrivate(context.session, context.role, context.quiet)
  if (view !== context || attempt !== context.attempt) return
  context.binding = binding
  setBusy(context, false)
  context.close = subscribeChannel({
    url: location.origin,
    credential: binding.credential,
    signal: context.session.abort.signal,
    cursor: () => context.cursor,
    apply: (output) => {
      if (view !== context) return
      if (output.type === 'message') {
        context.rows.push({ ...output, kind: 'message', visibility: 'direct' })
        renderHistory(context, context.rows)
        notice()
      } else if (output.type === 'recalling') {
        notice(context.role.name + '正在核对先前收到的消息。')
      } else if (output.type === 'received' && !context.rows.some((row) => row.choiceEventId === output.observationId && row.actorId === output.roleId)) {
        notice(context.role.name + '听到了。')
      } else if (output.type === 'issue') notice(output.error, true)
      else if (output.type === 'task') notice(output.task.title + ' · ' + output.task.status)
      context.cursor = output.seq
    },
    issue: (error) => report(context, error)
  })
}
function selectRole(id) {
  const role = roles.find((item) => item.id === id)
  if (!role || !session) return
  view?.close?.()
  const spaceId = 'private:' + role.id
  const namespace = 'rainbow-companion/' + encodeURIComponent(session.id) + '/' + encodeURIComponent(role.id) + '/'
  const context = {
    role,
    spaceId,
    session,
    quietKey: namespace + 'quiet',
    cursor: 0,
    rows: [],
    attempt: 0,
    quiet: localStorage.getItem(namespace + 'quiet') === '1'
  }
  view = context
  picker.value = role.id
  document.title = role.name + ' · 同伴小窗'
  element('portrait').src =
    '/art/' +
    (role.type === 'codex' ? 'codex' : 'deepseek') +
    '-' +
    (role.form === 'standee' ? 'standee' : 'chibi') +
    '.png'
  element('portrait').alt = role.name
  quiet.setAttribute('aria-pressed', String(context.quiet))
  messages.replaceChildren()
  compose.value = ''
  setBusy(context, false)
  notice()
  void connectView(context).catch((error) => report(context, error))
}
async function connect(key) {
  if (!key) return
  reset()
  const active = { key, abort: new AbortController() }
  session = active
  notice('正在连接…')
  try {
    const state = await request(active, '/state')
    if (session !== active) return
    active.id = state.id
    active.outbox = channelOutbox(localStorage,state.id)
    await active.outbox.replay(envelope => sendRecorded(active,envelope))
    if (session !== active) return
    if (!state.roles?.length) throw new Error('角色服务中还没有角色。')
    roles = state.roles
    const selected = requestedRole ? roles.find((role) => role.id === requestedRole) : roles[0]
    if (!selected) throw new Error('此角色已不可用。')
    picker.replaceChildren(...roles.map((role) => new Option(role.name, role.id)))
    login.hidden = true
    chat.hidden = false
    selectRole(selected.id)
    compose.focus()
  } catch (error) {
    if (session === active) {
      reset()
      notice(error.message, true)
    }
  }
}
async function send(context, event) {
  if (context !== view || !context.binding) return
  context.retry = undefined
  setBusy(context, true)
  try {
    await context.session.outbox.deliver(event, envelope => sendRecorded(context.session,envelope))
    if (view === context) {
      compose.value = ''
      notice('已送达。')
    }
  } catch (error) {
    context.retry = event
    report(context, error)
  } finally {
    setBusy(context, false)
  }
}
element('login-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const key = element('api-key').value.trim()
  element('api-key').value = ''
  void connect(key)
})
element('composer').addEventListener('submit', (event) => {
  event.preventDefault()
  if (!view?.binding) return
  try {
    const text = messageText(compose.value, 16_000)
    void send(view, privateMessage(view.binding, text))
  } catch (error) {
    notice(error.message, true)
  }
})
compose.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    element('composer').requestSubmit()
  }
})
retry.addEventListener('click', () => {
  if (view?.retry) void send(view, view.retry)
})
async function reconnect() {
  const context=view
  if (!context) return
  try {
    await context.session.outbox.replay(envelope => sendRecorded(context.session,envelope))
    if (view===context) await connectView(context)
  } catch (error) { report(context,error) }
}
element('reload').addEventListener('click',reconnect)
element('disconnect').addEventListener('click', reset)
picker.addEventListener('change', () => selectRole(picker.value))
quiet.addEventListener('click', () => {
  if (!view) return
  view.quiet = !view.quiet
  localStorage.setItem(view.quietKey, view.quiet ? '1' : '0')
  quiet.setAttribute('aria-pressed', String(view.quiet))
  notice(view.quiet ? '已暂缓本小窗的主动消息。' : '本小窗已恢复接收主动消息。')
  void connectView(view).catch((error) => report(view, error))
})
element('layout').addEventListener('click', (event) => {
  const open = chat.classList.toggle('portrait-expanded')
  event.currentTarget.setAttribute('aria-pressed', String(open))
  event.currentTarget.textContent = open ? '收起立绘' : '展开立绘'
})
window.addEventListener('online',reconnect)
window.addEventListener('pagehide', reset)
window.addEventListener('message', (event) => {
  if (!window.opener || event.origin !== location.origin || event.source !== window.opener) return
  if (event.data?.type === 'companion-disconnect') reset()
  if (
    event.data?.type === 'companion-connect' &&
    event.data.roleId === requestedRole &&
    typeof event.data.key === 'string'
  ) {
    void connect(event.data.key)
  }
})
if (window.opener) window.opener.postMessage({ type: 'companion-ready', roleId: requestedRole }, location.origin)
