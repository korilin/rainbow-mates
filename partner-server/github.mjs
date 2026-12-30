import { createHash,randomBytes } from 'node:crypto'

const random=()=>randomBytes(32).toString('base64url')
const hash=s=>createHash('sha256').update(s).digest('base64url')
const cookie=(req,key)=>req.headers.cookie?.split(/; */).find(s=>s.startsWith(key+'='))?.slice(key.length+1)
const set=(key,value,ttl)=>key+'='+value+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+ttl
const session='__Host-rainbow'
const login='__Host-rainbow-login'
const reject=(message,status=403)=>{throw Object.assign(Error(message),{status})}
const valid=s=>typeof s==='string' && /^[\w-]{43}$/.test(s)

export function githubAuth({origin,clientId,clientSecret,ownerId,transport=fetch},accounts) {
  const sessions=new Map(), pending=new Map(), tickets=new Map()
  const callback=origin+'/auth/github/callback'
  const identity=req=>{
    if(!origin || req.headers.host!==new URL(origin).host) return false
    const key=cookie(req,session)
    const entry=key && sessions.get(hash(key))
    if(!entry || entry.expires<=Date.now())return false
    const proof=req.headers['x-rainbow-web']
    if(!proof || (req.method!=='GET' && req.headers.origin!==origin))return false
    if(req.url!=='/auth/session' && proof!==entry.proof)return false
    return entry
  }
  const github=async(url,options)=>{
    try {
      const res=await transport(url,{...options,redirect:'error',signal:AbortSignal.timeout(15000)})
      if(res.ok) return await res.json()
    } catch {}
    reject('GitHub 身份验证失败，请重新登录。',503)
  }
  async function route(req,res,path,q,input,json){
    for(const map of [sessions,pending,tickets]) for(const [id,item] of map)
      if(item.expires<=Date.now()) map.delete(id)
    if(!clientId || !clientSecret || !origin || !/^\d+$/.test(ownerId)) reject('服务器尚未配置 GitHub 登录。',503)
    if(req.headers.host!==new URL(origin).host) reject('请使用配置的服务域名。')
    const send=value=>json(res,200,value)
    const redirect=(location,cookies=[])=>{
      res.writeHead(303,{Location:location,'Set-Cookie':cookies,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'})
      res.end()
    }
    if(req.method==='GET' && path==='/auth/session'){
      const current=identity(req)
      return send(current?{authenticated:true,proof:current.proof,login:current.login}:{authenticated:false})
    }
    if(req.method==='POST' && path==='/auth/logout'){
      if(!identity(req)) reject('登录已失效。',401)
      sessions.delete(hash(cookie(req,session)))
      res.setHeader('Set-Cookie',set(session,'',0))
      return send({ok:true})
    }
    if(req.method==='GET' && path==='/auth/github'){
      if(pending.size>=500) reject('登录请求过多。',503)
      const kind=q.get('kind')||'web',name=q.get('name'),port=Number(q.get('port')),challenge=q.get('challenge')
      if(kind!=='web' && (!accounts.primary.fleet || !['client','agent'].includes(kind)||!Number.isInteger(port)||port<1024||port>65535||
        !valid(challenge)||!name?.trim()||name.length>80||/[\x00-\x1f]/.test(name)))reject('设备参数无效。',400)
      const state=random(),browser=random(),verifier=random()
      const back=q.get('view')==='companion'?'/companion?role='+encodeURIComponent(q.get('role')||''):'/'
      pending.set(state,{browser:hash(browser),verifier,kind,name,port,challenge,back,expires:Date.now()+600000})
      const params=new URLSearchParams({client_id:clientId,redirect_uri:callback,state,code_challenge:hash(verifier),code_challenge_method:'S256'})
      return redirect('https://github.com/login/oauth/authorize?'+params,[set(login,browser,600)])
    }
    if(req.method==='GET' && path==='/auth/github/callback'){
      const state=q.get('state'),entry=pending.get(state)
      if(!entry || entry.browser!==hash(cookie(req,login)||'')) reject('登录请求无效或已过期。')
      pending.delete(state)
      if(!q.get('code')) reject('GitHub 未授权登录。')
      const headers={Accept:'application/json','User-Agent':'Rainbow-Mates'}
      const result=await github('https://github.com/login/oauth/access_token',{method:'POST',headers,
        body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,code:q.get('code'),redirect_uri:callback,code_verifier:entry.verifier})})
      if(!result.access_token)reject('GitHub 授权失败。')
      const user=await github('https://api.github.com/user',{headers:{...headers,Authorization:'Bearer '+result.access_token}})
      if(!Number.isSafeInteger(user.id)||user.id<=0)reject('GitHub 账号无效。')
      const githubId=String(user.id)
      if(!accounts.primary.fleet && githubId!==String(ownerId))reject('本地模式不提供多用户服务。')
      const clear=set(login,'',0)
      if(entry.kind==='web'){
        const key=random()
        sessions.delete(hash(cookie(req,session)||''))
        sessions.set(hash(key),{githubId,login:user.login,proof:random(),sessionId:hash(key),expires:Date.now()+86400000*7})
        return redirect(entry.back,[clear,set(session,key,604800)])
      }
      const ticket=random()
      tickets.set(hash(ticket),{...entry,githubId,expires:Date.now()+60000})
      return redirect('http://127.0.0.1:'+entry.port+'/finish?ticket='+ticket,[clear])
    }
    if(req.method==='POST' && path==='/auth/device'){
      const {ticket,verifier}=await input(req)
      const entry=valid(ticket)&&tickets.get(hash(ticket))
      if(!entry || entry.expires<=Date.now() || !valid(verifier) || hash(verifier)!==entry.challenge)reject('设备登录已失效。')
      tickets.delete(hash(ticket))
      return send(accounts.issue(entry))
    }
    reject('接口不存在。',404)
  }
  return {identity,route,active:id=>sessions.get(id)?.expires>Date.now()}
}
