import { recordedDelivery } from '../../shared/channel-delivery.mjs'

async function responseFor(active, path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(path.startsWith('/v2/') ? path : '/v1' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + active.key,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([active.abort.signal, signal]) : active.abort.signal,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error'
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    const message = result?.error?.message || result?.error || result?.message
    const error = new Error(
      response.status === 401
        ? 'API key 无效。'
        : typeof message === 'string'
          ? message
          : '请求失败（HTTP ' + response.status + '）。'
    )
    error.code = result?.code
    throw error
  }
  return response
}

export async function request(active, path, options) {
  return (await responseFor(active, path, options)).json()
}

export async function bindPrivate(active, role, quiet = false) {
  return request(active, '/v2/channels', {
    method: 'POST',
    body: {
      clientId: 'companion-web',
      spaceId: 'private:' + role.id,
      spaceName: role.name + '的小窗',
      visibility: 'direct',
      members: [role.id],
      actorId: 'user',
      actorName: '用户',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      quiet,
      template: '你在自己的私聊小窗中听到了这句话。按你的意愿回答、倾听或调整工作。公开回复使用普通文本。'
    }
  })
}

export function privateMessage(binding, text) {
  return recordedDelivery(binding,{id:crypto.randomUUID(),text,at:Date.now(),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone})
}

export function sendRecorded(active,envelope) {
  return request(active,'/v2/channel-deliveries',{method:'POST',body:envelope})
}

export async function sendMessage(active, binding, message) {
  return request({ ...active, key: binding.credential }, '/v2/messages', { method: 'POST', body: message })
}
