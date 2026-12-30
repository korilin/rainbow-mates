// Apply each frame before advancing the cursor. Reconnect to the same channel and
// replay from the last successfully applied output after a transport interruption.
export function subscribeChannel({ url, credential, cursor, apply, issue, signal }) {
  let ws,
    retry,
    closed = false,
    delay = 250
  const connect = () => {
    if (closed) return
    ws = new WebSocket(new URL('/v2/connect', url).href.replace(/^http/u, 'ws'))
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'connect', credential, after: cursor() })))
    ws.addEventListener('message', (event) => {
      if (closed) return
      try {
        const frame = JSON.parse(event.data)
        if (frame.type === 'output' && frame.output.seq > cursor()) apply(frame.output)
        if (frame.type === 'error') throw new Error(frame.error)
        if (frame.type === 'connected') delay = 250
      } catch (error) {
        issue?.(error)
        ws.close()
      }
    })
    ws.addEventListener('error', () => ws.close())
    ws.addEventListener('close', () => {
      if (!closed) {
        retry = setTimeout(connect, delay)
        delay = Math.min(10000, delay * 2)
      }
    })
  }
  const close = () => {
    closed = true
    clearTimeout(retry)
    ws?.close()
    signal?.removeEventListener('abort', close)
  }
  if (!signal?.aborted) {
    signal?.addEventListener('abort', close, { once: true })
    connect()
  }
  return close
}
