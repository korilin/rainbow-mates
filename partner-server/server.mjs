import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PartnerError } from './service.mjs'
import { Accounts } from './accounts.mjs'
import { githubAuth } from './github.mjs'
import { channelSockets } from './channel-socket.mjs'
import { exportBackup } from './backup.mjs'

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/channel-connection.mjs', ['../../shared/channel-connection.mjs', 'text/javascript; charset=utf-8']],
  ['/shared/channel-delivery.mjs', ['../../shared/channel-delivery.mjs', 'text/javascript; charset=utf-8']],
  ['/message-text.mjs', ['../../shared/message-text.mjs', 'text/javascript; charset=utf-8']],
  ['/admin.js', ['admin.js', 'text/javascript; charset=utf-8']],
  ['/admin.css', ['admin.css', 'text/css; charset=utf-8']],
  ['/companion', ['companion.html', 'text/html; charset=utf-8']],
  ...['companion', 'companion-profile', 'partner-api'].map(name => ['/' + name + '.js', [name + '.js', 'text/javascript; charset=utf-8']]),
  ...['codex-chibi.png', 'codex-standee.png', 'deepseek-chibi.png', 'deepseek-standee.png', 'NOTICE.md'].map(name =>
    ['/art/' + name, ['../../public/art/' + name, name.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8']]),
])
const maxBodyBytes = 1024 * 1024
const digest = value => createHash('sha256').update(value).digest()
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', ...headers })
  response.end(JSON.stringify(value))
}

async function input(request) {
  if (Number(request.headers['content-length']) > maxBodyBytes) {
    request.resume()
    throw new PartnerError('请求内容过大。', 413)
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    request.resume()
    throw new PartnerError('请求需要使用 JSON。', 415)
  }
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBodyBytes) {
      request.resume()
      throw new PartnerError('请求内容过大。', 413)
    }
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Report invalid payloads without echoing content. */ }
  throw new PartnerError('请求 JSON 格式无效。')
}

export function createPartnerServer({ apiKey, serviceOptions, service, github={}, cloud=false } = {}) {
  if (typeof apiKey !== 'string' || !apiKey || apiKey.length > 512 || /[^\x21-\x7e]/u.test(apiKey)) {
    throw new Error('请设置有效的 PARTNER_API_KEY。')
  }
  const accounts=new Accounts({apiKey,serviceOptions,service,cloud,ownerId:github.ownerId})
  const auth=githubAuth(github,accounts)
  const expected = digest('Bearer ' + apiKey)
  const http = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      const { method, url } = request
      const { pathname: path, searchParams } = new URL(url, 'http://localhost')
      if(path.startsWith('/auth/')) return await auth.route(request,response,path,searchParams,input,json)
      const web=auth.identity(request)
      const raw=(request.headers.authorization || '').replace(/^Bearer /u,'')
      const {account,value:bearer}=web ? {account:accounts.get(web.githubId),value:''} : accounts.resolve(raw)
      const {service,channels,fleet,directory}=account
      const release=accounts.hold(account)
      try {
        const bind=result=>{
          if(web && result.credential) {
            const parts=channels.verifyScope(result.credential,'session')
            result.credential=channels.signedScope(['session',...parts,null,web.sessionId])
            channels.webSessionActive=auth.active
          }
          return {...result,credential:result.credential && account.wrap(result.credential)}
        }
        const admin=web || !request.headers["x-rainbow-ingress"] && timingSafeEqual(digest(request.headers.authorization || ''), expected)
        if(fleet && path.startsWith('/v3/')) {
          const device=fleet.auth(bearer,'client')
          const file=/^\/v3\/files\/([a-f0-9]{64})$/.exec(path)
          if(file && method==='PUT') return json(response,200,await channels.files.upload(request,device,file[1]))
          if(file && method==='GET') return await channels.files.download(file[1],response)
          const body=method==='GET'||!request.headers['content-length']&&!request.headers['transfer-encoding']||request.headers['content-length']==='0'?{}:await input(request)
          if(device) fleet.auth(bearer,'client')
          return json(response,200,await directory.route(method,path,searchParams,body,device))
        }
        const asset = staticFiles.get(path)
        if ((method === 'GET' || method === 'HEAD') && asset) {
          const [file, type] = asset
          const data = await readFile(new URL('./public/' + file, import.meta.url))
          response.writeHead(200, { ...securityHeaders, 'Content-Type': type, 'Content-Length': data.length })
          response.end(method === 'HEAD' ? undefined : data)
          return
        }
        if (method === 'GET' && path === '/health') return json(response, 200, { ok: true })
        const registration = path === '/v2/channels' || path === '/v2/channel-versions' || path === '/v2/channel-deliveries' || path === '/v2/channel-retirements'
        if (path.startsWith('/v2/') && !registration) {
          const channel = channels.authenticate(bearer)
          if (method==='POST' && path==='/v2/messages') return json(response,202,channels.accept(channel,await input(request)))
          if (method==='GET' && path==='/v2/outputs') return json(response,200,{outputs:channels.read(channel,Number(searchParams.get('after')||0))})
          if (method==='POST' && (path==='/v2/tasks/review' || path==='/v2/tasks/stop')) {
            const command = await input(request)
            const current = channels.currentActor(channel.id,channel.actorId,channel.actorName,channel.registration)
            return json(response,200,path==='/v2/tasks/review' ? channels.reviewTask(current,command) : channels.stop(current,command.taskId))
          }
          return json(response,404,{error:'接口不存在。'})
        }
        if (!path.startsWith('/v1/') && !registration) return json(response, 404, { error: '接口不存在。' })
        if(fleet && !admin) {
          const device=fleet.auth(bearer,'client')
          if(method==='GET' && path==='/v1/state') return json(response,200,service.state())
          if(method!=='POST'||!registration) return json(response,403,{error:'仅限管理员。'})
          const body=await input(request)
          fleet.auth(bearer,'client')
          if(path==='/v2/channels') return json(response,200,bind(directory.bind(body,device)))
          if(path==='/v2/channel-deliveries') return json(response,202,channels.deliver(body))
          if(path==='/v2/channel-versions') {
            const room=directory.get(body.spaceId)
            if(!room) throw new PartnerError('会话不存在。',404)
            return json(response,200,bind(channels.binding({...body,clientId:directory.clientId,actorId:'user',humanIds:['user'],
              writeAccess:false,acceptanceChecks:[],cwd:'',disclosure:'public'},{activate:false})))
          }
          return json(response,403,{error:'请通过会话目录管理房间。'})
        }
        if (!admin) {
          request.resume()
          return json(response, 401, { error: 'API key 无效。' }, { 'WWW-Authenticate': 'Bearer' })
        }
        if (method === 'POST' && path === '/v2/channels') return json(response,200,bind(channels.binding(await input(request))))
        if (method === 'POST' && path === '/v2/channel-retirements') return json(response,200,channels.retire(await input(request)))
        if (method === 'POST' && path === '/v2/channel-deliveries')
          return json(response,202,channels.deliver(await input(request)))
        if (method === 'POST' && path === '/v2/channel-versions')
          return json(response,200,bind(channels.binding(await input(request), { activate: false })))
        if (method === 'POST' && path === '/v1/memory/resume') {
          const {roleId}=await input(request)
          if (!service.memory || !service.roles().some(role=>role.id===roleId)) throw new PartnerError('角色或记忆服务不存在。',404)
          service.memory.resume(service.owner(roleId))
          return json(response,200,service.memory.status())
        }
        if (method === 'POST' && path === '/v1/inference/resume') {
          const status=service.inference.resume((await input(request)).provider)
          return json(response,200,status)
        }
        if (method === 'GET' && path === '/v1/state') return json(response, 200, service.state())
        if (method === 'GET' && path === '/v1/roles') return json(response, 200, { roles: service.state().roles })
        if (method === 'POST' && path === '/v1/roles') return json(response, 201, service.saveRole(randomUUID(), await input(request)))
        if (method === 'GET' && path === '/v1/settings') return json(response, 200, service.settings())
        if (method === 'PATCH' && path === '/v1/settings') return json(response, 200, service.saveSettings(await input(request)))
        if (!web && method === 'POST' && path === '/v1/backup') {
          return await exportBackup(service,(await input(request)).passphrase,response)
        }
        if(fleet && method==='POST' && path==='/v1/diagnostics/encoder') {
          const result=await service.memory.encoder.encode(['设备连接测试'],{split:true})
          return json(response,200,{dimension:result.vectors[0][0].length,version:result.version})
        }
        if(fleet && method==='GET' && path==='/v1/devices') return json(response,200,{devices:fleet.devices()})
        const companion = /^\/v1\/roles\/([a-zA-Z0-9_-]+)\/companion$/u.exec(path)
        if (companion) {
          service.activeRole(companion[1])
          if (method === 'GET') return json(response, 200, service.profile(companion[1]))
          if (method === 'PATCH') {
            service.companion.updateIdentity(companion[1], await input(request))
            return json(response, 200, service.profile(companion[1]))
          }
        }
        const model = /^\/v1\/models\/([a-z]+)$/u.exec(path)
        if (method === 'GET' && model) return json(response, 200, await service.catalog(model[1]))
        const role = /^\/v1\/roles\/([a-zA-Z0-9_-]+)$/u.exec(path)
        if (method === 'PUT' && role) return json(response, 200, service.saveRole(role[1], await input(request)))
        if (method === 'DELETE' && role) return json(response, 200, { removed: service.archiveRole(role[1]) })
        return json(response, 404, { error: '接口不存在。' })
      } finally {release()}
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent) return response.destroy()
      if (error instanceof PartnerError || [400, 401, 403, 404, 409, 410, 413, 422, 503].includes(error.status)) {
        return json(response, error.status, { error: error.message, ...(error.code && { code: error.code }) })
      }
      console.error(error)
      return json(response, 500, { error: 'Partner Server 处理请求失败。' })
    }
  })
  const closeSockets = channelSockets(http,accounts)
  const stopListening=http.close.bind(http)
  http.close=callback=>{closeSockets();return stopListening(callback)}
  http.on('close',()=>accounts.close())
  const {channels,fleet,directory}=accounts.primary
  return {http,service:accounts.primary.service,channels,fleet,directory}
}

function main() {
  const apiKey = process.env.PARTNER_API_KEY
  delete process.env.PARTNER_API_KEY
  const github={origin:process.env.RAINBOW_ORIGIN,clientId:process.env.GITHUB_CLIENT_ID,
    clientSecret:process.env.GITHUB_CLIENT_SECRET,ownerId:process.env.GITHUB_OWNER_ID}
  delete process.env.GITHUB_CLIENT_SECRET
  const host = process.env.PARTNER_HOST || '127.0.0.1'
  const port = Number(process.env.PARTNER_PORT || 47821)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('PARTNER_PORT 无效。')
  const { http } = createPartnerServer({ apiKey, github, cloud:process.env.RAINBOW_CLOUD==='1', serviceOptions: {
    dataDirectory: process.env.PARTNER_DATA_DIR,
    workspaceRoot: process.env.PARTNER_WORKSPACE_ROOT,
    allowWrite: process.env.PARTNER_ALLOW_WRITE === '1',
    modelDirectory: process.env.PARTNER_MODEL_DIRECTORY,
  } })
  http.listen(port, host, () => console.log('Rainbow Partner Server: http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port))
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    http.close()
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
