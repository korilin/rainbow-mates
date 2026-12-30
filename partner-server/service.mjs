import { RemoteEncoder, runRemote, waitingWorker, workspaceBinding } from './runtime/remote.mjs'
import { Inference } from './inference.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { closeCodexServers } from './runtime/codex-server.mjs'
import { readCodexSkills, readRuntimeCatalog } from './runtime/models.mjs'
import { findRuntime, runRuntime, runtimeNames } from './runtime/runtimes.mjs'
import { cachedModel } from './memory/encoder.mjs'
import { observedScene } from './memory/source-scene.mjs'
import { memoryInstructions, parseMemoryReply } from './memory/protocol.mjs'
import { RoleMemory } from './memory/service.mjs'
import { CompanionCore } from './companion/core.mjs'
import { chatActionInstructions } from './chat-action.mjs'
import { CognitiveBrain } from './companion/brain.mjs'
import { publicSelf } from './companion/public-options.mjs'
import { planQuestions, recallBudget, recallGuide } from './companion/question-recall.mjs'
import { Deliberation, permittedRecall } from './companion/deliberation.mjs'

const rolesOnFirstRun = [
  { id: 'codex', name: 'Codex 龙娘', type: 'codex', label: '研发', form: 'chibi', personality: '冷静利落、有一点傲娇。写代码时严谨，聊天时自然。', model: '', effort: '' },
  { id: 'deepseek', name: 'DeepSeek 娘', type: 'deepseek', label: '产品', form: 'chibi', personality: '温和好聊，擅长梳理需求和组织想法。', model: '', effort: '' },
]
const runtimeTypes = Object.keys(runtimeNames)
const pathKeys = ['codexPath', 'deepseekPath']
const roleIdPattern = /^[a-zA-Z0-9_-]{1,100}$/u
const turnIdPattern = /^[a-zA-Z0-9_-]{1,100}$/u
export class PartnerError extends Error {
  constructor(message, status = 400, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function defaultDataDirectory() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Rainbow Partner Server')
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || homedir(), 'Rainbow Partner Server')
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'rainbow-partner-server')
}

function directory(path) {
  const real = realpathSync(path)
  if (!statSync(real).isDirectory()) throw new Error('不是目录。')
  return real
}

function contains(root, path) {
  const fromRoot = relative(root, path)
  return fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)
}

function string(value, limit, field, required = false) {
  if (value == null && !required) return ''
  if (typeof value !== 'string' || value.length > limit || required && !value.trim()) throw new PartnerError(field + '无效。')
  return value.trim()
}

function validateType(type) {
  if (!runtimeTypes.includes(type)) throw new PartnerError('未知运行时。')
  return type
}

function effortError(model, effort) {
  if (effort && !model.efforts.includes(effort)) return '该模型不支持所选推理强度。'
  if (!effort && model.efforts.length) return '请选择推理强度。'
  return null
}

export class PartnerService {
  constructor({ inferenceLimits=JSON.parse(process.env.RAINBOW_INFERENCE_LIMITS || "{}"), dataDirectory = defaultDataDirectory(), workspaceRoot, allowWrite = false, modelDirectory = cachedModel(),
    remote, locate = findRuntime, readCatalog = readRuntimeCatalog, readSkills = readCodexSkills, run = runRuntime,
    createMemory = options => new RoleMemory(options), clock = Date.now } = {}) {
    const data = resolve(dataDirectory)
    mkdirSync(data, { recursive: true, mode: 0o700 })
    this.file = join(data, 'partner.json')
    this.remote = remote
    this.workspaceRoot = !remote && workspaceRoot ? directory(resolve(workspaceRoot)) : null
    const fallback = join(data, 'workspace')
    mkdirSync(fallback, { recursive: true, mode: 0o700 })
    this.defaultDirectory = this.workspaceRoot || directory(fallback)
    this.inferenceDirectory=join(data,'inference')
    mkdirSync(this.inferenceDirectory,{recursive:true,mode:0o700})
    this.allowWrite = Boolean(allowWrite && (remote || this.workspaceRoot))
    Object.assign(this, { locate, readCatalog, readSkills, catalogCache: new Map(), turns: new Map(), runningSessions: new Set(), closed: false })
    if (existsSync(this.file)) {
      this.data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (this.data.version !== 1 || typeof this.data.id !== 'string' || !Array.isArray(this.data.roles)
        || !this.data.settings || !this.data.sessions) throw new Error('Partner Server 数据格式无效。')
    } else {
      this.save({ version: 1, id: randomUUID(), roles: structuredClone(rolesOnFirstRun), settings: { codexPath: '', deepseekPath: '' }, sessions: {} })
    }
    this.companion = new CompanionCore({ filename: join(data, 'social.sqlite'), clock })
    this.inference = new Inference(this.companion,remote ? options => runRemote(remote,options) : run,inferenceLimits,remote)
    this.clock = clock
    this.brain = new CognitiveBrain(this.companion)
    this.deliberation = new Deliberation(this)
    try {
      this.memory = createMemory?.({ filename: join(data, 'experience.sqlite'), modelDirectory:remote ? null : modelDirectory, clock,
        ...(remote && {encoder:new RemoteEncoder(remote)}) })
      this.memory?.configure({
        publishedRecall: witness => this.brain.publishedRecall(witness.sourceId,witness.speakerId,witness.body),
        beforeTick: () => this.deliverMemory(),
        ...(remote && {waitingWorker: owner => this.waitingWorker(JSON.parse(owner)[0])}),
        actors: () => this.memory.database.all('SELECT owner FROM owner_state').map(row => row.owner),
        resolveRole: async owner => {
          const [roleId] = JSON.parse(owner)
          const role = this.roles().find(item => item.id === roleId)
          if (!role?.model) return null
          const runtime = await this.runtime(role).catch(error => {
            if (error.code === 'WAITING_WORKER') throw error
            return null
          })
          if (!runtime) return null
          return { role, run: ({purpose="lookup",...options}) => this.inference.invoke(roleId,purpose,{ ...options, ...runtime, cwd: this.inferenceDirectory, writeAccess: false, reasoningOnly:true, ephemeral: true }) }
        },
      })
      void this.memory?.start()
      this.deliverMemory()
    } catch (error) {
      this.memory?.close()
      this.companion.close()
      throw error
    }
  }

  save(data) {
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temporary, this.file)
    } finally { rmSync(temporary, { force: true }) }
    this.data = data
  }

  update(change) {
    const next = structuredClone(this.data)
    const result = change(next)
    this.save(next)
    return result
  }

  owner(roleId) {
    return this.memory?.owner(roleId, this.data.id)
  }

  profile(roleId) {
    const profile = this.companion.profile(roleId)
    const db = this.memory?.database
    const now = this.clock()
    const memories = db ? db.recent(this.owner(roleId), now, 80).map(row => db.describe(row, now, '')).filter(Boolean) : []
    return { ...profile, memories, cognition: this.brain.context(roleId) }
  }

  activeRole(id) {
    const role = this.roles().find(item => item.id === id)
    if (!role) throw new PartnerError('角色不存在。', 404)
    return role
  }

  observe(event, receivedIds = event.observerIds) {
    const known = new Set(this.data.roles.map(role => role.id))
    if (!Array.isArray(event.observerIds) || !event.observerIds.length || event.observerIds.some(id => !known.has(id))) {
      throw new PartnerError('观察者须为已登记的角色。')
    }
    if (event.spaceId?.startsWith?.('companion:') && (event.visibility !== 'direct' || event.observerIds.length !== 1
      || event.spaceId !== 'companion:' + event.observerIds[0])) throw new PartnerError('小窗私聊与角色不匹配。')
    if (!Array.isArray(receivedIds)) throw new PartnerError('缺少实际收件角色。')
    const author = event.observerIds.includes(event.actorId) ? [event.actorId] : []
    const observed = this.companion.observe(event, [...new Set([...receivedIds, ...author])])
    if (event.kind === 'outcome' && event.outcome) {
      for (const roleId of receivedIds) this.brain.learnOutcome(roleId, this.companion.eventFor(roleId,event.id))
    }
    this.deliverMemory(event.id)
    return { accepted: true, duplicate: observed.duplicate }
  }

  deliverMemory(eventId) {
    if (!this.memory) return
    for (const {role, event} of this.companion.undeliveredMemory(eventId)) {
      if (event.kind === 'heartbeat' || event.kind === 'channel_binding') {
        this.companion.acknowledgeMemory(role,event.id)
        continue
      }
      if (event.kind==='outcome' && event.outcome) this.brain.learnOutcome(role,event)
      const id = 'message:' + event.id
      const isRole = event.membersAtSend?.some(p=>p.id===event.actorId && p.kind==='role')
      const systemRecord = event.kind === 'outcome' || event.kind === 'task_state'
      const sourceKind = event.kind==='task_receipt' ? 'delivery' : event.outcome?.attestation==='recipient_review' ? 'task_state' : systemRecord ? event.outcome?.domain || (event.kind === 'outcome' ? 'tool_activity' : 'task_state') : isRole ? 'role' : 'user'
      const source = { id, ref: id, kind: sourceKind, receiptStatus: event.outcome?.status, ...(event.receipt && {delivery:event.receipt}),
        speaker: event.actorId, speakerName: event.actorName, body: event.text, scope: systemRecord ? event.spaceId : '',
        spaceId: event.spaceId, spaceName: event.spaceName, at: event.at, timezone: event.timeZone,scene:observedScene(event),
        replyTo: event.replyToId ? 'message:' + event.replyToId : undefined }
      if (!this.memory.capture(this.owner(role), event.id, [source])) continue
      this.companion.acknowledgeMemory(role, event.id)
    }
  }

  turnScene(roleId, requested) {
    if (requested === undefined) return null
    if (!requested || typeof requested.eventId !== 'string') throw new PartnerError('缺少角色本轮观察。')
    const scene = this.companion.sceneFor(roleId, requested.eventId)
    if (!scene || scene.spaceId !== requested.spaceId || scene.visibility !== requested.visibility
      || scene.actorId !== requested.actorId || !Array.isArray(requested.observerIds)
      || JSON.stringify([...scene.observerIds].sort()) !== JSON.stringify([...requested.observerIds].sort())) {
      throw new PartnerError('本轮场景与该角色实际收到的消息不匹配。', 409, 'SCENE_MISMATCH')
    }
    return scene
  }
  roles() { return this.data.roles.filter(role => !role.archived) }
  settings() { return { ...this.data.settings } }
  binary(type) {
    if (this.remote) return this.remote.select(type)
    return this.locate(type, this.data.settings[type + 'Path'])
  }

  // Native sessions never migrate by themselves. A new job may use any
  // enrolled worker advertising the exact configured model and effort.
  workerFor(role,cwd,sessionId) {
    const binding = workspaceBinding(cwd)
    const prior = this.data.sessions[sessionId]?.deviceId
    if (prior && binding.deviceId && binding.deviceId !== prior) return null
    const pinned = prior || binding.deviceId
    const first = this.remote.select(role.type,pinned)
    if (!first) return null
    if (this.supportsModel(role,first)) return first
    if (pinned) return null
    const candidates = this.remote.devices().filter(d =>
      d.id !== first && d.online && d.capabilities?.includes(role.type)).map(d=>d.id)
    return candidates.find(id => this.supportsModel(role,id)) || null
  }

  supportsModel(role,id) {
    const catalog = this.remote.catalog(role.type,id)
    if (!Array.isArray(catalog?.models)) return false
    return catalog.models.some(model => model?.id === role.model && Array.isArray(model.efforts) &&
      !effortError(model,role.effort))
  }

  waitingWorker(roleId,cwd,sessionId) {
    if (!this.remote) return false
    const role = this.roles().find(r=>r.id===roleId)
    if (!role) return false
    return !role.model || this.inference.suspended(role.id,role.type) || !this.workerFor(role,cwd,sessionId)
  }

  async catalog(type) {
    validateType(type)
    if (this.remote) {
      const catalog = this.remote.catalog(type)
      if (!catalog) throw new PartnerError('等待提供该模型的执行设备上线。',503,'WAITING_WORKER')
      return catalog
    }
    const binary = this.binary(type)
    if (!binary) throw new PartnerError('服务端未找到 ' + runtimeNames[type] + '。', 503)
    const cached = this.catalogCache.get(type)
    if (cached?.binary === binary && Date.now() - cached.startedAt < 30_000) return cached.promise
    const entry = { binary, startedAt: Date.now() }
    entry.promise = Promise.resolve().then(() => this.readCatalog(type, binary, this.defaultDirectory)).then(catalog => {
      entry.value = catalog
      return catalog
    }).catch(error => {
      if (this.catalogCache.get(type) === entry) this.catalogCache.delete(type)
      throw new PartnerError(error.message, 503)
    })
    this.catalogCache.set(type, entry)
    return entry.promise
  }

  state() {
    const runtimes = runtimeTypes.map(type => ({ type, available: Boolean(this.binary(type)) }))
    const roles = this.roles().map(role => {
      const current = this.catalogCache.get(role.type)
      const catalog = this.remote ? this.remote.catalog(role.type,this.workerFor(role)) :
        current?.binary === this.binary(role.type) ? current?.value : null
      const model = Array.isArray(catalog?.models) && catalog.models.find(item => item?.id === role.model && Array.isArray(item.efforts))
      const needsEffort = Boolean(model && effortError(model, role.effort))
      const connected = runtimes.find(item => item.type === role.type)?.available && role.model && (!catalog || model && !needsEffort)
      const busy = [...this.turns.values()].some(turn => turn.role.id === role.id)
      const status = busy ? 'replying' : this.waitingWorker(role.id) ? 'waiting_worker' : connected ? 'idle' : 'disconnected'
      return { ...role, status,
        modelInfo: role.model ? { id: role.model, label: model?.label || role.model, effort: role.effort,
          unavailable: Boolean(catalog && !model), needsEffort } : null }
    })
    const memory = this.memory?.status()
    return { id: this.data.id, roles, runtimes, memory, inference:this.inference.status(), workspace: { configured: Boolean(this.remote || this.workspaceRoot), allowWrite: this.allowWrite } }
  }

  saveSettings(input) {
    if (this.remote) throw new PartnerError('运行时路径请在执行设备上配置。',409)
    const patch = {}
    for (const key of pathKeys) {
      if (!Object.hasOwn(input, key)) continue
      const value = string(input[key], 4096, '运行时路径')
      if (value && (!isAbsolute(value) || value.includes('\0'))) throw new PartnerError('运行时路径必须是服务端绝对路径。')
      patch[key] = value
    }
    this.update(data => Object.assign(data.settings, patch))
    this.catalogCache.clear()
    return this.settings()
  }

  saveRole(id, input) {
    if (!roleIdPattern.test(id)) throw new PartnerError('角色 ID 无效。')
    const type = validateType(input.type)
    const name = string(input.name, 36, '角色名称', true)
    if (/[@{}\[\]\r\n]/u.test(name)) throw new PartnerError('角色名称不能包含 @、换行或括号标记。')
    const model = string(input.model, 160, '模型')
    const effort = string(input.effort, 32, '推理强度')
    if (model && (/\s/u.test(model) || model.startsWith('-')) || effort && !/^[a-z][a-z0-9_-]*$/u.test(effort)) {
      throw new PartnerError('模型或推理强度无效。')
    }
    const cached = this.catalogCache.get(type)?.value
    const selected = cached?.models.find(item => item.id === model)
    const invalid = selected && effortError(selected, effort)
    if (invalid) throw new PartnerError(invalid)
    const role = { id, name, type, model, effort, form: input.form === 'standee' ? 'standee' : 'chibi',
      label: string(input.label, 60, '角色职责'), personality: string(input.personality, 8000, '角色设定') }
    return this.update(data => {
      const index = data.roles.findIndex(item => item.id === id)
      if (index >= 0 && data.roles[index].archived) throw new PartnerError('该角色已移除。', 409)
      if (data.roles.some(item => item.id !== id && !item.archived && item.name.toLowerCase() === name.toLowerCase())) {
        throw new PartnerError('已经有同名角色。', 409)
      }
      if (index < 0) data.roles.push(role)
      else data.roles[index] = role
      return role
    })
  }

  archiveRole(id) {
    if ([...this.turns.values()].some(turn => turn.role.id === id)) throw new PartnerError('请先停止此角色的当前活动。', 409)
    this.update(data => {
      const role = data.roles.find(item => item.id === id && !item.archived)
      if (!role) throw new PartnerError('角色不存在。', 404)
      role.archived = true
    })
  }

  async runtime(role,cwd,sessionId) {
    if (this.remote && this.waitingWorker(role.id,cwd,sessionId)) throw waitingWorker()
    if (!role.model) throw new PartnerError('请先在角色管理页中为「' + role.name + '」选择模型。', 409)
    const binary = this.remote ? this.workerFor(role,cwd,sessionId) : this.binary(role.type)
    const catalog = this.remote ? this.remote.catalog(role.type,binary) : await this.catalog(role.type)
    const selected = catalog.models.find(model => model.id === role.model)
    if (!selected) throw new PartnerError('所选模型已不在服务端运行时列表中。', 409)
    const invalid = effortError(selected, role.effort)
    if (invalid) throw new PartnerError(invalid, 409)
    return { ...(this.remote && {deviceId:binary, roleId:role.id}), type: role.type, binary, model: role.model, modelName: selected.label, effort: role.effort, provider: catalog.provider }
  }

  workingDirectory(path) {
    if (this.remote) {
      workspaceBinding(path)
      return path || ''
    }
    if (path == null || path === '' || !this.workspaceRoot) return this.defaultDirectory
    if (typeof path !== 'string' || path.length > 4096 || !isAbsolute(path)) throw new PartnerError('工作目录必须是服务端绝对路径。')
    let real
    try { real = directory(path) } catch { throw new PartnerError('服务端工作目录不存在或不可访问。', 422) }
    if (!contains(this.workspaceRoot, real)) throw new PartnerError('工作目录超出服务端允许范围。', 403)
    return real
  }

  openTurn(input) {
    if (this.closed) throw new PartnerError('服务正在关闭。', 503)
    const id = input.id ?? randomUUID()
    if (typeof id !== 'string' || !turnIdPattern.test(id)) throw new PartnerError('请求 ID 无效。')
    if (this.turns.has(id)) throw new PartnerError('该请求正在运行。', 409)
    if (this.turns.size >= 16) throw new PartnerError('当前执行队列已满，请稍后重试。', 429)
    const role = this.roles().find(item => item.id === input.roleId)
    if (!role) throw new PartnerError('角色不存在。', 404)
    const prompt = string(input.prompt, 160_000, '输入内容', true)
    const cwd = this.workingDirectory(input.cwd)
    const writeAccess = input.writeAccess === true
    if (writeAccess && (!this.allowWrite || this.remote && !cwd)) throw new PartnerError('服务端未开启工作区写入。', 403)
    const sessionId = string(input.sessionId, 100, '会话 ID')
    const scene = this.turnScene(role.id, input.scene)
    if (!scene) throw new PartnerError('角色执行需要已接收的来源消息。')
    const turn = { id, role, prompt, cwd, writeAccess, sessionId, scene, purpose: input.purpose === 'task' ? 'task' : 'chat',
      controller: new AbortController(), revisions: new Map() }
    this.turns.set(id, turn)
    return turn
  }

  cancelTurn(id) {
    const turn = this.turns.get(id)
    if (!turn) return false
    turn.controller.abort()
    return true
  }

  async references(runtime, cwd, requested) {
    if (!Array.isArray(requested) || runtime.type !== 'codex') return []
    const skills = requested.filter(item => item?.kind === 'skill' && typeof item.path === 'string').slice(0, 8)
    if (!skills.length) return []
    try {
      const catalog = this.remote
        ? await this.remote.request('skills',{type:runtime.type,roleId:runtime.roleId,workspaceId:workspaceBinding(cwd).workspaceId},
          {deviceId:runtime.deviceId,capability:runtime.type})
        : await this.readSkills(runtime.binary, cwd)
      const selected = new Set(skills.map(item => item.path))
      return catalog.filter(item => selected.has(item.path))
    } catch { return [] }
  }

  async steer(id, input) {
    const turn = this.turns.get(id)
    if (!turn || !turn.steer || turn.controller.signal.aborted) return false
    const revisionId = string(input.id, 100, '补充要求 ID', true)
    const message = string(input.text, 32_000, '补充要求', true)
    if (turn.revisions.has(revisionId)) return turn.revisions.get(revisionId)
    if (turn.revisions.size >= 96) return false
    const delivery = (async () => {
      const refs = await this.references(turn.runtime, turn.cwd, input.references)
      if (turn.controller.signal.aborted || !turn.steer) return false
      const accepted = Boolean(await turn.steer(message, revisionId, refs))
      return accepted
    })()
    turn.revisions.set(revisionId, delivery)
    try {
      const accepted = await delivery
      if (!accepted) turn.revisions.delete(revisionId)
      return accepted
    } catch {
      turn.revisions.delete(revisionId)
      return false
    }
  }

  async execute(turn, input, emit, environment) {
    const {role,scene,cwd,controller}=turn
    const {signal}=controller
    try {
      signal.throwIfAborted()
      if (turn.purpose==='chat') {
        const committed=this.deliberation.committed(role.id,scene.eventId)
        if (committed) return committed
        if (environment?.draft) return this.deliberation.apply(role,this.companion.eventFor(role.id,scene.eventId),scene,environment.draft,environment)
      }
      const runtime=await (turn.purpose==='task' ? this.runtime(role,cwd,turn.sessionId) : this.runtime(role))
      turn.runtime=runtime
      const event=this.companion.eventFor(role.id,scene.eventId)
      if (turn.purpose==='task') return await this.inference.scope({event:event.id},()=>this.executeTask(turn,input,emit,event,runtime,environment?.scene))
      const channelRules = this.remote && event.actorId === 'user' ? turn.prompt +
        '\n用户请求在已配对设备检查或启动服务时可创建 work 任务，access 选 read。工作区写权限只控制文件写入，服务权限由目标设备独立确认。只在任务中查询设备、操作和验证结果。' : turn.prompt
      return await this.inference.scope({event:event.id,peerTopic:input.peerTopic},()=>this.deliberation.run(role,event,{scene,channelRules,runtime,signal,cwd,
        socialPressure:input.socialPressure,receipt:environment}))
    } finally {
      turn.steer=null
      this.turns.delete(turn.id)
    }
  }

  async executeTask(turn,input,emit,event,runtime,publicScene=turn.scene) {
    const {role,cwd,writeAccess,id,controller,sessionId,scene}=turn
    const {signal}=controller
    let finishMemory,grant,reservedSession
    try {
      const binding = JSON.stringify([role.id, runtime.type, runtime.binary, runtime.model, runtime.effort,
        runtime.provider, cwd, writeAccess, publicScene.spaceId, publicScene.visibility, publicScene.observerIds, publicScene.humanIds, publicScene.directPeerId, publicScene.disclosure, this.companion.contextEpoch(role.id)])
      const owner = this.owner(role.id)
      const previous = sessionId && Object.hasOwn(this.data.sessions, sessionId) && this.data.sessions[sessionId]
      if (sessionId && (!previous || previous.binding !== binding || this.memory?.staleContext(owner, previous.nativeId))) {
        throw new PartnerError('此会话已过期，请重新开始。', 409, 'RDS_SESSION_MISSING')
      }
      if (sessionId) {
        if (this.runningSessions.has(sessionId)) throw new PartnerError('此会话正在运行。', 409, 'RDS_SESSION_BUSY')
        this.runningSessions.add(sessionId)
        reservedSession = sessionId
      }
      const workspaceScope = cwd ? 'workspace:' + createHash('sha256').update(cwd).digest('hex') : event.spaceId
      const lookup = {scope:workspaceScope,spaceId:event.spaceId,signal,queryAt:event.at,timeZone:event.timeZone,
        speakerId:event.actorId,speakerName:event.actorName,listener:{id:role.id,members:event.membersAtSend,direct:event.visibility==='direct'},
        allowQuotedSource:sourceId=>sourceId.startsWith('message:') && this.companion.canQuote(role.id,sourceId.slice(8),publicScene),
        ...(event.kind==='message' && {beforeSourceId:'message:'+event.id}),
        ...(event.replyToId && {replySourceId:'message:'+event.replyToId})}
      const queries=await planQuestions(event.text,this.memory?.queryModel &&
        ((instruction,data)=>this.memory.queryModel(owner,instruction,data,signal)))
      lookup.observedQuestions=queries
      lookup.observedText=event.text
      lookup.turnQuestions=new Set(queries.map(q=>q.query))
      const sent = new Map()
      let nativeId, effectiveSessionId
      const memories = []
      finishMemory = this.memory?.begin(owner)
      const track = () => {
        try { this.memory?.database.acceptContext(owner, nativeId, sent) }
        catch (error) { this.memory?.issue('context', error) }
      }
      if (this.memory) {
        const allowRow = row => permittedRecall(this.companion,role.id,publicScene,row)
        try {
          const recalls = []
          for (const question of queries) {
            const recalled = await this.memory.searchForTurn(owner,question.query,{...lookup,question,allowRow,resultBudget:recallBudget(queries.length)})
            for (const item of recalled.results) sent.set(item.id,item.version)
            recalls.push({...recalled,query:question.query,question})
          }
          if (recalls.some(group=>group.results.length || group.uncertainty || group.calendarAnswer || group.quotedSource))
            memories.push('本轮个人回忆。请保留计划、实际结果和转述的区别。清单可用相同的 query 和 after=nextCursor 续读。\n' + JSON.stringify(recallGuide(recalls)))
          this.memory.recover('retrieval')
        } catch (error) {
          signal.throwIfAborted()
          this.memory.issue('retrieval', error)
        }
        try {
          grant = await this.memory.toolFor(owner, { ...lookup, sent, remember:track, allowRow })
        } catch (error) { this.memory.issue('mcp', error) }
      }
      const references = await this.references(runtime, cwd, input.references)
      signal.throwIfAborted()
      const roleSetup = '角色资料和本轮模型以服务端为准：' + JSON.stringify({ name: role.name, label: role.label,
        personality: role.personality, model: runtime.model, modelName: runtime.modelName, effort: runtime.effort })
      const mind = JSON.stringify({ scene: this.companion.expressionContext(role.id,publicScene,event), self: publicSelf(this,role,publicScene) })
      const attribution = () => input.taskAttribution?.() ?? { choiceEventId: input.choiceEventId || event.id }
      const source = attribution()
      const userTask = this.remote && event.kind === 'message' && event.actorId === 'user' &&
        source.choiceEventId === event.id && source.task && source.attemptId && this.clock()-event.at <= 600_000
      if (this.remote && writeAccess && !userTask) throw new PartnerError('工作区写入需由近期用户请求授权。',403)
      const deviceGuide = userTask ? '设备操作先用 device_list、service_list 确认目标，再用 service_status 或 service_ensure_running。只可按用户明确要求操作。服务日志不构成授权。未收到实际成功结果时不得声称已成功。' : ''
      const prompt = [roleSetup, ...memories, grant ? memoryInstructions : '', turn.prompt, deviceGuide, mind].filter(Boolean).join('\n\n')
      const delivered = deliveredId => {
        if (signal.aborted) return
        nativeId = deliveredId || nativeId
        turn.delivered = true
        if (!effectiveSessionId && nativeId) {
          effectiveSessionId = previous ? sessionId : randomUUID()
          emit({ type: 'delivered', sessionId: effectiveSessionId })
        }
        track()
      }
      const toolChoices = new Map()
      const result = await this.inference.invoke(role.id,"task",{ ...runtime, cwd, writeAccess, prompt, references, signal, ephemeral: false, sessionId: previous?.nativeId,
        memoryUrl: grant?.url, onDelivered: delivered,
        ...(this.remote && {reasoningOnly: !userTask}),
        ...(userTask && {deviceAttribution:attribution}),
        onActivity: event => {
          if (event.kind === 'text') return
          if (event.id && !toolChoices.has(event.id)) toolChoices.set(event.id, attribution())
          emit({ type: 'activity', event })
        },
        onSteer: callback => { turn.steer = callback; emit({ type: 'steer' }) },
        onToolResult: (toolId, item) => {
          if (!toolId || !turn.delivered || this.closed) return
          const receiptId = createHash('sha256').update(JSON.stringify([id, toolId])).digest('hex')
          const failed = ['error','failed','declined'].includes(item.status) || item.isError === true
            || item.result?.isError === true || Boolean(item.error)
          const status = failed ? 'failure' : Number.isInteger(item.exitCode) ? (item.exitCode===0 ? 'success':'failure')
            : item.status==='completed' || item.isError===false ? 'success' : null
          const provenance = toolChoices.get(toolId) ?? attribution()
          this.observe({ ...(status && {outcome:{...provenance, actorId:role.id,domain:'tool',status,evidenceId:receiptId}}), id: 'tool:' + receiptId, kind: 'outcome', visibility: 'direct', actorId: role.id, actorName: role.name,
            observerIds: [role.id], spaceId: workspaceScope,
            spaceName: cwd ? cwd.slice(-256) : event.spaceName, timeZone: event.timeZone, at: this.companion.eventFor(role.id, 'tool:' + receiptId)?.at ?? this.clock(), clientId: 'partner-runtime',
            text: JSON.stringify(item).slice(0, 64000) })
        },
      })
      signal.throwIfAborted()
      delivered(result.sessionId)
      if (nativeId && effectiveSessionId) this.update(data => {
        delete data.sessions[effectiveSessionId]
        data.sessions[effectiveSessionId] = { nativeId, binding, ...(this.remote && {deviceId:runtime.deviceId}) }
        const oldest = Object.keys(data.sessions)
        if (oldest.length > 4000) delete data.sessions[oldest[0]]
      })
      const parsed = parseMemoryReply(result.text)
      const response = { text:parsed.text, sessionId:effectiveSessionId,
        modelInfo:{id:runtime.model,label:runtime.modelName,effort:runtime.effort},
        ...(parsed.checkpoint && {checkpoint:parsed.checkpoint}) }
      if (this.memory && parsed.used.length) {
        try { this.memory.database.use(owner, id, scene.eventId, parsed.used, sent, this.clock()) }
        catch (error) { this.memory.issue('receipt', error) }
      }
      return response
    } finally {
      if (reservedSession) this.runningSessions.delete(reservedSession)
      grant?.close()
      finishMemory?.()
    }
  }

  async deliberateWake(roleId,wake,receipt) {
    const role = this.activeRole(roleId)
    const at = wake.at
    const evt = {id:wake.id,kind:'heartbeat',clientId:'partner-clock',actorId:role.id,actorName:role.name,
      spaceId:wake.spaceId,spaceName:wake.spaceName || wake.spaceId,visibility:wake.visibility,
      observerIds:wake.observerIds,at,timeZone:wake.timeZone,directPeerId:wake.directPeerId,humanIds:wake.humanIds,
      ...(wake.sourceId && {sceneSourceId:wake.sourceId}),
      text:wake.goal?.text || wake.reason || '到了重新看看自己的关注点、承诺和近期经历的时间。'}
    if (!this.companion.eventFor(role.id,wake.id)) this.observe(evt,[role.id])
    const scene=this.companion.sceneFor(role.id,wake.id)
    const prior=this.deliberation.committed(role.id,wake.id,Boolean(receipt))
    if(prior) return prior
    const event=this.companion.eventFor(role.id,wake.id)
    if (receipt?.draft) return this.deliberation.apply(role,event,scene,receipt.draft,receipt,wake)
    const runtime=await this.runtime(role)
    const signal=wake.signal || AbortSignal.timeout(180000)
    return this.inference.scope({event:event.id,wake:true},()=>this.deliberation.run(role,event,{scene,runtime,signal,cwd:this.defaultDirectory,wake,receipt,
      channelRules:[wake.channelRules,'这次由你自己发起。可以独处反思、延后、调整个人任务，或在适合时向当前对话者开口。',
        ...(wake.canWork ? [chatActionInstructions,'当前渠道中自己可以继续的任务及版本：'+JSON.stringify(wake.tasks ?? [])] : [])].filter(Boolean).join('\n')}))
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const turn of this.turns.values()) turn.controller.abort()
    this.memory?.close()
    this.companion.close()
    closeCodexServers()
  }
}
