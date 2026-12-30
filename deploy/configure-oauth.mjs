import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const owner=JSON.parse(execFileSync('gh',['api','user','--jq','{id,login}'],{encoding:'utf8'}))
if (!Number.isSafeInteger(owner.id) || owner.login!=='korilin') throw Error('请使用本机 gh 登录服务所有者账号')
const csrf=randomBytes(32).toString('hex')
let local
const server=createServer(async(req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8')
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Referrer-Policy','same-origin')
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
  const page=body=>res.end('<!doctype html><title>Rainbow Mates · OAuth</title><style>body{background:#141724;color:#f5f6ff;font:16px/1.6 system-ui;margin:10vh auto;max-width:520px;padding:25px}button,input{display:block;box-sizing:border-box;width:100%;padding:12px;border:0;border-radius:10px;margin:6px 0 22px;font-size:16px}button{background:#bccaff;cursor:pointer}p{color:#bbc2dc}</style><h2>Rainbow Mates · GitHub OAuth</h2>'+body)
  if(req.headers.host!==new URL(local).host || req.url!=='/') {res.writeHead(404);return res.end()}
  if(req.method==='GET')return page('<p>@korilin 管理原有账号，其他 GitHub 用户有独立的数据和设备。凭据将通过 SSH 发送至 partner.korilin.com，不会保存在本机。</p><form method="post" autocomplete="off"><input type="hidden" name="csrf" value="'+csrf+'"><label>Client ID<input required name="id" autocomplete="off"></label><label>Client secret<input type="password" name="secret" required autocomplete="new-password"></label><button>保存到服务器</button></form>')
  if(req.method!=='POST'||(req.headers.origin!==local && req.headers['sec-fetch-site']!=='same-origin')||!(Number(req.headers['content-length'])<=2048)){res.writeHead(403);return page('浏览器未提供同源信息，请重新打开本机配置页。')}
  let body=''
  for await(const chunk of req)body+=chunk
  const form=new URLSearchParams(body),id=form.get('id')?.trim(),secret=form.get('secret')?.trim()
  if(form.get('csrf')!==csrf || ![id,secret].every(x=>x && /^[A-Za-z0-9_.-]{12,256}$/.test(x)))return page('内容无效，请返回重填。')
  const input='GITHUB_CLIENT_ID='+id+'\nGITHUB_CLIENT_SECRET='+secret+'\nGITHUB_OWNER_ID='+owner.id+'\nRAINBOW_ORIGIN=https://partner.korilin.com\n'
  try{
    execFileSync('ssh',['-o','BatchMode=yes','korilin-server','set -e; umask 077; cd /etc/rainbow; f=$(mktemp); cat > "$f"; test -s "$f"; mv "$f" github.env; if grep -q github.env /etc/systemd/system/rainbow.service; then systemctl restart rainbow; fi'],{input,timeout:30000})
    page('已保存到服务器，可以关闭此页。')
    console.log('服务器已收到 OAuth 配置。')
    server.close()
  } catch {page('SSH 写入失败，请返回重试。')}
})
server.listen(59691,'127.0.0.1',()=>{
  local='http://127.0.0.1:'+server.address().port
  console.log(local+'/')
  execFileSync('/usr/bin/open',[local+'/'])
})
