import { randomUUID } from 'node:crypto'
import { DEFAULT_THREAD_GROUP } from '../shared/thread-groups.mjs'

const groupActions = new Set(['createThreadGroup','reorderThreadGroup','renameThreadGroup','deleteThreadGroup'])
const roomActions = new Set(['room','direct','reply','moveThread','renameThread','threadSettings','threadRoles','deleteThread'])
const roomFields = ['id','name','kind','roleIds','groupId','description','parentId','anchorMessageId','anchor','anchorObserverIds',
  'deviceId','workspaceId','writeAccess']
const metadata = room => Object.fromEntries(roomFields.filter(k => room[k] !== undefined).map(k => [k,room[k]]))
const space = id => '/v3/spaces/' + encodeURIComponent(id)

export function applyDirectory(state, page, full) {
  if (page.accountId !== state.settings.accountId) throw new Error('设备与会话目录所属账号不一致。')
  const fresh = state.syncAccount !== page.accountId
  const current = new Map(fresh ? [] : state.threads.map(t => [t.id,t]))
  const rooms = full ? new Map() : new Map(current)
  if (fresh) {
    state.localProfileId = page.accountId
    state.syncAccount = page.accountId
    state.roomRetirements = []
    state.outbox = []
  }
  for (const remote of page.threads) {
    if (remote.deleted) {
      rooms.delete(remote.id)
      continue
    }
    const old = current.get(remote.id)
    const thread = {
      messages: [], tasks: [], activityAt: 0, channelCursor: 0, messageSeq: 0, ...old,
      ...metadata(remote), revision:remote.revision, readSeq:Math.max(remote.readSeq || 0, old?.readSeq || 0),
      deviceId: remote.deviceId || '', workspaceId: remote.workspaceId || '', cwd: old?.cwd || '',
      writeAccess: Boolean(remote.workspaceId && remote.writeAccess)
    }
    if (thread.kind === 'direct') thread.directKey = JSON.stringify([page.accountId,thread.roleIds[0]])
    if (thread.readSeq <= remote.readSeq) delete thread.readPending
    rooms.set(thread.id, thread)
  }
  state.threads = [...rooms.values()]
  for (const item of state.outbox || []) if (!rooms.has(item.threadId)) item.historical = true
  state.outbox = (state.outbox || []).filter(item => !item.historical || !item.accepted)
  const collapsed = new Map(state.threadGroups.map(g => [g.id,g.collapsed]))
  state.threadGroups = page.threadGroups.map(({id,name}) => ({id,name,collapsed:!!collapsed.get(id)}))
  state.groupsRevision = page.groupsRevision
  for (const thread of state.threads) if (!thread.parentId && !state.threadGroups.some(g => g.id === thread.groupId))
    thread.groupId = DEFAULT_THREAD_GROUP
  if (!rooms.has(state.activeThreadId)) state.activeThreadId = state.threads.find(t => !t.parentId)?.id ?? null
  state.syncSeq = page.seq
}

// Serialize directory updates without blocking durable chat output or offline sends.
export class CloudDirectory {
  constructor(app) {
    this.app = app
    this.queue = Promise.resolve()
    this.devices = []
  }
  serialize(callback) {
    const settings = this.app.store.value.settings
    const active = () => settings.partnerApiKey === this.app.store.value.settings.partnerApiKey
      && settings.partnerUrl === this.app.store.value.settings.partnerUrl
    const result = this.queue.then(() => {
      if (!active()) throw new Error('当前账号已切换。')
      return callback(settings,active)
    })
    this.queue = result.catch(() => {})
    return result
  }
  handles(action) { return groupActions.has(action) || roomActions.has(action) }

  pull() { return this.serialize((settings,active) => this.load(settings,active)) }

  async load(settings,active) {
    const {store,partner} = this.app
    const after = store.value.syncAccount === settings.accountId ? store.value.syncSeq || 0 : 0
    const page = await partner.json('/v3/sync?after=' + after, {settings})
    if (!active()) return false
    const changed = !after || page.seq !== after || page.threads.length > 0
    const affected = new Set(page.threads.map(t => t.id))
    if (changed) {
      store.mutate(state => applyDirectory(state,page,!after))
      for (const [id, sub] of this.app.subscriptions) {
        if (store.value.threads.some(t => t.id === id)) continue
        sub.abort.abort()
        this.app.subscriptions.delete(id)
      }
    }
    const devices = (page.devices || []).map(({id,name,kind,online,resources,capabilities}) => ({id,name,kind,online,resources,capabilities}))
    const updated = JSON.stringify(this.devices) !== JSON.stringify(devices)
    this.devices = devices
    if (changed || updated) this.app.publish?.(this.app.snapshot())
    if (this.app.partnerState) {
      for (const thread of store.value.threads) {
        if (thread.readPending) this.flushRead(thread.id)
        if (affected.has(thread.id) || !this.app.subscriptions.has(thread.id))
          this.app.connectThread(thread).catch(error => this.issue(error,active))
      }
    }
    return changed
  }

  issue(error,active) {
    if (!active()) return
    this.app.partnerError = error.message
    this.app.publish?.(this.app.snapshot())
  }

  flushRead(id) {
    const thread = this.app.store.value.threads.find(t => t.id === id)
    if (!thread?.readPending || !this.app.partnerState) return
    const settings = this.app.store.value.settings
    const seq = thread.readSeq
    if (this.sending?.has(id)) return
    ;(this.sending ||= new Set()).add(id)
    this.app.partner.json(space(id) + '/read', {settings,method:'POST',body:{seq}}).then(({readSeq}) => {
      if (settings.partnerApiKey !== this.app.store.value.settings.partnerApiKey) return
      this.app.change(state => {
        const row = state.threads.find(t => t.id === id)
        if (!row || row.readSeq > readSeq) return
        row.readSeq = readSeq
        delete row.readPending
      })
    }).catch(() => {
      // Pending position survives restart and is retried on the next successful pull.
    }).finally(() => this.sending.delete(id))
  }

  edit(action,input) {
    return this.serialize(async (settings,active) => {
      const {store,partner} = this.app
      const before = store.value
      if (!this.app.partnerState || before.syncAccount !== settings.accountId)
        throw new Error('请连接服务器后修改会话。')
      const draft = structuredClone(before)
      const request = (path,method,body) => partner.json(path,{settings,method,body})
      let selectId
      try {
        if (action === 'deleteThread') {
          const thread = draft.threads.find(t => t.id === input.threadId)
          if (!thread || thread.kind === 'direct') throw new Error('当前会话不可删除。')
          await request(space(thread.id),'DELETE',{expectedRevision:thread.revision})
        } else {
          // Reuse the same validation and identity rules on an isolated draft.
          const model = new this.app.constructor({store:{value:draft,mutate:f=>f(draft)}})
          const result = await model.dispatchLocal(action,input)
          if (groupActions.has(action)) {
            const threadGroups = draft.threadGroups.map(({id,name}) => ({id,name}))
            await request('/v3/groups','PUT',{threadGroups,expectedRevision:before.groupsRevision})
          } else {
            const id = result || input.threadId
            const thread = draft.threads.find(t => t.id === id)
            const old = before.threads.find(t => t.id === id)
            selectId = result
            if (!old || JSON.stringify(metadata(old)) !== JSON.stringify(metadata(thread))) {
              const saved = await request(space(id),'PUT',{thread:metadata(thread),expectedRevision:old?.revision || 0})
              if (selectId) selectId = saved.thread.id
            }
          }
        }
      } catch (error) {
        if (error.status === 409) await this.load(settings,active)
        throw error
      }
      await this.load(settings,active)
      if (active() && ['room','threadSettings','reply'].includes(action)) {
        const id = selectId || input.threadId
        const original = draft.threads.find(t => t.id === id)
        if (original) this.app.change(state => {
          const saved = state.threads.find(t => t.id === id)
          if (saved) saved.cwd = original.cwd
        })
      }
      if (active() && selectId) this.app.dispatchLocal('select',{threadId:selectId})
      return selectId
    })
  }

  async command(action,input) {
    const {partner} = this.app
    if(action==='inferencePolicy') {
      const state=await partner.json('/v3/inference',{method:'POST',body:{paused:input.paused}})
      await this.app.refreshPartner()
      return state
    }
    if (action === 'pairCode') return partner.json('/v3/pair-code',{method:'POST',body:{kind:input.kind}})
    if (action === 'revokeDevice') {
      await partner.json('/v3/devices/'+encodeURIComponent(input.id),{method:'DELETE'})
      return this.pull()
    }
    if (action === 'service') {
      const {deviceId,resourceId,action:method} = input
      if (!['status','ensure_running','logs'].includes(method)) throw new Error('服务操作不可用。')
      return partner.json('/v3/services',{method:'POST',timeout:60_000,body:{
        deviceId,resourceId,action:method,executionId:randomUUID()
      }})
    }
    if (action === 'syncDirectory') return this.pull()
    throw new Error('未知设备操作。')
  }
}
