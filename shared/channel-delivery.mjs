// A trusted adapter can register a scene it observed while disconnected for
// this specific original. The resulting proof covers that message and time.
export function recordedScene(config,{id,at}) {
  return {...config,observation:{id,at}}
}

// Safe to retain with an offline draft. This proof cannot authorize live channel operations.
export function deliveryBinding({channelId,channelVersion,actorId,authorProof}) {
  return {channelId,channelVersion,actorId,authorProof}
}

export function recordedDelivery(binding,message) {
  if (!binding?.channelId || !binding.channelVersion || !binding.actorId || !binding.authorProof)
    throw new Error('缺少发送时的渠道或作者证明。')
  if (message.channelVersion !== undefined && message.channelVersion !== binding.channelVersion ||
      message.from !== undefined && message.from.id !== binding.actorId)
    throw new Error('待发送消息与原先的渠道版本或作者不符。')
  return {channelId:binding.channelId,authorProof:binding.authorProof,message:{
    ...message,channelVersion:binding.channelVersion,from:{id:binding.actorId}
  }}
}

// Use a durable Storage belonging to the trusted adapter. Keep its API key outside the outbox.
export function channelOutbox(storage, serverId) {
  if (!serverId) throw new Error('缺少角色服务标识。')
  const prefix = 'rainbow-companion/' + encodeURIComponent(serverId) + '/outbox/'
  const keyFor = (envelope, id = envelope.message.id) => prefix + encodeURIComponent(envelope.channelId) + '/' + encodeURIComponent(id)
  const record = envelope => {
    const key = keyFor(envelope)
    const saved = storage.getItem(key)
    const value = JSON.stringify(envelope)
    if (saved !== null && saved !== value) throw new Error('相同消息 ID 已对应其他内容。')
    if (saved === null) storage.setItem(key, value)
  }
  const deliver = async (envelope, send) => {
    record(envelope)
    const result = await send(envelope)
    if (result?.accepted !== true || result.id !== envelope.message.id) throw new Error('未收到该消息的投递回执。')
    storage.removeItem(keyFor(envelope))
    return result
  }
  const replay = async send => {
    const pending = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key?.startsWith(prefix)) pending.push(JSON.parse(storage.getItem(key)))
    }
    let firstError
    const at = event => typeof event.message.at === 'string' ? Date.parse(event.message.at) : event.message.at
    const unsent = new Map(pending.map(envelope => [keyFor(envelope),envelope]))
    for (const item of pending.sort((a,b) => at(a)-at(b))) {
      // Storage ordering is implementation-defined. A cached quote may share its author's millisecond.
      const chain = []
      let envelope = item
      while (envelope && unsent.delete(keyFor(envelope))) {
        chain.push(envelope)
        const reference = envelope.message.replyToId
        envelope = reference && unsent.get(keyFor(envelope,reference))
      }
      for (const original of chain.reverse()) {
        try { await deliver(original,send) } catch (error) { firstError ||= error }
      }
    }
    if (firstError) throw firstError
  }
  return {record,deliver,replay}
}
