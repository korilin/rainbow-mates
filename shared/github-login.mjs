import { createServer } from 'node:http'
import { createHash,randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const openBrowser=url=>promisify(execFile)(process.platform==='darwin'?'/usr/bin/open':'xdg-open',[url])
export async function githubLogin(base,kind,name,open=openBrowser) {
  const origin=new URL(base)
  if(origin.origin!==base || !(origin.protocol==='https:' || origin.protocol==='http:' && origin.hostname==='127.0.0.1'))
    throw Error('请使用 HTTPS 服务地址。')
  const verifier=randomBytes(32).toString('base64url')
  const challenge=createHash('sha256').update(verifier).digest('base64url')
  return new Promise((resolve,reject)=>{
    let timer,busy=false
    const finish=(error,device)=>{
      clearTimeout(timer)
      server.close()
      if(error) reject(error)
      else resolve(device)
    }
    const server=createServer(async(req,res)=>{
      const ticket=new URL(req.url,'http://127.0.0.1').searchParams.get('ticket')
      res.setHeader('Content-Type','text/plain; charset=utf-8')
      res.setHeader('Cache-Control','no-store')
      res.setHeader('Referrer-Policy','no-referrer')
      res.setHeader('Connection','close')
      if(busy || req.headers.host!=='127.0.0.1:'+server.address()?.port || req.method!=='GET' ||
        !req.url.startsWith('/finish?') || !/^[\w-]{43}$/.test(ticket||'')){
        res.writeHead(400);res.end('无效请求');return
      }
      busy=true
      try {
        const response=await fetch(base+'/auth/device',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
          headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket,verifier})})
        if(!response.ok)throw Error('设备授权失败，请重新登录。')
        const device=await response.json()
        if(!device.deviceId||!device.accountId||!device.token)throw Error('服务未返回设备凭证。')
        res.end('GitHub 登录成功。可以关闭此页，返回 Rainbow Mates。')
        finish(null,device)
      } catch(error){res.end('设备登录失败。请返回 Rainbow Mates。');finish(error)}
    })
    server.once('error',finish)
    server.listen(0,'127.0.0.1',async()=>{
      timer=setTimeout(()=>finish(Error('GitHub 登录超时，请重新登录。')),600000)
      const q=new URLSearchParams({kind,name:name.slice(0,80),challenge,port:String(server.address().port)})
      try{ await open(base+'/auth/github?'+q) }catch{finish(Error('无法打开系统浏览器。'))}
    })
  })
}
