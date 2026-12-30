import { Attachments } from './attachments.mjs'
import { CloudDirectory } from './cloud-directory.mjs'
import { deliveryBinding, recordedDelivery, recordedScene } from '../shared/channel-delivery.mjs'
import { subscribeChannel } from '../shared/channel-connection.mjs'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { messageArtifacts, resolveAsset } from './content.mjs'
import { directedMembers, findMentions } from '../shared/mentions.mjs'
import { matchesInlineReference, referenceLimit, validReferenceOffsets } from '../shared/composer-references.mjs'
import { desktopMessageLimit, messageText as validateMessageText } from '../shared/message-text.mjs'
import { DEFAULT_THREAD_GROUP, DIRECT_THREAD_GROUP, isBuiltinThreadGroup } from '../shared/thread-groups.mjs'

const clean = (value, limit) => (typeof value === 'string' ? value.trim().slice(0, limit) : '')
const required = (value, limit, field) => {
  const text = clean(value, limit)
  if (!text) throw new Error('请填写' + field + '。')
  return text
}
const getThread = (state, id) => {
  const thread = state.threads.find((item) => item.id === id)
  if (!thread) throw new Error('这个会话已不存在。')
  return thread
}
const getRole = (state, id) => {
  const role = state.roles.find((item) => item.id === id)
  if (!role) throw new Error('这个角色已不存在。')
  return role
}

function getGroup(state, id) {
  const group = state.threadGroups.find((item) => item.id === id)
  if (!group) throw new Error('这个分组已不存在。')
  return group
}

function groupName(state, name, id) {
  const value = required(name, 40, '分组名')
  if (state.threadGroups.some((group) => group.id !== id && group.name.toLowerCase() === value.toLowerCase())) {
    throw new Error('已经有同名分组。')
  }
  return value
}

function threadFamily(state, root) {
  const children = new Map()
  for (const thread of state.threads) {
    if (!thread.parentId) continue
    const siblings = children.get(thread.parentId) || []
    siblings.push(thread)
    children.set(thread.parentId, siblings)
  }
  const family = new Set([root])
  for (const thread of family) {
    for (const child of children.get(thread.id) || []) family.add(child)
  }
  return [...family]
}

function retirementFor(state, threadId) {
  return state.roomRetirements?.find(job => job.spaceIds.includes(threadId))
}

function requireActiveRoom(state, threadId) {
  if (retirementFor(state, threadId)) throw new Error('会话待删除，正在等待角色服务确认。')
}

function removeFamily(state, rootId, spaceIds) {
  const parentId = getThread(state, rootId).parentId
  state.threads = state.threads.filter(thread => !spaceIds.includes(thread.id))
  if (spaceIds.includes(state.activeThreadId))
    state.activeThreadId = parentId ?? state.threads.find(thread => !thread.parentId)?.id ?? null
}

function touchThread(state, thread, at = Date.now()) {
  // Activity in the same millisecond still has a stable order.
  const activityAt = state.threads.reduce((latest, item) => Math.max(latest, (item.activityAt || 0) + 1), at)
  const byId = new Map(state.threads.map((item) => [item.id, item]))
  while (thread && thread.activityAt !== activityAt) {
    thread.activityAt = activityAt
    thread = byId.get(thread.parentId)
  }
}

function roster(state, ids) {
  if (!Array.isArray(ids)) return []
  const members = [...new Set(ids)].filter((id) => state.roles.some((role) => role.id === id && !role.partnerArchived))
  if (members.length > 128) throw new Error('角色服务每条观察最多支持 128 位成员。')
  return members
}

function roleView(role) {
  return { id: role.id, name: role.name, type: role.type, form: role.form }
}

function stamp(state, thread, message) {
  thread.messageSeq = (thread.messageSeq || 0) + 1
  message.seq = thread.messageSeq
  touchThread(state, thread, message.at)
}

const visibleMessage = (message) => !message.background || ['done', 'error'].includes(message.status)
const inFlight = (message) => message.status === 'queued' || message.status === 'running'

function messageTimeline(messages) {
  const timeline = messages.toSorted((a, b) => Number(inFlight(a)) - Number(inFlight(b)) || a.at - b.at)
  // Older records and errors can lack a sequence. Keep their time-based positions.
  const published = timeline.filter((message) => message.seq != null).sort((a, b) => a.seq - b.seq)
  let index = 0
  return timeline.map((message) => (message.seq == null ? message : published[index++]))
}

function publicMessage(message) {
  const artifacts = messageArtifacts(message)
  return {
    ...message,
    ...(artifacts.length ? { artifacts } : {}),
    ...(message.references && {
      references: message.references.map(({ excerpt, truncated, ...reference }) => reference)
    })
  }
}

const taskById = (thread, id) => thread.tasks?.find((task) => task.id === id)
export function mentionTargets(text, roles) {
  return [...new Set(findMentions(text, roles).map((mention) => mention.roleId))]
}

function referencedConversation(state, fromId, id) {
  if (!id.startsWith('conversation:')) return null
  const thread = state.threads.find((item) => item.id === id.slice('conversation:'.length) && item.id !== fromId)
  if (!thread) return null
  const excerpt = messageTimeline(
    thread.messages.filter((message) => message.text && (!message.author || message.status === 'done'))
  )
    .slice(-4)
    .map((message) => JSON.stringify({ author: message.author?.name || '用户', text: message.text.slice(0, 700) }))
    .join('\n')
  return {
    id,
    kind: 'conversation',
    name: thread.name,
    targetThreadId: thread.id,
    description: thread.description?.slice(0, 500),
    excerpt
  }
}

export class Conversations {
  constructor({ store, defaultDirectory, publish, activity, references, partner }) {
    Object.assign(this, { store, defaultDirectory, publish, activity, references, partner })
    this.directory = new CloudDirectory(this)
    this.attachments = new Attachments(store.attachmentRoot)
    this.subscriptions = new Map()
    this.bindingRequests = new Map()
    this.liveActivity = new Map()
    this.pendingSends = new Map()
    this.retirementRequests = new Map()
  }

  async refreshPartner(settings = this.store.value.settings, confirmed) {
    const request = {}
    this.partnerRequest = request
    if (!settings.partnerUrl || !settings.partnerApiKey) {
      this.stopAll()
      this.partnerState = null
      this.partnerError = ''
      this.publish?.(this.snapshot())
      return
    }
    try {
      const remote = confirmed || (await this.partner.state(settings))
      if (this.partnerRequest !== request) return
      if (settings.accountId) {
        await this.directory.pull()
        if (this.partnerRequest !== request) return
      }
      this.partnerState = remote
      this.partnerEndpoint = settings.partnerUrl
      this.partnerError = ''
      const current = this.store.value
      if (current.partnerServerId && current.partnerServerId !== remote.id) this.stopAll()
      const roles = [
        ...remote.roles.map(({ status, modelInfo, ...role }) => role),
        ...current.roles
          .filter((role) => !remote.roles.some((item) => item.id === role.id))
          .map((role) => ({ ...role, partnerArchived: true }))
      ]
      if (
        remote.id !== current.partnerServerId ||
        settings.partnerUrl !== current.partnerServerUrl ||
        JSON.stringify(roles) !== JSON.stringify(current.roles)
      ) {
        this.change((state) => {
          if (state.partnerServerId && state.partnerServerId !== remote.id) {
            for (const thread of state.threads) {
              if (retirementFor(state, thread.id)) continue
              thread.channelCursor = 0
              delete thread.deliveryBinding
              delete thread.channelVersion
              delete thread.channelConfig
              thread.messages = []
              thread.tasks = []
              thread.messageSeq = 0
              thread.readSeq = 0
            }
          }
          state.partnerServerId = remote.id
          state.partnerServerUrl = settings.partnerUrl
          state.roles = roles
        })
      } else this.publish?.(this.snapshot())
      const retirements = (this.store.value.roomRetirements || []).map(job =>
        this.confirmRetirement(job, remote.id, settings))
      await Promise.all(retirements)
      if (this.partnerRequest !== request) return
      const rooms = this.store.value.threads.filter(thread =>
        !retirementFor(this.store.value, thread.id) &&
        (thread.kind !== 'direct' || thread.roleIds.some(id => remote.roles.some(role => role.id === id))))
      const allowed = new Set(rooms.map(t => t.id))
      for (const [id, sub] of this.subscriptions) {
        const pending = retirementFor(this.store.value, id)
        if (sub.server !== remote.id || (!allowed.has(id) && !pending)) {
          sub.abort.abort()
          this.subscriptions.delete(id)
        }
      }
      const recorded = (this.store.value.outbox || []).filter(item => item.server === remote.id &&
        (item.historical || (item.binding && !retirementFor(this.store.value, item.threadId))))
      const results = await Promise.allSettled([
        this.replayRecorded(recorded, {server:remote.id,settings}),
        ...rooms.map(thread => this.connectThread(thread))
      ])
      const failed = results.find((row) => row.status === 'rejected')
      if (failed && this.partnerRequest === request) {
        this.partnerError = failed.reason.message
        this.publish?.(this.snapshot())
      }
    } catch (error) {
      if (this.partnerRequest !== request) return
      this.partnerState = null
      this.partnerError = error.message
      this.publish?.(this.snapshot())
      throw error
    }
  }

  change(operation) {
    const result = this.store.mutate(operation)
    this.publish?.(this.snapshot())
    return result
  }

  snapshot() {
    const { roles, threads, threadGroups, settings, activeThreadId } = this.store.value
    const runtimes = this.partnerState?.runtimes || []
    const roleDetails = roles
      .filter((role) => !role.partnerArchived)
      .map((role) => {
        const remote = this.partnerState?.roles.find((r) => r.id === role.id)
        return { ...role, status: remote?.status || 'disconnected', modelInfo: remote?.modelInfo }
      })
    const { partnerApiKey, ...publicSettings } = settings
    const connection = this.partner && {
      url: settings.partnerUrl || '',
      configured: Boolean(settings.partnerUrl && partnerApiKey),
      connected: Boolean(this.partnerState),
      inference: this.partnerState?.inference,
      devices: settings.accountId ? this.directory.devices : [],
      deviceId: settings.deviceId,
      error: this.partnerError || ''
    }
    return {
      roles: roleDetails,
      settings: publicSettings,
      partner: connection,
      deletionNotice: this.store.value.deletionNotice,
      activeThreadId,
      threadGroups,
      runtimes,
      defaultDirectory: this.defaultDirectory,
      computerAvailable: Boolean(this.computer?.available),
      memory: this.partnerState?.memory,
      threads: threads.map(({ sessions, channelConfig, deliveryBinding, channelServers, ...thread }) => ({
        ...thread,
        pendingDeletion: this.pendingDeletionText(thread.id),
        computerUse: thread.computerUse === true,
        unread: thread.messages.some(
          (message) => message.author && message.status === 'done' && (message.seq || 0) > (thread.readSeq || 0)
        ),
        messages: [
          ...messageTimeline(thread.messages.filter(visibleMessage)).map(publicMessage),
          ...(settings.accountId ? (this.store.value.outbox || []).filter(item => item.threadId === thread.id &&
            !item.historical && item.server === this.store.value.partnerServerId).map(item =>
              publicMessage({...item.user,status:'sending',accepted:item.accepted})) : [])
        ],
        busy: (thread.tasks || []).some((t) => ['running', 'queued'].includes(t.status)),
        tasks: (thread.tasks || []).map(({ sessions, ...task }) => task)
      }))
    }
  }

  workspaceDirectory(threadId) {
    return getThread(this.store.value, threadId).cwd || this.defaultDirectory
  }

  contentMessage(threadId, messageId) {
    const thread = getThread(this.store.value, threadId)
    const message = thread.messages.find((item) => item.id === messageId && visibleMessage(item))
    if (!message) throw new Error('这条消息已不存在。')
    const live = this.liveActivity.get(messageId)
    return { thread, message: live ? { ...message, activity: [...live.values()] } : message }
  }

  messageAsset(threadId, messageId, id) {
    const { thread, message } = this.contentMessage(threadId, messageId)
    const attachment = message.references?.find(item => item.kind === 'file' && item.blobId && item.id === id)
    if (attachment) return this.attachments.asset(attachment,this.store.value.settings,this.partner)
    return resolveAsset(thread, message, id, this.defaultDirectory)
  }

  dispatch(action, input = {}) {
    if (this.store.value.settings.accountId) {
      if (this.directory.handles(action)) return this.directory.edit(action,input)
      if (['inferencePolicy','pairCode','revokeDevice','service','syncDirectory'].includes(action)) return this.directory.command(action,input)
    }
    return this.dispatchLocal(action,input)
  }

  dispatchLocal(action, input = {}) {
    const { threadId, groupId } = input
    switch (action) {
      case 'dismissDeletionNotice':
        return this.change(state => { if (state.deletionNotice?.id === input.id) delete state.deletionNotice })
      case 'select':
        return this.change((state) => {
          getThread(state, threadId)
          state.activeThreadId = threadId
        })
      case 'direct':
        return this.openDirect(input)
      case 'markRead':
        this.change((state) => {
          const thread = getThread(state, threadId)
          const seq = Math.min(thread.messageSeq || 0, Number(input.seq) || 0)
          if (seq > (thread.readSeq || 0)) {
            thread.readSeq = seq
            if (state.settings.accountId) thread.readPending = true
          }
        })
        return this.directory.flushRead(threadId)
      case 'room':
        return this.createRoom(input)
      case 'threadId':
        return getThread(this.store.value, threadId).id
      case 'moveThread':
        return this.change((state) => {
          const thread = getThread(state, threadId)
          if (thread.parentId) throw new Error('回复线程会随所属会话移动。')
          const group = getGroup(state, groupId)
          if ((thread.kind === 'direct') !== (group.id === DIRECT_THREAD_GROUP))
            throw new Error('私聊会话保存在私聊分组，群聊会话请使用其他分组。')
          thread.groupId = group.id
          group.collapsed = false
        })
      case 'createThreadGroup':
        return this.change((state) => {
          state.threadGroups.push({ id: randomUUID(), name: groupName(state, input.name) })
        })
      case 'reorderThreadGroup':
        return this.change((state) => {
          const { targetGroupId, position } = input
          const group = getGroup(state, groupId)
          const target = getGroup(state, targetGroupId)
          if (isBuiltinThreadGroup(group.id) || isBuiltinThreadGroup(target.id))
            throw new Error('系统固定分组不可调整顺序。')
          if (position !== 'before' && position !== 'after') throw new Error('无效的分组排序位置。')
          if (group === target) return
          const groups = state.threadGroups
          groups.splice(groups.indexOf(group), 1)
          groups.splice(groups.indexOf(target) + (position === 'after' ? 1 : 0), 0, group)
        })
      case 'renameThreadGroup':
        return this.change((state) => {
          if (isBuiltinThreadGroup(groupId)) throw new Error('系统固定分组不可重命名。')
          getGroup(state, groupId).name = groupName(state, input.name, groupId)
        })
      case 'collapseThreadGroup':
        return this.change((state) => {
          getGroup(state, groupId).collapsed = input.collapsed === true
        })
      case 'deleteThreadGroup':
        return this.change((state) => {
          if (isBuiltinThreadGroup(groupId)) throw new Error('内置分组不可移除。')
          getGroup(state, groupId)
          const removed = state.threads.filter((thread) => thread.groupId === groupId)
          for (const thread of removed) thread.groupId = DEFAULT_THREAD_GROUP
          if (removed.length) getGroup(state, DEFAULT_THREAD_GROUP).collapsed = false
          state.threadGroups = state.threadGroups.filter((group) => group.id !== groupId)
        })
      case 'renameThread':
        requireActiveRoom(this.store.value,threadId)
        return this.configure(
          this.change((state) => {
            getThread(state, threadId).name = required(input.name, 60, '会话名')
          }),
          threadId
        )
      case 'deleteThread':
        return this.deleteThread(threadId)
      case 'reply':
        return this.openReply(input)
      case 'threadSettings':
        return this.configure(this.saveThread(input), threadId)
      case 'threadRoles':
        return this.configure(this.saveThreadRoles(input), threadId)
      case 'role':
        throw new Error('请在角色服务的管理页面修改角色。')
      case 'reviewTask':
        return this.reviewTask(threadId,input)
      case 'stopTask':
        return this.stopTask(threadId, input.taskId)
      case 'appearanceSettings': {
        if (input.theme !== 'light' && input.theme !== 'dark') throw new Error('请选择浅色或深色主题。')
        return this.change((state) => {
          state.settings.theme = input.theme
        })
      }
      case 'partnerRefresh':
        return this.refreshPartner()
      case 'send':
        return this.send(input)
      default:
        throw new Error('未知操作。')
    }
  }

  threadConfig(state, input) {
    const cwd = clean(input.cwd, 4096)
    if (cwd) {
      let isDir = false
      try {
        isDir = isAbsolute(cwd) && statSync(cwd).isDirectory()
      } catch {}
      if (!isDir) throw new Error('请选择存在的本地文件夹。')
    }
    return {
      name: required(input.name, 60, '会话名'),
      description: clean(input.description, 4000),
      cwd,
      workspaceId: clean(input.workspaceId,120),
      deviceId: clean(input.deviceId,120),
      writeAccess: Boolean((cwd || (input.workspaceId && input.deviceId)) && input.writeAccess === true),
      computerUse: input.computerUse === true,
      roleIds: roster(state, input.roleIds)
    }
  }

  openDirect({ roleId }) {
    return this.change((state) => {
      const role = getRole(state, roleId)
      if (role.partnerArchived) throw new Error('该角色已不在当前角色服务中。')
      // Serialized Store mutations make simultaneous clicks reuse the same pair.
      const directKey = JSON.stringify([state.localProfileId, role.id])
      let thread = state.threads.find((item) => item.kind === 'direct' && item.directKey === directKey)
      if (!thread) {
        thread = {
          id: randomUUID(),
          name: role.name,
          kind: 'direct',
          directKey,
          roleIds: [role.id],
          groupId: DIRECT_THREAD_GROUP,
          messages: [],
          tasks: [],
          messageSeq: 0,
          readSeq: 0,
          cwd: '',
          writeAccess: false,
          computerUse: false
        }
        state.threads.push(thread)
        touchThread(state, thread)
      }
      getGroup(state, DIRECT_THREAD_GROUP).collapsed = false
      state.activeThreadId = thread.id
      return thread.id
    })
  }

  createRoom(input) {
    return this.change((state) => {
      const group = getGroup(state, input.groupId ?? DEFAULT_THREAD_GROUP)
      if (group.id === DIRECT_THREAD_GROUP) throw new Error('私聊分组只能存放私聊会话。')
      const id = randomUUID()
      const config = this.threadConfig(state, input)
      const thread = { ...config, id, kind: 'chat', groupId: group.id, messages: [], tasks: [] }
      touchThread(state, thread)
      state.threads.push(thread)
      group.collapsed = false
      state.activeThreadId = id
      return id
    })
  }

  pendingDeletionText(threadId) {
    const job = retirementFor(this.store.value, threadId)
    if (!job) return
    const remaining = job.servers.filter(server => !server.confirmed)
    const offline = remaining.filter(server => server.id !== this.partnerState?.id)
    const next = offline.length ? '请连接 ' + offline.map(server => server.url || server.id).join('、') + ' 完成确认。' : ''
    return '此会话待删除，记录仍可查看。服务确认前仍可能产生消息或提醒。' + next +
      (remaining.find(server => server.error)?.error || '')
  }

  deleteThread(threadId) {
    const state = this.store.value
    const root = getThread(state, threadId)
    if (root.kind === 'direct') throw new Error('暂不支持删除私聊会话。')
    const family = threadFamily(state, root)
    const spaceIds = family.map(thread => thread.id)
    let job = retirementFor(state, threadId)
    if (job?.rootId !== threadId && spaceIds.some(id => retirementFor(state,id)))
      throw new Error('会话或其回复线程已在等待删除确认。')
    if (!job) {
      const servers = new Map()
      for (const thread of family) {
        for (const server of thread.channelServers || []) servers.set(server.id,server.url)
        if (thread.deliveryBinding && state.partnerServerId)
          servers.set(state.partnerServerId,state.partnerServerUrl)
      }
      for (const item of state.outbox || [])
        if (spaceIds.includes(item.threadId) && !servers.has(item.server))
          servers.set(item.server,item.server === state.partnerServerId ? state.partnerServerUrl : undefined)
      if (!servers.size) {
        return this.change(state => removeFamily(state,threadId,spaceIds))
      }
      job = {rootId:threadId,spaceIds,at:Date.now(),servers:[...servers].map(([id,url]) => ({id,url}))}
      this.change(state => { (state.roomRetirements ||= []).push(job) })
    }
    const settings = this.store.value.settings
    if (this.partnerState && settings.partnerUrl === this.partnerEndpoint) {
      const server = this.partnerState.id
      return Promise.resolve(this.confirmRetirement(job,server,settings)).then(async confirmed => {
        if (!confirmed) return
        const pending = (this.store.value.outbox || []).filter(item => item.server === server &&
          item.historical && spaceIds.includes(item.threadId))
        await this.replayRecorded(pending,{server,settings}).catch(error => {
          this.partnerError = error.message
          this.publish?.(this.snapshot())
        })
      })
    }
  }

  confirmRetirement(job, serverId, settings) {
    const target = job.servers.find(server => server.id === serverId)
    if (!target || target.confirmed) return
    const key = JSON.stringify([job.rootId, serverId])
    if (this.retirementRequests.has(key)) return this.retirementRequests.get(key)
    const process = this.retireRooms(job,serverId,settings).finally(() => this.retirementRequests.delete(key))
    this.retirementRequests.set(key,process)
    return process
  }

  async retireRooms(job,serverId,settings) {
    const {rootId,spaceIds,at} = job
    const clientId = 'rainbow-mates:' + this.store.value.localProfileId
    const persisted = state => state.roomRetirements.find(item => item.rootId === rootId && item.at === at)
    this.store.mutate(state => { persisted(state).servers.find(server => server.id === serverId).submitted = true })
    try {
      await this.partner.retireRooms({clientId,spaceIds,at,serverId},settings)
    } catch (error) {
      this.change(state => {
        const current = persisted(state)
        if (!current) return
        const server = current.servers.find(item => item.id === serverId)
        server.error = error.message
        if (error.code !== 'CHANNEL_HAS_ACTIVE_TASKS') return
        delete server.submitted
        server.error = '会话或回复线程有进行中的任务。请等待任务结束或停止任务后再删除。'
        if (!current.servers.some(item => item.submitted || item.confirmed)) {
          state.roomRetirements = state.roomRetirements.filter(item => item !== current)
          state.deletionNotice = {id:randomUUID(),text:'已保留「' + getThread(state,rootId).name + '」。' + server.error}
        } else {
          server.error = '该服务中的任务结束后，会自动重试关闭会话。'
        }
      })
      return
    }
    // The acknowledgement and any remaining historical observations share one durable write.
    this.change(state => {
      const current = persisted(state)
      if (!current) return
      current.servers.find(server => server.id === serverId).confirmed = true
      for (const item of state.outbox || [])
        if (item.server === serverId && spaceIds.includes(item.threadId)) item.historical = true
      if (state.outbox) state.outbox = state.outbox.filter(item => !(item.historical && item.accepted))
      if (current.servers.every(server => server.confirmed)) {
        const offline = state.outbox?.some(item => item.historical && spaceIds.includes(item.threadId))
        state.deletionNotice = {id:randomUUID(),text:'「' + getThread(state,rootId).name +
          '」已删除，角色服务已停止此处的讨论和提醒。成员的个人经历会保留。' +
          (offline ? '删除前的离线消息会按原收件人补录。' : '')}
        state.roomRetirements = state.roomRetirements.filter(item => item !== current)
        removeFamily(state,rootId,spaceIds)
      }
    })
    for (const id of spaceIds) {
      const sub = this.subscriptions.get(id)
      if (sub?.server === serverId) {
        sub.abort.abort()
        this.subscriptions.delete(id)
      }
    }
    return true
  }

  async replayRecorded(items,sub) {
    let firstError
    for (const item of items) {
      try { await this.flushMessage(item,sub) } catch (error) { firstError ||= error }
    }
    if (firstError) throw firstError
  }

  exportThread(threadId) {
    const state = this.store.value
    const root = getThread(state, threadId)
    let room = root
    while (room.parentId) room = getThread(state, room.parentId)
    const { id, name } = getGroup(state, room.groupId)
    return {
      format: 'rainbow-mates-conversation',
      version: 1,
      exportedAt: new Date().toISOString(),
      group: { id, name },
      threadId,
      conversations: threadFamily(state, root).map((thread) => ({
        id: thread.id,
        parentId: thread.parentId,
        name: thread.name,
        description: thread.description,
        kind: thread.kind,
        anchorMessageId: thread.anchorMessageId,
        anchor: thread.anchor,
        activityAt: thread.activityAt,
        members: thread.roleIds.map((id) => roleView(getRole(state, id))),
        messages: messageTimeline(
          thread.messages.filter((message) => visibleMessage(message) && !inFlight(message))
        ).map(({ background, ...message }) => publicMessage(message)),
        tasks: (thread.tasks || []).map(({ sessions, ...task }) => task)
      }))
    }
  }

  openReply({ threadId, messageId }) {
    return this.change((state) => {
      const parent = getThread(state, threadId)
      if (parent.kind === 'direct') throw new Error('请直接在私聊中回复。')
      const source = parent.messages.find((message) => message.id === messageId)
      if (!source?.text || (source.author && source.status !== 'done'))
        throw new Error('这条消息暂时无法开启回复线程。')
      const existing = state.threads.find(
        (thread) => thread.parentId === threadId && thread.anchorMessageId === messageId
      )
      if (existing) {
        state.activeThreadId = existing.id
        return existing.id
      }
      requireActiveRoom(state,threadId)
      const id = randomUUID()
      const name = source.text.replace(/\s+/g, ' ').slice(0, 36)
      const author = state.roles.find((role) => role.id === source.author?.id)
      const anchor = { name: author?.name || source.author?.name || '你', text: source.text }
      const { cwd, writeAccess, computerUse, roleIds } = parent
      const reply = {
        id,
        name,
        description: '',
        kind: 'reply',
        parentId: parent.id,
        anchorMessageId: messageId,
        anchor,
        anchorObserverIds: [...roleIds],
        deviceId: parent.deviceId, workspaceId: parent.workspaceId,
        cwd,
        writeAccess,
        computerUse,
        roleIds: [...roleIds],
        tasks: [],
        messages: []
      }
      touchThread(state, reply)
      state.threads.push(reply)
      state.activeThreadId = id
      return id
    })
  }

  saveThread(input) {
    requireActiveRoom(this.store.value,input.threadId)
    return this.change((state) => {
      const thread = getThread(state, input.threadId)
      const config = this.threadConfig(state, { ...thread, ...input })
      if (thread.kind === 'direct') config.roleIds = thread.roleIds
      Object.assign(thread, config)
    })
  }

  saveThreadRoles(input) {
    requireActiveRoom(this.store.value,input.threadId)
    return this.change((state) => {
      const thread = getThread(state, input.threadId)
      if (thread.kind === 'direct') throw new Error('私聊成员固定。')
      const next = roster(state, input.roleIds)
      thread.roleIds = next
    })
  }

  async configure(result, threadId) {
    if (this.partnerState) await this.connectThread(getThread(this.store.value, threadId))
    return result
  }

  async send({ threadId, text, clientMessageId, targetIds, audience, taskId, replyToId, referenceIds, inlineReferences = [] }) {
    const state = this.store.value
    requireActiveRoom(state,threadId)
    const thread = getThread(state, threadId)
    if (
      clientMessageId !== undefined &&
      (typeof clientMessageId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(clientMessageId))
    )
      throw new Error('消息标识无效。')
    const messageText = validateMessageText(text, desktopMessageLimit)
    const sent = clientMessageId && thread.messages.find((message) => !message.author && message.clientMessageId === clientMessageId)
    if (sent) {
      if (sent.text !== messageText) throw new Error('相同消息 ID 已对应其他内容。')
      return
    }
    const server = this.partnerState?.id || state.partnerServerId
    if (!server || !state.settings.partnerUrl || state.settings.partnerUrl !== state.partnerServerUrl)
      throw new Error('请先连接角色服务。')
    const existing = clientMessageId && state.outbox?.find((item) =>
      item.server === server && item.threadId === threadId && item.message.id === clientMessageId)
    if (existing) {
      if (existing.message.text !== messageText) throw new Error('相同消息 ID 已对应其他内容。')
      return this.sendPending(thread, existing)
    }
    const roles = thread.roleIds.map((id) => getRole(state, id))
    const user = {
      id: clientMessageId || randomUUID(),
      text: messageText,
      at: Date.now(),
      ...(clientMessageId && { clientMessageId })
    }
    if (
      !Array.isArray(inlineReferences) ||
      inlineReferences.length > referenceLimit ||
      (referenceIds !== undefined && !Array.isArray(referenceIds))
    )
      throw new Error('引用格式无效。')
    if (!validReferenceOffsets(messageText, inlineReferences)) throw new Error('正文中的引用已失效。')
    const selectedIds = [...new Set([...(referenceIds || []), ...inlineReferences.map((span) => span.id)])]
    if (selectedIds.length > referenceLimit) throw new Error('每条消息最多引用 8 项。')
    const catalogIds = selectedIds.filter((id) => typeof id !== 'string' || !id.startsWith('conversation:'))
    if (catalogIds.length && !this.references) throw new Error('引用不可用。')
    const selected = new Map((this.references?.resolve(threadId, catalogIds, Boolean(state.settings.accountId)) || []).map((item) => [item.id, item]))
    for (const id of selectedIds) {
      if (typeof id !== 'string' || !id.startsWith('conversation:')) continue
      if (!inlineReferences.some((span) => span.id === id && span.kind === 'conversation'))
        throw new Error('请选择正文中的会话引用。')
      const conversation = referencedConversation(state, threadId, id)
      if (!conversation) throw new Error('引用的会话已不存在。')
      selected.set(id, conversation)
    }
    let routingText = messageText
    for (const span of [...inlineReferences].reverse()) {
      if (!matchesInlineReference(messageText, span, selected.get(span.id))) throw new Error('正文中的引用已失效。')
      routingText = routingText.slice(0, span.start) + ' '.repeat(span.end - span.start) + routingText.slice(span.end)
    }
    const direct = directedMembers(routingText, roles)
    if (selected.size) user.references = selectedIds.map((id) => selected.get(id))
    if (inlineReferences.length)
      user.inlineReferences = inlineReferences.map(({ id, kind, symbol, start, end }) => ({
        id,
        kind,
        symbol,
        start,
        end
      }))
    if (replyToId) {
      const quoted = thread.messages.find(
        (item) => item.id === replyToId && item.text && (!item.author || item.status === 'done')
      )
      if (!quoted) throw new Error('引用的消息已不可用，请重新选择。')
      user.replyToId = quoted.id
    }
    if (taskId && !taskById(thread, taskId)) throw new Error('未找到这项任务。')
    if (taskId) user.taskId = taskId
    const mentioned = [...direct, ...roster(state, targetIds).filter((id) => thread.roleIds.includes(id))]
    if (mentioned.length) user.targetIds = [...new Set(mentioned)]
    if (thread.kind === 'direct') {
      if (roles.some((role) => role.partnerArchived)) throw new Error('私聊角色已不在当前角色服务中。')
      user.targetIds = thread.roleIds
    }
    if (state.settings.accountId && user.references) {
      user.references = await this.attachments.stage(user.references,state.settings)
      if (state.settings.partnerApiKey !== this.store.value.settings.partnerApiKey ||
        thread.revision !== getThread(this.store.value,threadId).revision)
        throw new Error('账号或会话已改变，请重新发送。')
    }
    const config = this.config(thread)
    const message = {
      id: user.id,
      channelVersion: thread.channelConfig === JSON.stringify(config) ? thread.channelVersion : undefined,
      timeZone: config.timeZone,
      text: user.text,
      at: user.at,
      mentionIds: user.targetIds || [],
      ...(audience && {audience}),
      replyToId: user.replyToId,
      references: user.references,
      inlineReferences: user.inlineReferences,
      taskId: user.taskId
    }
    const key = threadId + '/' + user.id
    const pending = { key, server, threadId, config, message, user,
      ...(message.channelVersion && {binding:thread.deliveryBinding}) }
    this.store.mutate((state) => {
      ;(state.outbox ||= []).push(pending)
    })
    if (state.settings.accountId) {
      this.publish?.(this.snapshot())
      if (!this.partnerState) return
    }
    return this.sendPending(thread, pending)
  }

  async sendPending(thread, pending) {
    if (pending.accepted) return
    if (!this.partnerState) throw new Error('连接中断。消息已保存在本机，恢复连接后会送达。')
    await this.connectThread(thread, pending)
  }

  config(thread) {
    const state=this.store.value, members=roster(state,thread.roleIds)
    const actorName=state.settings.profile?.name || '用户'
    return {
      clientId: 'rainbow-mates:' + this.store.value.localProfileId,
      spaceId: thread.id,
      spaceName: thread.name,
      members,
      memberNames:[...members.map(id=>({id,name:getRole(state,id).name})),{id:'user',name:actorName}],
      humanIds: ['user'],
      disclosure: 'public',
      acceptanceChecks: [],
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      visibility: thread.kind === 'direct' ? 'direct' : 'group',
      cwd: state.settings.accountId && !thread.workspaceId ? '' : thread.workspaceId ? 'device:' + thread.deviceId + ':' + thread.workspaceId : thread.cwd,
      writeAccess: thread.writeAccess,
      actorName,
      template: [
        '你通过 Rainbow Mates 收到这条消息。你可以表达观点、直接与其他同伴确认、保持沉默或调整自己的任务。',
        '提及表示明确告知。结合本人任务目标、收到的信息和当前状态决定是否回应及对象。独立目标新开任务，同一目标继续自己的已有任务。',
        thread.description
      ]
        .filter(Boolean)
        .join('\n')
    }
  }

  async connectThread(thread, target) {
    const sub = await this.bindThread(thread.id)
    if (target && target.server !== sub.server) throw new Error('消息属于其他角色服务。')
    let firstError
    for (const item of this.store.value.outbox || []) {
      if (item.server !== sub.server || item.threadId !== thread.id) continue
      try {
        await this.flushMessage(item, sub)
      } catch (error) {
        if (!target || target.key === item.key) firstError ||= error
      }
    }
    if (firstError) throw firstError
    return sub
  }

  async bindThread(threadId) {
    requireActiveRoom(this.store.value,threadId)
    if (!this.partnerState) throw new Error('请先连接角色服务。')
    const settings = { ...this.store.value.settings }
    const config = this.config(getThread(this.store.value, threadId))
    const fingerprint = JSON.stringify([this.partnerState.id, settings.partnerUrl, settings.partnerApiKey, config])
    let sub = this.subscriptions.get(threadId)
    if (sub?.fingerprint !== fingerprint) {
      sub?.abort.abort()
      // Finish any active registration before issuing the next one, even across stopAll().
      const previous = this.bindingRequests.get(threadId)
      sub = { fingerprint, config, settings, server: this.partnerState.id, abort: new AbortController() }
      this.subscriptions.set(threadId, sub)
      sub.ready = (async () => {
        if (previous) await previous.catch(() => {})
        sub.abort.signal.throwIfAborted()
        requireActiveRoom(this.store.value,threadId)
        const known = getThread(this.store.value,threadId).channelServers || []
        if (!known.some(server => server.id === sub.server && server.url === settings.partnerUrl)) {
          this.store.mutate(state => {
            const thread = getThread(state,threadId)
            thread.channelServers = [...known.filter(server => server.id !== sub.server), {id:sub.server,url:settings.partnerUrl}]
          })
        }
        sub.binding = await this.partner.bind(config, settings)
        sub.abort.signal.throwIfAborted()
        const thread = getThread(this.store.value, threadId)
        const key = JSON.stringify(config)
        if (thread.channelConfig !== key || thread.deliveryBinding?.authorProof !== sub.binding.authorProof) {
          this.store.mutate((state) => Object.assign(getThread(state, threadId), {
            channelConfig: key, channelVersion: sub.binding.channelVersion, deliveryBinding:deliveryBinding(sub.binding)
          }))
        }
        const queue = []
        let flush
        const commit = () => {
          clearTimeout(flush)
          flush = null
          if (sub.abort.signal.aborted) return
          try { this.receiveBatch(threadId,queue.splice(0)) }
          catch (error) {
            sub.abort.abort()
            this.subscriptions.delete(threadId)
            this.partnerError = error.message
            this.publish?.(this.snapshot())
          }
        }
        subscribeChannel({
          url: settings.partnerUrl,
          credential: sub.binding.credential,
          signal: sub.abort.signal,
          cursor: () => this.store.value.threads.find((t) => t.id === threadId)?.channelCursor || 0,
          apply: (output) => {
            queue.push(output)
            if (queue.length >= 250) commit()
            else flush ||= setTimeout(commit, 20)
          },
          issue: (error) => {
            this.partnerError = error.message
            this.publish?.(this.snapshot())
          }
        })
        return sub
      })().finally(() => {
        if (this.bindingRequests.get(threadId) === sub.ready) this.bindingRequests.delete(threadId)
      })
      this.bindingRequests.set(threadId, sub.ready)
    }
    try {
      return await sub.ready
    } catch (error) {
      const latest = this.subscriptions.get(threadId)
      if (latest && latest !== sub) return this.bindThread(threadId)
      if (latest === sub) this.subscriptions.delete(threadId)
      sub.abort.abort()
      throw error
    }
  }

  async flushMessage(pending, sub) {
    const { key, server } = pending
    if (sub.server !== server) throw new Error('消息属于其他角色服务。')
    const find = (state) => state.outbox?.find((item) => item.key === key && item.server === server)
    const queued = find(this.store.value)
    if (!queued || queued.accepted || (!queued.historical && retirementFor(this.store.value,queued.threadId))) return
    const sending = JSON.stringify([server, key])
    if (this.pendingSends.has(sending)) return this.pendingSends.get(sending)
    const send = (async () => {
      if (!queued.config) throw new Error('缺少发送时的渠道配置，无法确定收件人。')
      let binding = queued.binding
      if (!binding) {
        const registered = await this.partner.registerVersion(recordedScene(queued.config,queued.message),sub.settings)
        binding = deliveryBinding(registered)
        const entry = find(this.store.value)
        if (!entry) return
        if (entry.message.channelVersion && binding.channelVersion!==entry.message.channelVersion)
          throw new Error('待发送消息与已登记的渠道版本不符。')
        this.store.mutate(state=>{
          const item=find(state)
          item.binding=binding
          item.message.channelVersion=binding.channelVersion
        })
      }
      const current = find(this.store.value)
      if (!current || (!current.historical && retirementFor(this.store.value,current.threadId))) return
      for (const ref of queued.message.references || []) {
        if (ref.kind !== 'file' || !ref.blobId || current.uploaded?.includes(ref.blobId)) continue
        await this.attachments.upload(ref,sub.settings,this.partner)
        if (!find(this.store.value)) return
        this.store.mutate(state => { (find(state).uploaded ||= []).push(ref.blobId) })
      }
      const result = await this.partner.deliver(recordedDelivery(binding,queued.message),sub.settings)
      if (result?.accepted!==true || result.id!==queued.message.id) throw new Error('未收到该消息的投递回执。')
      // A live room also needs its visible output. A closed room only needs the observation receipt.
      if (find(this.store.value)) this.store.mutate(state => {
        const item = find(state)
        if (item.historical) state.outbox = state.outbox.filter(other => other !== item)
        else item.accepted = true
      })
    })().finally(() => this.pendingSends.delete(sending))
    this.pendingSends.set(sending, send)
    return send
  }

  receive(threadId, output) { this.receiveBatch(threadId,[output]) }

  receiveBatch(threadId, outputs) {
    if (!outputs.length || !this.store.value.threads.some((t) => t.id === threadId)) return
    this.change(state => {
      const thread = getThread(state, threadId)
      const byId = new Map(thread.messages.map(m => [m.id,m]))
      for (const output of outputs) {
        if (output.seq <= (thread.channelCursor || 0)) continue
        this.project(state,thread,byId,output)
        thread.channelCursor = output.seq
      }
    })
  }

  project(state,thread,byId,output) {
    const threadId = thread.id
    if (output.type === 'message' && !byId.has(output.id)) {
      const role = state.roles.find((r) => r.id === output.actorId)
      const pending = output.actorId === 'user' && state.outbox?.find((p) =>
        p.server === state.partnerServerId && p.threadId === threadId && p.message.id === output.id)
      const msg = {
        ...pending?.user,
        id: output.id,
        text: output.text,
        at: output.at,
        status: 'done',
        observerIds: output.observerIds,
        targetIds: output.mentionIds,
        replyToId: output.replyToId,
        ...(output.replyIntent && {replyIntent:output.replyIntent}),
        taskId: output.taskId,
        audience: output.audience,
        ...(output.references?.length && { references: pending?.user?.references || output.references.map(({path,...ref}) => ref) }),
        ...(output.inlineReferences?.length && { inlineReferences: output.inlineReferences }),
        ...(role ? { author: roleView(role) } : { clientMessageId: output.id })
      }
      thread.messages.push(msg)
      byId.set(msg.id,msg)
      if (pending) state.outbox = state.outbox.filter((item) => item !== pending)
      stamp(state, thread, msg)
      if (state.settings.accountId) thread.messageSeq = msg.seq = output.seq
    } else if (output.type === 'activity') {
      const task = thread.tasks?.find((t) => t.id === output.taskId)
      if (task) {
        task.activity ||= []
        const index = task.activity.findIndex((e) => e.id === output.event.id)
        if (index < 0) task.activity.push(output.event)
        else task.activity[index] = output.event
      }
    } else if (output.type === 'task') {
      const tasks = (thread.tasks ||= [])
      const index = tasks.findIndex((t) => t.id === output.task.id)
      if (index < 0) tasks.push(output.task)
      else tasks[index] = { ...tasks[index], ...output.task }
    } else if (output.type === 'recalling' || output.type === 'received') {
      const message = byId.get(output.messageId)
      if (message) {
        const pending = new Set(message.recallingRoleIds)
        if (output.type === 'recalling') pending.add(output.roleId)
        else pending.delete(output.roleId)
        message.recallingRoleIds = [...pending]
      }
    } else if (output.type === 'issue') {
      const message = byId.get(output.messageId)
      if (message) message.taskError = output.error
    }
  }

  async reviewTask(threadId,{taskId,version,attemptId,verdict}) {
    const { binding } = await this.connectThread(getThread(this.store.value, threadId))
    return this.partner.reviewTask(binding,{taskId,version,attemptId,verdict})
  }

  async stopTask(threadId, taskId) {
    const { binding } = await this.connectThread(getThread(this.store.value, threadId))
    return this.partner.stopTask(binding, taskId)
  }

  stopAll() {
    for (const sub of this.subscriptions.values()) sub.abort.abort()
    this.subscriptions.clear()
  }
}
