import { WebSocketServer } from 'ws'

// Browsers cannot set Authorization on a WebSocket. Authenticate in the first frame
// so credentials never enter a URL or reverse-proxy request log.
export function channelSockets(http, accounts) {
  const agents=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:8*1024*1024})
  agents.on('connection',ws=>{
    const timer=setTimeout(()=>ws.terminate(),7000)
    ws.on('error',()=>ws.terminate())
    ws.once('close',()=>clearTimeout(timer))
    ws.once('message',(raw,binary)=>{
      clearTimeout(timer)
      try {
        if(binary || raw.length>1024*1024)throw Error()
        const hello=JSON.parse(raw)
        if(hello.type!=='hello' || typeof hello.token!=='string')throw Error()
        const {account,value}=accounts.resolve(hello.token)
        account.fleet.auth(value,'agent')
        ws.once('close',accounts.hold(account))
        account.fleet.connect(ws,{...hello,token:value})
      }catch{ws.close(1008,'invalid agent registration')}
    })
  })
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false })
  http.on('upgrade', (req, socket, head) => {
    if(req.url==='/v3/agent' && accounts.primary.fleet && !req.headers.origin) {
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
    let channels, channel, credential, after
    const revoke=id=>{if(channel?.deviceId===id) ws.close(1008,'revoked')}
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
          const {account,value}=accounts.resolve(frame.credential)
          channels=account.channels
          credential=value
          const bound = channels.authenticate(credential)
          after = frame.after ?? 0
          channels.read(bound, after)
          ws.once('close',accounts.hold(account))
          channels.events.on('revoke',revoke)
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
      channels?.events.off('revoke',revoke)
      if (channel) channels.events.off(channel.id, publish)
    })
  })
  return () => {
    for(const ws of agents.clients)ws.terminate()
    agents.close()
    for (const ws of server.clients) ws.terminate()
    server.close()
  }
}
