import { WebSocketServer } from 'ws'

// Browsers cannot set Authorization on a WebSocket. Authenticate in the first frame
// so credentials never enter a URL or reverse-proxy request log.
export function channelSockets(http, channels) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false })
  http.on('upgrade', (req, socket, head) => {
    if(req.url==='/v3/agent' && channels.fleet && !req.headers.origin) {
      const agents=channels.fleet.sockets
      return agents.handleUpgrade(req,socket,head,ws=>agents.emit('connection',ws))
    }
    if (req.url !== '/v2/connect') return socket.destroy()
    try {
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return socket.destroy()
    } catch {
      return socket.destroy()
    }
    server.handleUpgrade(req, socket, head, (ws) => server.emit('connection', ws))
  })
  server.on('connection', (ws) => {
    const timeout = setTimeout(() => ws.close(1008, 'auth required'), 5000)
    let channel, credential, after
    const revoke=id=>{if(channel?.deviceId===id) ws.close(1008,'revoked')}
    channels.events.on('revoke',revoke)
    const send = (frame) => {
      if (ws.readyState !== ws.OPEN) return false
      if (ws.bufferedAmount > 4 * 1024 * 1024) {
        ws.close(1013, 'reconnect')
        return false
      }
      ws.send(JSON.stringify(frame))
      return true
    }
    const publish = () => {
      if (!channel || ws.readyState !== ws.OPEN) return
      try {
        channels.authenticate(credential)
        const rows = channels.read(channel, after)
        for (const output of rows) {
          if (!send({ type: 'output', output })) return
          after = output.seq
        }
        if (rows.length === 150) setImmediate(publish)
      } catch {
        ws.close(1008, 'channel unavailable')
      }
    }
    ws.on('message', (bytes, binary) => {
      let requestId
      try {
        if (binary) throw new Error('请发送 JSON 文本帧。')
        const frame = JSON.parse(bytes.toString())
        requestId = frame.requestId
        if (!channel) {
          if (frame.type !== 'connect') throw new Error('需要先绑定渠道。')
          credential = frame.credential
          const bound = channels.authenticate(credential)
          after = frame.after ?? 0
          channels.read(bound, after)
          channel = bound
          clearTimeout(timeout)
          channels.events.on(channel.id, publish)
          send({ type: 'connected' })
          publish()
        } else {
          const bound = channels.authenticate(credential)
          if (frame.type !== 'message.send') throw new Error('未知渠道指令。')
          const accepted = channels.accept(bound, frame)
          send({ type: 'accepted', ...accepted, requestId })
        }
      } catch (error) {
        send({ type: 'error', error: error.message, ...(error.code && {code:error.code}), requestId })
        if (!channel || [401,403,410].includes(error.status)) ws.close(1008, 'invalid channel')
      }
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      clearTimeout(timeout)
      channels.events.off('revoke',revoke)
      if (channel) channels.events.off(channel.id, publish)
    })
  })
  return () => {
    for (const ws of server.clients) ws.terminate()
    server.close()
  }
}
