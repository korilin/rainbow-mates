import { hostname } from 'node:os'
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function partnerSettings(values, previous = {}) {
  if (
    typeof values.partnerUrl !== 'string' ||
    values.partnerUrl.length > 2048 ||
    (values.partnerApiKey !== undefined &&
      (typeof values.partnerApiKey !== 'string' || values.partnerApiKey.length > 512))
  ) {
    throw new Error('角色服务地址或 API key 无效。')
  }
  const address = values.partnerUrl.trim()
  if (!address) return { partnerUrl: '', partnerApiKey: '' }
  let url
  try {
    url = new URL(address)
  } catch {
    throw new Error('请输入完整的角色服务地址。')
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))
  ) {
    throw new Error('角色服务地址应为 HTTPS 根地址。本机服务可以使用 HTTP。')
  }
  const partnerUrl = url.origin
  const partnerApiKey =
    values.partnerApiKey?.trim() || (partnerUrl === previous.partnerUrl ? previous.partnerApiKey : '')
  if (!partnerApiKey || /[^\x21-\x7e]/u.test(partnerApiKey)) throw new Error('请输入角色服务的 API key。')
  return { partnerUrl, partnerApiKey }
}

export class PartnerClient {
  constructor(settings) {
    this.settings = settings
  }

  async request(path, { settings = this.settings(), signal, method = 'GET', body, timeout = 12_000 } = {}) {
    if (!settings.partnerUrl || (!settings.partnerApiKey && path !== '/v3/pair')) throw new Error('请先在设置中连接角色服务。')
    const binary = Buffer.isBuffer(body)
    const deadline = timeout && AbortSignal.timeout(timeout)
    const requestSignal = signal && deadline ? AbortSignal.any([signal, deadline]) : signal || deadline || undefined
    let response
    try {
      response = await fetch(settings.partnerUrl + path, {
        method,
        signal: requestSignal,
        redirect: 'error',
        headers: {
          ...(settings.partnerApiKey && {Authorization:'Bearer ' + settings.partnerApiKey}),
          ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' })
        },
        body: binary || body === undefined ? body : JSON.stringify(body)
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error('无法连接角色服务，请检查服务地址与运行状态。')
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      if (response.status === 401) throw Object.assign(new Error('角色服务拒绝访问，请检查配对码或重新配对。'),{status:401})
      const detail=payload?.error?.message || payload?.error || payload?.message
      const error = new Error(typeof detail==='string' ? detail : '角色服务请求失败（' + response.status + '）。')
      error.status = response.status
      if (typeof payload?.code === 'string') error.code = payload.code
      throw error
    }
    return response
  }

  async json(path,options) {
    const result = await this.request(path,options)
    return result.status === 204 ? null : result.json()
  }

  async pair(partnerUrl,code,name = hostname()) {
    const {partnerUrl:url} = partnerSettings({partnerUrl,partnerApiKey:'pair'})
    if (!url || !code?.trim()) throw new Error('请填写地址及配对码。')
    const result = await this.json('/v3/pair', {
      settings:{partnerUrl:url},method:'POST',body:{name:name.slice(0,60),code:code.trim(),kind:'client'}
    })
    if (!result?.deviceId || !result.accountId || !result.token) throw new Error('服务未返回设备凭证。')
    return {...partnerSettings({partnerUrl:url,partnerApiKey:result.token}),deviceId:result.deviceId,accountId:result.accountId}
  }

  async state(settings) {
    const data = await (await this.request('/v1/state', { settings })).json()
    if (!data?.id || !Array.isArray(data.roles) || !Array.isArray(data.runtimes))
      throw new Error('角色服务返回了不兼容的数据。')
    return data
  }

  async bind(config, settings = this.settings()) {
    return (await this.request('/v2/channels', { settings, method: 'POST', body: config })).json()
  }

  async retireRooms(input, settings = this.settings()) {
    const {retirements} = await (await this.request('/v2/channel-retirements', {
      settings, method:'POST', body:input
    })).json()
    if (!Array.isArray(retirements) || retirements.length !== input.spaceIds.length ||
        !input.spaceIds.every(id => retirements.some(receipt => receipt?.spaceId === id &&
          typeof receipt.channelId === 'string' && receipt.channelId.length && Number.isSafeInteger(receipt.retiredAt))))
      throw new Error('尚未收到全部会话的关闭回执。')
    return retirements
  }

  async registerVersion(config, settings = this.settings()) {
    return (await this.request('/v2/channel-versions', { settings, method: 'POST', body: config })).json()
  }

  async deliver(envelope, settings = this.settings()) {
    return (await this.request('/v2/channel-deliveries',{settings,method:'POST',body:envelope})).json()
  }

  async message(binding, body, settings = this.settings()) {
    return (
      await this.request('/v2/messages', {
        settings: { ...settings, partnerApiKey: binding.credential },
        method: 'POST',
        body
      })
    ).json()
  }

  async reviewTask(binding, review) {
    return (await this.request('/v2/tasks/review', {
      settings: { ...this.settings(), partnerApiKey: binding.credential },
      method: 'POST',
      body: review
    })).json()
  }

  async stopTask(binding, taskId) {
    return (
      await this.request('/v2/tasks/stop', {
        settings: { ...this.settings(), partnerApiKey: binding.credential },
        method: 'POST',
        body: { taskId }
      })
    ).json()
  }
}
