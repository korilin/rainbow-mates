import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { DEFAULT_THREAD_GROUP, DIRECT_THREAD_GROUP } from '../shared/thread-groups.mjs'

export function seed() {
  return {
    version: 3,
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

// A channel's projection, delivery cursor and outbox must become durable together.
// Compare serialized rows before writing so a new output never rewrites old messages.
export class Store {
  constructor(filename) {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
    if (filename !== ':memory:') this.attachmentRoot = join(realpathSync(dirname(filename)), 'attachments')
    this.db = new DatabaseSync(filename)
    if (filename !== ':memory:') chmodSync(filename, 0o600)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS projection (
        kind TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY (kind,owner,id)
      ) WITHOUT ROWID;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS device_login (
        id INTEGER PRIMARY KEY CHECK(id=1), endpoint TEXT NOT NULL, token TEXT NOT NULL
      );
    `)
    this.write = this.db.prepare('INSERT OR REPLACE INTO projection VALUES (?,?,?,?,?)')
    this.remove = this.db.prepare('DELETE FROM projection WHERE kind=? AND owner=? AND id=?')
    this.rows = new Map()
    const threads = new Map()
    for (const { kind, owner, id, position, data } of this.db.prepare(
      "SELECT * FROM projection ORDER BY CASE kind WHEN 'state' THEN 0 WHEN 'room' THEN 1 ELSE 2 END, position"
    ).iterate()) {
      const item = JSON.parse(data)
      this.rows.set(JSON.stringify([kind,owner,id]), {position,data})
      if (kind === 'state') this.value = { ...item, threads: [], outbox: [] }
      else if (kind === 'room') {
        const thread = { ...item, messages: [], tasks: [] }
        this.value.threads.push(thread)
        threads.set(id, thread)
      } else if (kind === 'outbox') this.value.outbox.push(item)
      else threads.get(owner)[kind].push(item)
    }
    if (!this.value) this.save(seed())
    if (this.value.version !== 3) throw new Error('本地会话数据版本不受支持。')
    const record = this.db.prepare('SELECT endpoint,token FROM device_login WHERE id=1').get()
    if (record && record.endpoint === this.value.settings.partnerUrl)
      this.value.settings.partnerApiKey = record.token
  }

  save(value) {
    const { threads, outbox, settings, ...meta } = value
    const next = new Map()
    const add = (kind, owner, id, position, item) => {
      const key = JSON.stringify([kind,owner,id])
      const data = JSON.stringify(item)
      const old = this.rows.get(key)
      if (old?.position !== position || old.data !== data)
        this.write.run(kind, owner, id, position, data)
      next.set(key, {position,data})
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const {partnerApiKey, ...plain} = settings
      if (partnerApiKey !== this.value?.settings.partnerApiKey || settings.partnerUrl !== this.value?.settings.partnerUrl) {
        if (!partnerApiKey) this.db.exec('DELETE FROM device_login')
        else this.db.prepare('INSERT OR REPLACE INTO device_login VALUES(1,?,?)').run(settings.partnerUrl || '',partnerApiKey)
      }
      add('state','','',0,{ ...meta, settings: plain })
      threads.forEach(({messages, tasks, ...room}, index) => {
        add('room','',room.id,index,room)
        messages.forEach((item,i) => add('messages',room.id,item.id,i,item))
        tasks?.forEach((item,i) => add('tasks',room.id,item.id,i,item))
      })
      outbox?.forEach((item,i) => add('outbox',item.server,item.key,i,item))
      for (const key of this.rows.keys()) if (!next.has(key)) this.remove.run(...JSON.parse(key))
      this.db.exec('COMMIT')
      this.rows = next
      this.value = value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  mutate(change) {
    const next = structuredClone(this.value)
    const result = change(next)
    this.save(next)
    return result
  }

  close() { this.db.close() }
}
