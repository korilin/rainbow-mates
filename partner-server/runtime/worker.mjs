// This module runs only on an enrolled execution device. No CLI path, MCP
// endpoint or filesystem root is accepted from a remote invocation.
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { cachedModel, Encoder, encoderVersion } from '../memory/encoder.mjs'
import { readCodexSkills, readRuntimeCatalog } from './models.mjs'
import { findRuntime, runRuntime } from './runtimes.mjs'
import { closeCodexServers } from './codex-server.mjs'

const running = new Map()
const encoders = new Map()
const runtimeTypes = ['codex', 'deepseek']
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,180}$/.test(value)
function binaryFor(config, type) {
  const path = config.runtimes?.[type]
  if (!runtimeTypes.includes(type) || typeof path !== 'string' || !isAbsolute(path)) return
  return findRuntime(type, path)
}

export async function workerCatalog(config) {
  const catalog = {}
  const cwd = join(config.dataDirectory, 'catalog')
  await mkdir(cwd, { recursive: true, mode: 0o700 })
  await Promise.all(runtimeTypes.map(async type => {
    const binary = binaryFor(config, type)
    if (!binary) return
    try {
      const result = await readRuntimeCatalog(type, binary, cwd)
      if (result.models.length) catalog[type] = result
    } catch {
      console.warn(type + ' 模型目录暂不可用，不发布该能力。')
    }
  }))
  return catalog
}

function encode(payload, config) {
  if (config.encoder !== true || payload.version !== encoderVersion) throw new Error('设备未启用匹配版本的记忆编码器。')
  const directory = config.modelDirectory || cachedModel()
  if (!encoders.has(directory)) encoders.set(directory, new Encoder(directory))
  return encoders.get(directory).encode(payload.texts, { split: payload.split === true, priority: payload.priority !== false })
    .then(result => ({ ...result, vectors: result.vectors.map(group =>
      group.map(vector => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64'))) }))
}

// A loopback port and capability are allocated per job. The agent forwards
// JSON-RPC objects, never arbitrary URLs, headers, or absolute host paths.
export async function openToolBridge({ memory, devices }, request, signal) {
  const routes = new Map()
  for (const [type, enabled] of [['memory',memory],['devices',devices]]) {
    if (enabled) routes.set('/' + randomBytes(32).toString('base64url'), type)
  }
  if (!routes.size) return { close() {} }
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    const end = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(body == null ? undefined : JSON.stringify(body))
    }
    try {
      const type = routes.get(req.url)
      if (!type || req.headers.origin || req.headers.host !== '127.0.0.1:' + server.address()?.port) return end(403)
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return end(405) }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return end(415)
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        if ((size += chunk.length) > 400_000) return end(413)
        chunks.push(chunk)
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return end(400)
      if (rpc.id === undefined) return end(202)
      signal.throwIfAborted()
      const response = await request(type, rpc)
      signal.throwIfAborted()
      return end(200, response)
    } catch { return end(502) }
  })
  server.listen(0,'127.0.0.1')
  await once(server, 'listening')
  const close = () => {
    signal.removeEventListener('abort', close)
    routes.clear()
    server.close()
    server.closeAllConnections()
  }
  if (signal.aborted) { close(); signal.throwIfAborted() }
  signal.addEventListener('abort', close, {once:true})
  const result = {close}
  for (const [route,type] of routes) result[type] = 'http://127.0.0.1:' + server.address().port + route
  return result
}

async function skills(binary, cwd, refs) {
  if (!Array.isArray(refs) || !refs.length) return []
  const approved = await readCodexSkills(binary, cwd)
  const paths = new Set(refs.slice(0,8).map(ref => ref.path))
  return approved.filter(ref => paths.has(ref.path))
}

export async function runWorkerJob(op, payload, { signal, request, send, resolveWorkspace, config }) {
  signal.throwIfAborted()
  if (op === 'encode') return encode(payload, config)
  const {jobId, roleId, type, workspaceId} = payload
  const binary = binaryFor(config, type)
  if (!binary || !identifier(roleId)) throw new Error('该执行节点没有授权对应运行时。')
  if (op === 'steer') {
    const job = running.get(jobId)
    if (!job?.steer || job.roleId !== roleId || job.type !== type || !identifier(payload.id)
      || typeof payload.text !== 'string' || payload.text.length > 32_000) return false
    const refs = type === 'codex' ? await skills(binary, job.cwd, payload.references) : []
    return job.steer(payload.text, payload.id, refs)
  }
  if (op === 'skills' && type === 'codex' && workspaceId) {
    return readCodexSkills(binary, await resolveWorkspace(workspaceId, false))
  }
  if (op !== 'run' || !identifier(jobId) || running.has(jobId) ||
      !['task','chat','lookup','extract','organize'].includes(payload.purpose)) throw new Error('无效的推理任务。')
  const task = payload.purpose === 'task'
  // A task without a granted workspace still has the narrow MCP device tools.
  const reasoningOnly = !task || !workspaceId || payload.reasoningOnly === true
  const writeAccess = !reasoningOnly && payload.writeAccess === true
  if (payload.writeAccess && !writeAccess || typeof payload.prompt !== 'string' ||
      !payload.prompt.trim() || Buffer.byteLength(payload.prompt) > 1_000_000 ||
      typeof payload.model !== 'string' || !/^[^\s-][^\s]{0,159}$/.test(payload.model) ||
      payload.effort && !/^[a-z][a-z0-9_-]{0,31}$/.test(payload.effort) ||
      payload.sessionId && (!task || !identifier(payload.sessionId))) throw new Error('无效的推理参数。')
  const job = {roleId,type}
  running.set(jobId, job)
  let bridge
  try {
    const cwd = job.cwd = await resolveWorkspace(reasoningOnly ? undefined : workspaceId, writeAccess)
    const references = !reasoningOnly && type === 'codex' ? await skills(binary,cwd,payload.references) : []
    signal.throwIfAborted()
    bridge = await openToolBridge({memory:payload.memory === true,devices:task && payload.devices === true}, request, signal)
    return await runRuntime({
      signal, type, binary, cwd, model:payload.model, effort:payload.effort || '', prompt:payload.prompt,
      ephemeral:!task, reasoningOnly, writeAccess, sessionId:payload.sessionId, references,
      timeoutMs: Math.min(900_000, Math.max(1000, Number(payload.timeoutMs) || 900_000)),
      memoryUrl:bridge.memory, computerUrl:bridge.devices,
      ...(task && {
        onDelivered: id => send('delivered', id),
        onActivity: item => send('activity', item),
        onToolResult: (id, item) => {
          const limited = JSON.stringify(item).length > 64_000
            ? {status:item.status, exitCode:item.exitCode, isError:item.isError, truncated:true} : item
          send('toolResult', {id, item:limited})
        },
        onSteer: fn => { job.steer = fn; send('steer', true) },
      }),
    })
  } finally {
    bridge?.close()
    running.delete(jobId)
  }
}

export function closeWorker() {
  for (const encoder of encoders.values()) encoder.close()
  encoders.clear()
  closeCodexServers()
  running.clear()
}
