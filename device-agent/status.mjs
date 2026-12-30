// This read-only loopback service is managed independently from the device connection.
import { createServer } from 'node:http'
import { freemem, totalmem, uptime } from 'node:os'
import { readConfig } from './config.mjs'

const {statusPort} = readConfig()
const server = createServer({requestTimeout:4000, headersTimeout:4000}, (req,res) => {
  if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + statusPort || !['/','/health'].includes(req.url)) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    'X-Rainbow-Service':'device-status','X-Content-Type-Options':'nosniff'})
  res.end(JSON.stringify({ok:true, uptimeSeconds:Math.round(uptime()), freeBytes:freemem(), totalBytes:totalmem(), at:Date.now()}))
})
server.listen(statusPort, '127.0.0.1', () => console.log(new Date().toISOString(), '设备状态页开始服务'))
process.on('SIGTERM', () => server.close(() => console.log(new Date().toISOString(), '设备状态页停止服务')))
