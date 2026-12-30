import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DEFAULT_THREAD_GROUP, DIRECT_THREAD_GROUP } from '../shared/thread-groups.mjs'

export function seed() {
  return {
    version: 2,
    localProfileId: randomUUID(),
    settings: {},
    roomRetirements: [],
    threadGroups: [{ id: DIRECT_THREAD_GROUP, name: '私聊' }, { id: DEFAULT_THREAD_GROUP, name: '默认分组' }],
    roles: [
      { id: 'codex', name: 'Codex 龙娘', type: 'codex', label: '研发', form: 'chibi', personality: '冷静利落、有一点傲娇。写代码时严谨，聊天时自然。习惯先看证据再给结论。' },
      { id: 'deepseek', name: 'DeepSeek 娘', type: 'deepseek', label: '产品', form: 'chibi', personality: '温和好奇，擅长拆解需求和组织想法。乐于接梗，提出异议时具体清楚。' },
    ],
    threads: [
      { id: 'clubroom', name: '综合讨论', description: '用于日常交流和共同讨论问题。', kind: 'chat', roleIds: ['codex', 'deepseek'], groupId: DEFAULT_THREAD_GROUP, messages: [], tasks: [], cwd: '', writeAccess: false, channelCursor: 0, readSeq: 0, messageSeq: 0, activityAt: 0 },
      { id: 'ideas', name: '灵感收集站', description: '收集和讨论还在成形的想法。', kind: 'ideas', roleIds: ['deepseek', 'codex'], groupId: DEFAULT_THREAD_GROUP, messages: [], tasks: [], cwd: '', writeAccess: false, channelCursor: 0, readSeq: 0, messageSeq: 0, activityAt: 0 },
      { id: 'code', name: '代码工坊', description: '聊实现、协作写代码、交流验收结果。', kind: 'code', roleIds: ['codex', 'deepseek'], groupId: DEFAULT_THREAD_GROUP, messages: [], tasks: [], cwd: '', writeAccess: false, channelCursor: 0, readSeq: 0, messageSeq: 0, activityAt: 0 },
    ],
    activeThreadId: 'clubroom',
  }
}

export class Store {
  constructor(filename) {
    this.filename = filename
    this.value = existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : seed()
    if (this.value.version !== 2) throw new Error('本地会话数据版本不受支持。')
    if (!existsSync(filename)) this.save(this.value)
  }

  save(value) {
    mkdirSync(dirname(this.filename), { recursive: true })
    const temp = this.filename + '.' + randomUUID() + '.tmp'
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    renameSync(temp, this.filename)
    this.value = value
  }

  mutate(change) {
    const next = structuredClone(this.value)
    const result = change(next)
    this.save(next)
    return result
  }
}
