import { request, loggedIn, logout } from './partner-api.js'
import { companionPanel } from './companion-profile.js'

const element = id => document.getElementById(id)
const connection = element('connection')
const connectionForm = element('connection-form')
const workspace = element('workspace')
const disconnect = element('disconnect')
const roleList = element('role-list')
const roleForm = element('role-form')
const runtimeForm = element('runtime-form')
const deleteRole = element('delete-role')
const addRole = element('add-role')
const roleFields = roleForm.elements
const labels = { codex: 'Codex', deepseek: 'DeepSeek Harness' }

let session = null
let roles = []
let selected = null
let models = []
let modelRequest = 0
const panel = companionPanel({ getSession: () => session, getRole: () => selected, notice })

let noticeTimer
function notice(message, kind = '') {
  clearTimeout(noticeTimer)
  if (message) noticeTimer=setTimeout(()=>notice(''),kind==='error'?9000:4200)
  const output = element('notice')
  output.textContent = message
  output.dataset.kind = kind
}

function report(error, active) {
  if (session === active) notice(error.message || '无法连接角色服务。', 'error')
}

const views=element('views')
const portrait=role=>'/art/'+role.type+'-chibi.png'
function view(name) {
  if (name==='profile' && !selected) name='edit'
  workspace.dataset.view=name
  for (const button of views.children) {
    button.disabled=button.dataset.view==='profile' && !selected
    button.setAttribute('aria-pressed',String(button.dataset.view===name))
  }
}
for (const button of views.children) button.onclick=()=>view(button.dataset.view)
element('service-link').onclick=()=>{
  view('runtime')
  views.querySelector('[aria-pressed=true]').focus()
}
function renderRoster() {
  element('role-count').textContent=roles.length
  const rows = roles.map(role => {
    const row = document.createElement('li')
    const link = document.createElement('button')
    const name = document.createElement('strong')
    const detail = document.createElement('small')
    link.className = 'role-item'
    link.type = 'button'
    link.setAttribute('aria-pressed', String(role.id === selected?.id))
    name.textContent = role.name
    detail.textContent = [role.label, role.type==='deepseek'?'DeepSeek':labels[role.type]].filter(Boolean).join(' · ')
    const image=document.createElement('img')
    image.alt=''
    image.src=portrait(role)
    link.title=role.name+' · '+detail.textContent
    link.append(image,name,detail)
    link.addEventListener('click', () => {
      if (workspace.dataset.view==='runtime') view('edit')
      editRole(role)
      roleList.querySelector('[aria-pressed="true"]')?.focus()
    })
    row.append(link)
    return row
  })
  roleList.replaceChildren(...rows)
  element('role-empty').hidden = roles.length !== 0
}

function renderEfforts(value = '') {
  const options = models.find(model => model.id === roleFields.model.value)?.efforts || []
  roleFields.effort.replaceChildren(
    new Option(options.length ? '选择推理强度' : '默认', ''),
    ...options.map(option => new Option(option, option)),
  )
  if (value && !options.includes(value)) roleFields.effort.add(new Option(value + '（当前配置）', value))
  roleFields.effort.value = value
  roleFields.effort.required = options.length > 0
  roleFields.effort.disabled = !options.length && !value
}

function renderModels(model = '', effort = '') {
  roleFields.model.replaceChildren(
    new Option('未配置', ''),
    ...models.map(option => new Option(option.label || option.id, option.id)),
  )
  if (model && !models.some(option => option.id === model)) roleFields.model.add(new Option(model + '（当前配置）', model))
  roleFields.model.value = model
  renderEfforts(effort)
}

async function loadModels(model = '', effort = '') {
  const active = session
  const token = ++modelRequest
  const status = element('model-status')
  const type = roleFields.type.value
  models = []
  renderModels(model, effort)
  status.textContent = '正在读取可用模型…'
  try {
    const result = await request(active, '/models/' + type)
    if (session !== active || token !== modelRequest) return
    models = result?.models || []
    renderModels(model, effort)
    status.textContent = models.length ? '' : '此运行时暂无可用模型。'
  } catch (error) {
    if (session === active && token === modelRequest) status.textContent = error.message || '无法读取模型列表。'
  }
}

function editRole(role) {
  selected = role
  panel.select(role)
  roleForm.reset()
  for (const key of ['name', 'label', 'type', 'form', 'personality']) {
    if (role?.[key] !== undefined) roleFields[key].value = role[key]
  }
  element('editor-title').textContent = role?.name || '新建角色'
  element('hero-art').src=portrait(role || {type:roleFields.type.value})
  element('role-meta').textContent=role ? role.label+'  ·  '+labels[role.type] : '设置角色信息'
  view(role ? workspace.dataset.view : 'edit')
  deleteRole.hidden = !role
  renderRoster()
  void loadModels(role?.model, role?.effort)
}

function renderRuntime(runtimes = [], memory, inference) {
  const host=element('runtime-status')
  const quota=element('quota')
  host.replaceChildren()
  quota.replaceChildren()
  const create=(tag,text)=>{
    const node=document.createElement(tag)
    node.textContent=text
    return node
  }
  function line(name,description,tone,action,handler) {
    const row=create('div','')
    row.dataset.tone=tone
    row.append(create('strong',name),create('span',description))
    if (action) {
      const button=create('button',action)
      button.onclick=handler
      row.append(button)
    }
    host.append(row)
  }
  for (const runtime of runtimes) line(labels[runtime.type] || runtime.type,runtime.available?'已就绪':'未就绪',runtime.available?'ok':'idle')
  if (memory) line('记忆服务',memory.error || '已启用',memory.error?'warn':'ok')
  for (const roleId of memory?.paused ?? []) {
    line(roles.find(r=>r.id===roleId)?.name || roleId,'整理已暂停','warn','继续整理记忆',
      ()=>mutate('POST','/memory/resume',{roleId},'整理队列已恢复。'))
  }
  for (const {provider,reason} of inference?.stops ?? []) {
    line(labels[provider] || provider,reason,'warn','解除停用',
      ()=>mutate('POST','/inference/resume',{provider},'已解除停用，已用额度不变。'))
  }
  if (inference) {
    const today=inference.usage.reduce((sum,r)=>sum+r.n,0)
    for (const [label,count,limit] of [['今日',today,inference.limits.day],['本月',inference.monthCount,inference.limits.month]]) {
      const row=create('div','')
      const bar=document.createElement('progress')
      bar.max=limit || 1
      bar.value=count
      bar.setAttribute('aria-label',label+'推理启动次数')
      const value=create('strong',count)
      value.append(create('small',' / '+limit))
      row.append(create('span',label),value,bar)
      quota.append(row)
    }
  }
  const health=element('health')
  const warning=memory?.error || inference?.stops.length
  health.textContent=warning?'服务需要处理':runtimes.some(r=>!r.available)?'运行时未就绪':'服务正常'
  health.dataset.tone=warning?'warn':runtimes.some(r=>!r.available)?'idle':'ok'
}

async function loadWorkspace(active, roleId, updateEditor = true) {
  const [state, settings] = await Promise.all([
    request(active, '/state'),
    request(active, '/settings'),
  ])
  if (session !== active) return
  roles = state.roles || []
  for (const name of ['codexPath', 'deepseekPath']) runtimeForm.elements[name].value = settings[name] || ''
  renderRuntime(state.runtimes, state.memory,state.inference)
  if (updateEditor) editRole(roleId === undefined ? roles[0] || null : roles.find(role => role.id === roleId) || null)
}

function resetConnection() {
  session?.abort.abort()
  session = null
  panel.reset()
  roles = []
  selected = null
  models = []
  roleList.replaceChildren()
  roleForm.reset()
  roleFields.model.replaceChildren()
  roleFields.effort.replaceChildren()
  element('model-status').textContent = ''
  runtimeForm.reset()
  renderRuntime()
  views.hidden=true
  view("edit")
  workspace.hidden = true
  connection.hidden = false
  disconnect.hidden = true
  notice('')
  connectionForm.querySelector('button').focus()
}

connectionForm.addEventListener('submit',event=>{
  event.preventDefault()
  location.assign('/auth/github')
})
async function restoreSession() {
  if(!await loggedIn())return
  const button=connectionForm.querySelector('button')
  button.disabled=true
  session?.abort.abort()
  const active = { abort: new AbortController() }
  session = active
  notice('')
  try {
    await loadWorkspace(active)
    if (session !== active) return
    views.hidden=false
    workspace.hidden = false
    connection.hidden = true
    disconnect.hidden = false
    addRole.focus()
  } catch (error) {
    report(error, active)
    if (session === active) {
      session = null
      active.abort.abort()
      connectionForm.querySelector('button').focus()
    }
  } finally { button.disabled = false }
}
void restoreSession().catch(error=>notice(error.message,'error'))

function formBusy(busy) {
  addRole.disabled = busy
  deleteRole.disabled = busy
  roleForm.querySelector('button[type="submit"]').disabled = busy
  runtimeForm.querySelector('button[type="submit"]').disabled = busy
  workspace.querySelectorAll('#role-list button,#runtime-status button').forEach(button => { button.disabled = busy })
}

async function mutate(method, path, body, message, roleId) {
  const active = session
  if (!active) return
  formBusy(true)
  notice('')
  try {
    const result = await request(active, path, { method, body })
    try {
      if (path.endsWith('/resume')) {
        const state=await request(active,'/state')
        if (session===active) renderRuntime(state.runtimes,state.memory,state.inference)
      } else {
        await loadWorkspace(active, roleId === undefined ? result?.id : roleId, path !== '/settings')
      }
      if (path === '/settings' && session === active) void loadModels(roleFields.model.value, roleFields.effort.value)
      if (session === active) notice(message)
    } catch (error) {
      if (session === active) notice(message + ' 刷新页面数据失败。' + (error.message ? ' ' + error.message : ''), 'error')
    }
  } catch (error) {
    report(error, active)
  } finally {
    if (session === active) formBusy(false)
  }
}

disconnect.addEventListener('click', async () => { await logout(); formBusy(false); resetConnection() })
addRole.addEventListener('click', () => { notice(''); view("edit"); editRole(null); roleFields.name.focus() })
roleFields.type.addEventListener('change', () => { element("hero-art").src=portrait({type:roleFields.type.value}); void loadModels() })
roleFields.model.addEventListener('change', () => renderEfforts())

roleForm.addEventListener('submit', event => {
  event.preventDefault()
  const body = Object.fromEntries(new FormData(roleForm))
  body.effort ||= ''
  void mutate(selected ? 'PUT' : 'POST', selected ? '/roles/' + encodeURIComponent(selected.id) : '/roles',
    body, '角色已保存。', selected?.id)
})

deleteRole.addEventListener('click', () => {
  if (!selected || !window.confirm('删除角色「' + selected.name + '」？')) return
  void mutate('DELETE', '/roles/' + encodeURIComponent(selected.id), undefined, '角色已删除。')
})

runtimeForm.addEventListener('submit', event => {
  event.preventDefault()
  void mutate('PATCH', '/settings', Object.fromEntries(new FormData(runtimeForm)), '运行时路径已保存。')
})

// Paint one fixed-resolution landscape once. CSS scales it without a render loop.
function landscape(canvas) {
  const w=canvas.width=1920,h=canvas.height=1200
  const c=canvas.getContext('2d')
  if (!c) return
  let seed=112
  const rand=()=> (seed=seed*16807%2147483647)/2147483647
  const sky=c.createLinearGradient(0,0,0,h)
  ;['#07132f','#203a78','#696bb2','#f5a0a3','#fbcba3','#596ca4','#203d70','#0b193c'].forEach((color,i)=>sky.addColorStop([0,.24,.45,.62,.69,.71,.83,1][i],color))
  c.fillStyle=sky
  c.fillRect(0,0,w,h)
  function haze(x,y,r,color){
    const g=c.createRadialGradient(x,y,0,x,y,r)
    g.addColorStop(0,color)
    g.addColorStop(1,'transparent')
    c.fillStyle=g
    c.fillRect(x-r,y-r,r*2,r*2)
  }
  haze(310,424,680,'#7b57e784')
  haze(1650,550,580,'#ff839068')
  for(let n=0;n<1450;n++){
    const x=rand()*w,y=rand()*690,r=rand()**4*1.8+.35
    c.fillStyle='rgba(255,255,255,'+rand()*(1-y/730)+')'
    c.fillRect(x,y,r,r)
    if(r>2.09){c.fillRect(x-4,y+.5,10,1);c.fillRect(x+.5,y-5,1,12)}
  }
  for(const [x,y] of [[185,170],[1580,96],[1793,338],[690,201]]){
    const trail=c.createLinearGradient(x,y,x+157,y-70)
    trail.addColorStop(0,'#fff9')
    trail.addColorStop(1,'#ffffff00')
    c.fillStyle=trail
    c.beginPath();c.moveTo(x,y);c.lineTo(x+157,y-70);c.lineTo(x+2,y+1.6);c.fill()
  }
  haze(1560,244,160,'#ffdfde70')
  c.fillStyle='#fff5dc'
  c.beginPath();c.arc(1560,244,45,0,Math.PI*2);c.fill()
  for(let layer=0;layer<5;layer++){
    const color=['#8176ad','#645e98','#464c88','#2c386b','#172952'][layer]
    c.fillStyle=color
    c.beginPath();c.moveTo(0,845)
    let noise=0
    for(let x=0;x<=w;x+=2){
      noise=noise*.94+rand()*7-3.5
      const y=630+layer*48-140*Math.abs(x-960)/960+Math.sin(x/101+layer*3)*57+Math.sin(x/39+layer)*17+noise
      c.lineTo(x,Math.min(y,845))
    }
    c.lineTo(w,845);c.fill()
  }
  for(let i=0;i<1800;i++){
    const x=rand()*w,y=846+rand()*354
    c.fillStyle='rgba(200,198,255,'+rand()*.18+')'
    c.fillRect(x,y,rand()*57,rand()*2)
  }
  for(let side=0;side<2;side++){
    c.save()
    if(side){c.translate(w,0);c.scale(-1,1)}
    for(let i=0;i<380;i++){
      const x=rand()*690,y=940+x*.39+rand()*75,size=(1-x/690)*(40+rand()*225)
      c.fillStyle=i<190?'#10234a':'#081634'
      c.beginPath();c.moveTo(x,y-size)
      for(let k=1;k<=15;k++){
        c.lineTo(x-k*size*.012,y-size+k*size/15)
        c.lineTo(x-k*size*.006,y-size+(k-1)*size/15)
      }
      c.lineTo(x-size*.22,h);c.lineTo(x+size*.22,h)
      for(let k=15;k>0;k--)c.lineTo(x+k*size*(.007+rand()*.006),y-size+k*size/15)
      c.fill()
    }
    c.restore()
  }
}
landscape(element('sky'))
