import React, { useEffect, useState } from 'react'
import { Laptop, KeyRound, RefreshCw, Copy } from 'lucide-react'

const api = window.rainbow
const verbs = {status:'查看状态',ensure_running:'启动并检查',logs:'读取日志'}

export function WorkspaceChoice({devices, data, update}) {
  const options = devices.flatMap(device => (device.resources || []).filter(resource => resource.kind === 'workspace')
    .map(resource => ({ id:device.id + ':' + resource.id, device, resource })))
  const selected = data.workspaceId ? data.deviceId + ':' + data.workspaceId : ''
  return <label>任务工作区
    <select value={selected} onChange={event => {
      const option = options.find(item => item.id === event.target.value)
      update('deviceId',option?.device.id || '')
      update('workspaceId',option?.resource.id || '')
      update('writeAccess',false)
    }}>
      <option value="">不指定设备 · 默认受限环境</option>
      {selected && !options.some(item => item.id === selected) && <option value={selected}>工作区不可用</option>}
      {options.map(({ device,resource,id }) => <option key={id} value={id}>
        {device.name} · {resource.name}{device.online ? '' : '（离线）'}
      </option>)}
    </select>
  </label>
}

function ServiceReceipt({result}) {
  if (typeof result === 'string') return <pre>{result}</pre>
  const hasState = typeof result?.running === 'boolean'
  const title = !result?.running ? '服务未运行' : result.started ? '已启动' : '运行中'
  const health = result?.healthy === null ? '未配置健康检查' : result?.healthy ? '健康检查通过' : '健康检查未通过'
  return <>
    {hasState && <p className="dialog-note">{title} {result.running && '· ' + health}</p>}
    {typeof result?.logs === 'string' && <pre>{result.logs || '暂无日志'}</pre>}
    {result?.observedAt && <small>检查于 {new Date(result.observedAt).toLocaleString()}</small>}
  </>
}

export function DevicePanel({partner,onError}) {
  const [busy,setBusy] = useState(false)
  const [key,setKey] = useState(null)
  const [receipt,setReceipt] = useState(null)
  const [confirm,setConfirm] = useState(null)
  const [copied,setCopied] = useState(false)
  useEffect(() => {
    if (!key) return
    const timer = setTimeout(() => setKey(null), Math.max(0,new Date(key.expiresAt).getTime() - Date.now()))
    return () => clearTimeout(timer)
  }, [key])
  const run = async (name,payload,description) => {
    setBusy(true)
    setReceipt(null)
    setConfirm(null)
    setCopied(false)
    onError('')
    try {
      const result = await api.run(name,payload)
      if (name === 'pairCode') setKey(result)
      if (name === 'service') setReceipt({description,result:result.result ?? result})
    } catch (error) { onError(error.message) }
    finally { setBusy(false) }
  }
  return <fieldset className="stack device-panel" disabled={!partner.connected || busy}>
    <legend>我的设备</legend>
    {partner.inference && <div className="device-block">
      <div className="device-row">
        <b>角色推理 · {partner.inference.paused ? '已暂停' : '已启用'}</b>
        <button type="button" className="secondary-button" onClick={() => partner.inference.paused ?
          setConfirm({name:'inferencePolicy',payload:{paused:false},title:'启用后，待处理消息和记忆整理会使用已登录的模型账户，可能产生费用。确认启用'}) :
          run('inferencePolicy',{paused:true})}>{partner.inference.paused?'启用角色推理':'暂停新调用'}</button>
      </div>
      <p className="dialog-note">今日已启动 {partner.inference.usage.reduce((n,row)=>n+row.n,0)} / {partner.inference.limits.day} 次 · 单次任务可能多次请求模型。暂停不终止正在执行的任务。</p>
    </div>}
    <div className="partner-actions">
      <button type="button" className="secondary-button" onClick={() => run('pairCode',{kind:'client'})}>
        <KeyRound size={14}/> 配对客户端
      </button>
      <button type="button" className="secondary-button" onClick={() => run('pairCode',{kind:'agent'})}>添加执行设备</button>
      <button type="button" className="secondary-button" onClick={() => run('syncDirectory')}>
        <RefreshCw size={14}/>刷新
      </button>
    </div>
    {key && <div className="pairing-code">
      <strong>{key.code}</strong>
      <button type="button" className="secondary-button" onClick={async () => {
        try { await navigator.clipboard.writeText(key.code); setCopied(true) }
        catch { onError('请选中并手动复制配对码。') }
      }}><Copy size={13}/> {copied ? '已复制' : '复制'}</button>
      <small>仅在自己的设备上使用 · {new Date(key.expiresAt).toLocaleTimeString()} 过期</small>
    </div>}
    {partner.devices.map(device => <div className="device-block" key={device.id}>
      <div className="device-row">
        <Laptop size={16}/>
        <b>{device.name}</b>
        <small>{device.id === partner.deviceId ? '本机' : device.online ? '在线' : '离线'} · {device.kind === 'agent' ? '执行设备' : '客户端'}</small>
        {device.id !== partner.deviceId && <button type="button" className="device-revoke"
          onClick={() => setConfirm({name:'revokeDevice',payload:{id:device.id},title:'撤销「'+device.name+'」的访问权限'})}>撤销</button>}
      </div>
      {device.capabilities?.length > 0 && <p className="dialog-note">{device.capabilities.map(id=>({
        codex:'Codex',deepseek:'DeepSeek Harness',encoder:'记忆编码'
      })[id] || id).join(' · ')}</p>}
      {(device.resources || []).map(resource => <div className="device-row" key={resource.id}>
        <span>{resource.name}</span>
        {resource.kind === 'workspace' ? <small>工作区</small> : (resource.actions || []).filter(action => verbs[action]).map(action => {
          const title = device.name+' · '+resource.name+' · '+verbs[action]
          const payload = {deviceId:device.id,resourceId:resource.id,action}
          return <button key={action} type="button" className="secondary-button" disabled={!device.online}
            onClick={() => action === 'ensure_running' ? setConfirm({name:'service',payload,title}) : run('service',payload,title)}>
            {verbs[action]}
          </button>
        })}
      </div>)}
    </div>)}
    {confirm && <div className="device-confirm">
      <span>{confirm.title}？</span>
      <button type="button" className="secondary-button" onClick={() => setConfirm(null)}>取消</button>
      <button type="button" className="secondary-button" onClick={() => run(confirm.name,confirm.payload,confirm.title)}>确认</button>
    </div>}
    {busy && <p className="dialog-note" role="status">正在等待服务端回执…</p>}
    {receipt && <div className="device-result" role="status">
      <strong>{receipt.description}</strong>
      <ServiceReceipt result={receipt.result}/>
    </div>}
  </fieldset>
}
