import { recordedDelivery } from '../../shared/channel-delivery.mjs'

let sessionProof

async function responseFor(active, path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(path.startsWith('/v2/') ? path : '/v1' + path, {
    method,
    headers: {
      ...(active.key ? {Authorization: 'Bearer ' + active.key} : {'X-Rainbow-Web':sessionProof}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([active.abort.signal, signal]) : active.abort.signal,
    credentials: active.key ? 'omit' : 'same-origin',
    cache: 'no-store',
    redirect: 'error'
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    const message = result?.error?.message || result?.error || result?.message
    const error = new Error(
      response.status === 401
        ? '登录已失效，请重新登录 GitHub。'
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

export async function loggedIn() {
  const response=await fetch('/auth/session',{headers:{'X-Rainbow-Web':'1'},cache:'no-store'})
  const data=await response.json()
  if(!response.ok)throw Error(data.error||'无法检查登录状态。')
  sessionProof=data.proof
  const label=document.querySelector('.session span')
  if(label && data.login)label.textContent='@'+data.login
  return data.authenticated
}
export async function logout() {
  const response=await fetch('/auth/logout',{method:'POST',headers:{'X-Rainbow-Web':sessionProof}})
  if(!response.ok && response.status!==401) throw Error('退出登录失败。')
}
