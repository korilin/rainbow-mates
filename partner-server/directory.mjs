import { createHash } from 'node:crypto'
import { token, ids, problem } from './companion/protocol.mjs'
import { requireThat as check } from './fleet.mjs'

const segment = id => {
  check(/^[\w.-]{1,128}$/.test(token(id,'ID',128)) && id!=='.' && id!=='..','无效的 ID。')
  return id
}
const conflict=(expected,current)=>check(expected===current,'目录已更新，请刷新后再操作。',409)
const builtin=[{id:'direct',name:'私聊'},{id:'default',name:'默认分组'}]
const parse = row => row && {...JSON.parse(row.body),readSeq:row.read_seq,revision:row.revision,deleted:!!row.deleted}

export class Directory {
  constructor(fleet) {
    this.fleet=fleet
    this.db=fleet.db
    this.channels=fleet.channels
    this.clientId='rainbow-mates:'+fleet.accountId
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS directory(singleton INTEGER PRIMARY KEY CHECK(singleton=1), seq INTEGER, groups_rev INTEGER, groups_json TEXT);
      CREATE TABLE IF NOT EXISTS space_meta(id TEXT PRIMARY KEY,body TEXT NOT NULL,revision INTEGER NOT NULL,
        seq INTEGER NOT NULL,read_seq INTEGER DEFAULT 0,deleted INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS space_delta ON space_meta(seq);
    `)
    if(!this.state()) this.db.transaction(()=>{
      this.db.run('INSERT INTO directory VALUES(1,0,1,?)',JSON.stringify(builtin))
      const roles=this.channels.service.roles().map(r=>r.id)
      for(const [id,name,kind,roleIds] of [
        ['clubroom','综合讨论','chat',roles],['ideas','灵感收集站','ideas',roles.slice(-1)],['code','代码工坊','code',roles.slice(0,1)]
      ]) this.save({id,name,kind,roleIds,groupId:'default',description:'',writeAccess:false})
    })
    // A crash between retirement and directory projection must not resurrect a room.
    for(const row of this.db.rows('SELECT s.* FROM space_meta s JOIN channel_retirement r ON s.id=r.space WHERE r.client=? AND s.deleted=0',this.clientId))
      this.save(parse(row),true)
  }
  state(){return this.db.one('SELECT * FROM directory WHERE singleton=1')}
  next(){return this.db.one('UPDATE directory SET seq=seq+1 RETURNING seq').seq}
  get(id){return parse(this.db.one('SELECT * FROM space_meta WHERE id=?',segment(id)))}
  rooms(){return this.db.rows('SELECT * FROM space_meta WHERE deleted=0').map(parse)}
  save({revision,readSeq,deleted,...thread},remove=false) {
    this.db.run(`INSERT INTO space_meta(id,body,revision,seq,deleted) VALUES(?,?,1,?,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=revision+1,seq=excluded.seq,deleted=excluded.deleted`,
      thread.id,JSON.stringify(thread),this.next(),Number(remove))
    return this.get(thread.id)
  }
  sync(after) {
    const state=this.state()
    check(Number.isSafeInteger(after) && after>=0 && after<=state.seq,'目录游标无效。',409)
    return {accountId:this.fleet.accountId,seq:state.seq,groupsRevision:state.groups_rev,threadGroups:JSON.parse(state.groups_json),
      threads:this.db.rows('SELECT * FROM space_meta WHERE seq>? ORDER BY seq',after).map(parse),devices:this.fleet.devices()}
  }
  groups({threadGroups,expectedRevision}) {
    conflict(expectedRevision,this.state().groups_rev)
    check(Array.isArray(threadGroups) && threadGroups.length<=256,'无效的分组。')
    const list=threadGroups.map(g=>({id:segment(g.id),name:token(g.name,'分组名',100)}))
    const keys=new Set(list.map(g=>g.id))
    check(keys.size===list.length && builtin.every(g=>keys.has(g.id)),'分组重复或缺少内置分组。')
    return this.db.transaction(()=>{
      for(const room of this.rooms()) if(!room.parentId && !keys.has(room.groupId)) this.save({...room,groupId:'default'})
      return this.db.one('UPDATE directory SET seq=seq+1,groups_rev=groups_rev+1,groups_json=? RETURNING groups_rev AS groupsRevision',JSON.stringify(list))
    })
  }
  put(id,{thread:t,expectedRevision}) {
    const old=this.get(id)
    check(t && t.id===id && !old?.deleted,'会话已删除或无效。',409)
    conflict(expectedRevision,old?.revision??0)
    check(['direct','chat','code','ideas','reply'].includes(t.kind) && (!old||t.kind===old.kind),'会话类型无效。')
    const roleIds=ids(t.roleIds,'角色')
    const roles=this.channels.service.roles()
    check(roleIds.length && roleIds.every(r=>roles.some(role=>role.id===r)),'会话成员无效。')
    const next={id,kind:t.kind,name:token(t.name,'名称',200),roleIds,description:t.description||'',writeAccess:t.writeAccess===true}
    check(typeof next.description==='string' && next.description.length<=6000,'描述过长。')
    if(t.kind==='reply') {
      const parent=this.get(t.parentId)
      check(parent && !parent.deleted && parent.kind!=='direct' && parent.id!==id && (!old||old.parentId===parent.id),'父会话不可用。')
      const existing=this.rooms().find(r=>r.parentId===parent.id && r.anchorMessageId===t.anchorMessageId)
      if(existing && existing.id!==id) return {thread:existing}
      Object.assign(next,{parentId:parent.id,anchorMessageId:token(t.anchorMessageId,'消息编号',140),
        anchor:{name:token(t.anchor?.name,'作者',100),text:token(t.anchor?.text,'引用',64000)},anchorObserverIds:ids(t.anchorObserverIds,'原成员')})
    } else if(t.kind==='direct') {
      check(roleIds.length===1 && (!old||old.roleIds[0]===roleIds[0]),'私聊成员固定。')
      const existing=this.rooms().find(r=>r.kind==='direct' && r.roleIds[0]===roleIds[0])
      if(existing && existing.id!==id) return {thread:existing}
      next.groupId='direct'
    } else {
      check(t.groupId!=='direct' && JSON.parse(this.state().groups_json).some(g=>g.id===t.groupId),'分组不存在。')
      next.groupId=t.groupId
    }
    if(t.deviceId||t.workspaceId) {
      next.deviceId=segment(t.deviceId)
      next.workspaceId=segment(t.workspaceId)
      const ws=this.fleet.devices().find(d=>d.id===t.deviceId)?.resources.find(r=>r.kind==='workspace'&&r.id===t.workspaceId)
      check(ws && (!next.writeAccess||ws.writeAccess || ws.actions.includes('write')),'设备工作区未授权。',403)
    } else check(!next.writeAccess,'请先选择允许写入的工作区。')
    this.bind({spaceId:id},null,next)
    return {thread:this.save(next)}
  }
  retire(id,{expectedRevision}) {
    const root=this.get(id)
    check(root && root.kind!=='direct','会话不可删除。')
    if(root.deleted) return {removed:true}
    conflict(expectedRevision,root.revision)
    const family=new Set([id]),rooms=this.rooms()
    for(const parent of family) for(const r of rooms) if(r.parentId===parent) family.add(r.id)
    this.channels.retire({serverId:this.fleet.accountId,clientId:this.clientId,spaceIds:[...family],at:Date.now()})
    this.db.transaction(()=>{for(const r of rooms) if(family.has(r.id)) this.save(r,true)})
    return {removed:true}
  }
  channelId(id) {return createHash('sha256').update(JSON.stringify([this.clientId,id])).digest('hex')}
  read(id,{seq}) {
    const t=this.get(id)
    check(t&&!t.deleted && Number.isSafeInteger(seq) && seq>=0,'会话或游标无效。')
    if(seq>t.readSeq) {
      check(this.db.one("SELECT 1 FROM channel_output WHERE channel=? AND seq=? AND json_extract(data,'$.type')='message'",this.channelId(id),seq),'非当前会话消息。')
      this.db.run('UPDATE space_meta SET read_seq=?,seq=? WHERE id=?',seq,this.next(),id)
    }
    return {readSeq:Math.max(seq,t.readSeq)}
  }
  bind(input,device,thread=this.get(input.spaceId)) {
    check(thread&&!thread.deleted,'会话不存在。',404)
    const prev=this.db.one('SELECT config FROM channel WHERE id=?',this.channelId(thread.id))
    const saved=prev && JSON.parse(prev.config)
    const actorName=saved?.memberNames.find(m=>m.id==='user')?.name||input.actorName||'用户'
    const template=input.template || saved?.template || '根据对话自行决定是否回应。'
    const bound=this.channels.binding({clientId:this.clientId,spaceId:thread.id,spaceName:thread.name,
      members:thread.roleIds,humanIds:['user'],actorName,memberNames:[{id:'user',name:actorName}],
      visibility:thread.kind==='direct'?'direct':'group',template,timeZone:saved?.timeZone||input.timeZone||'Asia/Shanghai',
      cwd:thread.deviceId?'device:'+thread.deviceId+':'+thread.workspaceId:'',writeAccess:thread.writeAccess})
    if(device) {
      const parts=this.channels.verifyScope(bound.credential,'session')
      bound.credential=this.channels.signedScope(['session',...parts,device.id])
    }
    return bound
  }
  async route(method,path,query,body,device) {
    const match=/^\/v3\/spaces\/([^/]+)(\/read)?$/.exec(path)
    if(method==='GET' && path==='/v3/sync') return this.sync(Number(query.get('after')||0))
    if(method==='PUT' && path==='/v3/groups') return this.groups(body)
    if(match) {
      if(match[2] && method==='POST') return this.read(match[1],body)
      if(!match[2] && method==='PUT') return this.put(match[1],body)
      if(!match[2] && method==='DELETE') return this.retire(match[1],body)
    }
    if(method==='POST' && path==='/v3/inference') {
      check(typeof body.paused==='boolean','请选择启用或暂停。')
      const inference=this.channels.service.inference
      if(!body.paused) check(inference.limits.day>0,'管理员禁用了模型调用。',403)
      return inference.setPaused(body.paused)
    }
    if(method==='POST' && path==='/v3/services') return {result:await this.fleet.service(body,device.id)}
    if(method==='POST' && path==='/v3/pair-code') return this.fleet.code(body.kind)
    if(method==='DELETE' && path.startsWith('/v3/devices/')) return this.fleet.revoke(segment(path.slice(12)))
    throw problem('接口不存在。',404)
  }
}
