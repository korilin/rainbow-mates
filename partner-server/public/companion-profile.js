import { request } from './partner-api.js'

const byId = id => document.getElementById(id)
const node = (tag, text, className) => {
  const item = document.createElement(tag)
  if (text !== undefined) item.textContent = text
  if (className) item.className = className
  return item
}
const when = value => Number.isFinite(value) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : ''
const number = value => Number.isFinite(value) ? String(Math.round(value * 100) / 100) : ''
const percent = value => Number.isFinite(value) ? Math.round(value * 100) + '%' : ''
const traitNames = { sociability: '社交倾向', openness: '开放性', persistence: '坚持性' }
const needNames = { connection: '联结', curiosity: '探索', rest: '休息', duty: '履约' }
const impactNames = { threat:'压力', benefit:'积极影响', neutral:'中性影响' }
const strengths = { none:'无',low:'低',medium:'中',high:'高' }
const mentalFields = { belief:'判断', desire:'愿望', intention:'意图', emotion:'情绪', impression:'印象' }
const lines = text => text.split('\n').map(line => line.trim()).filter(Boolean)
const values = (...parts) => parts.filter(x => typeof x === 'string' && x).join(' · ')

const statusNames = {
  active: '有效', tentative: '暂定', replaced: '已修正', superseded: '已修正', retracted: '已撤回', expired: '已过期',
  open: '进行中', pending: '待处理', ready: '待发送', claimed: '待确认', sent: '已发送', done: '已完成',
  delivered: '已送达', cancelled: '已取消', completed: '已完成', commitment: '承诺', interest: '兴趣', goal: '目标',
  ask: '提问', work: '执行任务', reflect: '反思', defer: '延期', success: '预期得到支持', failure: '预期遇到反例',
  task: '任务结果', tool: '工具回执', social: '同伴回应', selfBelief: '自我判断', preference: '偏好',
  direct: '私聊', group: '群聊', speak: '开口', listen: '倾听', self: '自己', user: '用户',
  observed: '亲历', told: '被告知', inferred: '推断', reported: '本人陈述', promise: '承诺', curiosity: '好奇',
}
const label = value => statusNames[value] || value || ''
const refs = row => row.sourceIds?.length ? '来源 ' + row.sourceIds.join('、') : row.eventId ? '来源 ' + row.eventId : ''

function evidenceList(title, rows, describe, open) {
  const section = node('details', undefined, 'profile-group')
  section.open = open
  const heading = node('summary', title)
  heading.append(node('span', String(rows.length), 'count'))
  section.append(heading)
  if (!rows.length) {
    section.append(node('p', '尚无记录', 'quiet'))
    return section
  }
  const list = node('ul')
  for (const row of rows) {
    const { title, detail } = describe(row)
    const item = node('li')
    item.append(node('strong', title))
    if (detail) item.append(node('small', detail))
    if (refs(row)) item.append(node('small', refs(row), 'source-id'))
    list.append(item)
  }
  section.append(list)
  return section
}

export function describeImpact(row) {
  const { appraisal, before, after } = row
  const changes = Object.entries(needNames)
    .filter(([key]) => before[key] !== after[key])
    .map(([key,name]) => name + ' ' + percent(before[key]) + ' → ' + percent(after[key]))
  return {
    title: values(impactNames[appraisal.impact], '强度' + strengths[appraisal.intensity],
      row.supersededBy && '已撤销'),
    detail: values(when(row.at), '效价 ' + number(before.valence) + ' → ' + number(after.valence),
      '唤醒度 ' + number(before.arousal) + ' → ' + number(after.arousal), ...changes,
      row.repetitions > 0 && '相同情境重复 ' + row.repetitions + ' 次',
      row.supersededBy && '更正来源 ' + row.supersededBy)
  }
}

export function describeReliability(row) {
  return {
    title: values(label(row.subject),row.context),
    detail: values('本人报告履约 ' + row.kept + ' 次', '失约 ' + (row.samples-row.kept) + ' 次',
      '按 ' + row.samples + ' 个承诺估计履约率 ' + percent(row.estimate))
  }
}

function renderProfile(profile) {
  const status = node('div', undefined, 'affect-line')
  status.append(node('strong', '当前情绪'), node('span', '效价 ' + number(profile.cognition.affect.valence)),
    node('span', '唤醒度 ' + number(profile.cognition.affect.arousal)))
  const {cognition} = profile
  const {development} = cognition
  const focus = node('div', undefined, 'profile-focus')
  focus.append(node('strong', '当前关注'), node('p', cognition.focus?.text || '暂无记录'))
  if (cognition.focus) focus.append(node('small', values(cognition.focus.topic, when(cognition.focus.at),
    cognition.focus.sourceId && '来源 ' + cognition.focus.sourceId), 'source-id'))
  const drives = node('dl', undefined, 'profile-drives')
  for (const [key, name] of Object.entries(needNames)) {
    const item = node('div')
    const reading = node('dd', percent(cognition.drives[key]))
    const meter = node('meter')
    meter.min = 0
    meter.max = 1
    meter.value = cognition.drives[key]
    meter.setAttribute('aria-label', name + '的当前需求强度')
    item.append(node('dt', name), reading, meter)
    drives.append(item)
  }
  const hypotheses = profile.relationships.flatMap(row => Object.entries(row.hypotheses ?? {}).flatMap(([field, items]) =>
    items.map(item => ({subject: row.subject,field,...item}))))
  const reliability = profile.relationships.flatMap(row => row.reliability.map(item=>({ subject:row.subject,...item })))
  const sections = [
    ['情绪与需求变化', profile.impacts.map(row=>({...row, sourceIds:row.appraisal.support})), describeImpact],
    ['分事项履约记录', reliability, describeReliability],
    ['人格倾向', Object.entries(development.traits).map(([key,data])=>({key,...data})), row => ({
      title: traitNames[row.key], detail: '设定值 ' + percent(row.baseline) })],
    ['能力判断', development.capabilities, row => ({ title: values(label(row.kind),row.skill,row.topic), detail: values('预期把握 ' + percent(row.estimate),
      row.samples + ' 次独立行动',row.sources.map(source=>label(source.domain)+' '+source.outcomeId).join('、'),when(row.at)) })],
    ['后天行动偏好', development.preferences, row => ({title: values(row.topic,row.skill,label(row.kind)),detail: values('再次选择倾向 ' + percent(row.confidence),
      '愿意 ' + row.support + ' 次','不愿意 ' + (row.samples - row.support) + ' 次',row.sources.map(item=>item.sourceId).join('、'))})],
    ['行动预期', cognition.predictions, row => ({title:values(label(row.kind),row.expectation),detail: values('预期概率 ' + percent(row.predicted),
      row.outcome ? label(row.outcome) : '等待反馈',row.outcomeId && '结果来源 ' + row.outcomeId)})],
    ['反馈后的修正', development.history, row => ({title:values(label(row.domain),label(row.status)),detail:values(row.observation,
      row.reporter && '报告者 ' + row.reporter, row.changes.effective ? '能力估计 ' + percent(row.changes.estimateBefore) + ' → ' + percent(row.changes.estimateAfter) : '本条未改变能力估计',
      '原决定 ' + row.choiceEventId, '结果来源 ' + row.sourceId,when(row.at))})],
    ['社会判断与反证',hypotheses,row=>({title:values(label(row.subject),mentalFields[row.field],row.value),detail:values(row.active?'暂定采纳':'已受反证',
      '置信度 ' + percent(row.confidence),row.evidence.map(item=>values(item.weight<0?'反证':'支持',label(item.origin),'「' + item.quote + '」',item.sourceId)).join(' / '))})],
    ['我的记忆', profile.memories, row => ({ title: row.body, detail: values('版本 ' + row.version, (row.sources || []).map(source => values(source.speakerName || source.speaker, when(source.at), source.id)).join('、')) })],
    ['对他人的理解', profile.relationships, row => ({ title: values(label(row.subject), row.text),
      detail: values(row.belief && '判断 ' + row.belief,
        row.desire && '愿望 ' + row.desire, row.intention && '意图 ' + row.intention, row.emotion && '情绪 ' + row.emotion) })],
    ['兴趣与承诺', profile.goals, row => ({ title: row.text, detail: values(label(row.kind), label(row.status), when(row.dueAt) && '到期 ' + when(row.dueAt)) })],
    ['形成的习惯', profile.habits, row => ({ title: row.text, detail: values(row.active ? '习惯已形成' : '观察中', '强度 ' + percent(row.strength), '支持 ' + row.supporting + ' 次', '反证 ' + row.opposing + ' 次', when(row.at)) })],
    ['自传与成长', profile.narrative, row => ({ title: row.text, detail: values(row.active ? '采纳中' : '已撤回', when(row.at)) })],
    ['最近的决定', profile.decisions, row => ({ title: values(label(row.participation), row.reason),
      detail: values(label(row.audience) && '面向 ' + label(row.audience), when(row.at)) })],
    ['主动发言记录', profile.actions, row => ({ title: row.text, detail: values(row.reason, label(row.status), when(row.dueAt)) })],
  ]
  byId('companion-state').replaceChildren(focus, status, drives, ...sections.map(([title, rows, describe]) =>
    evidenceList(title, rows || [], describe, false)))
}

export function companionPanel({ getSession, getRole, notice }) {
  const section = byId('companion-profile')
  const status = byId('profile-status')
  const openChat = byId('companion-open')
  const refresh = byId('profile-refresh')
  const identity = byId('identity-editor')
  const form = byId('identity-form')
  const popups = new Map()
  let generation = 0
  let identityVersion
  let dirty = false
  const current = (session, role, version) => getSession() === session && getRole()?.id === role.id && generation === version
  function fill(snapshot, traits) {
    for (const key of ['selfDescription', 'principles', 'interests', 'longTermGoals', 'publicLongTermGoals', 'baselineValence',
      'baselineArousal', 'quietStart', 'quietEnd', 'timeZone']) {
      const value = snapshot[key]
      form.elements[key].value = Array.isArray(value) ? value.join('\n') : value ?? ''
    }
    for (const trait of Object.keys(traitNames)) form.elements[trait].value = traits[trait].baseline
    form.elements.routineEnabled.checked = snapshot.routineEnabled === true
    form.elements.initiativeEnabled.checked = snapshot.initiativeEnabled === true
    identityVersion = snapshot.version
    dirty = false
  }
  async function load(role) {
    const session = getSession()
    const version = ++generation
    if (!session || !role) return
    status.textContent = '读取中…'
    try {
      const profile = await request(session, '/roles/' + encodeURIComponent(role.id) + '/companion')
      if (!current(session, role, version)) return
      renderProfile(profile)
      fill(profile.identity, profile.cognition.development.traits)
      identity.hidden = false
      status.textContent = ''
    } catch (error) {
      if (current(session, role, version)) status.textContent = error.message
    }
  }
  function select(role) {
    generation++
    section.hidden = !role
    openChat.hidden = !role
    identity.hidden = true
    identity.open = false
    form.reset()
    form.querySelector('button').disabled = false
    dirty = false
    byId('companion-state').replaceChildren()
    if (role) {
      byId('profile-title').textContent = role.name + '的近况'
      void load(role)
    }
  }
  form.addEventListener('input', () => { dirty = true })
  refresh.addEventListener('click', () => {
    if (!dirty || window.confirm('刷新会重新载入角色设置，放弃未保存的编辑吗？')) void load(getRole())
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const session = getSession()
    const role = getRole()
    if (!session || !role) return
    const version = generation
    const body = Object.fromEntries(new FormData(form))
    for (const key of ['principles', 'interests', 'longTermGoals', 'publicLongTermGoals']) body[key] = lines(body[key])
    for (const key of ['baselineValence', 'baselineArousal', 'quietStart', 'quietEnd']) body[key] = Number(body[key])
    body.temperament = {}
    for (const trait of Object.keys(traitNames)) {
      body.temperament[trait] = Number(body[trait])
      delete body[trait]
    }
    body.routineEnabled = form.elements.routineEnabled.checked
    body.initiativeEnabled = form.elements.initiativeEnabled.checked
    body.expectedVersion = identityVersion
    form.querySelector('button').disabled = true
    try {
      await request(session, '/roles/' + encodeURIComponent(role.id) + '/companion', { method: 'PATCH', body })
      if (!current(session, role, version)) return
      notice('角色设置已保存。')
      await load(role)
    } catch (error) {
      if (current(session, role, version)) status.textContent = error.message
    } finally {
      if (getRole()?.id === role.id) form.querySelector('button').disabled = false
    }
  })
  openChat.addEventListener('click', () => {
    const role = getRole()
    if (!role || !getSession()) return
    for (const popup of popups.keys()) if (popup.closed) popups.delete(popup)
    const existing = [...popups].find(([, item]) => item.roleId === role.id)
    if (existing) { existing[0].focus(); return }
    const url = new URL('/companion', location.origin)
    url.searchParams.set('role', role.id)
    const popup = window.open(url, '_blank', 'popup,width=410,height=670,resizable=yes,scrollbars=yes')
    if (popup) popups.set(popup, { roleId: role.id })
    else notice('浏览器阻止了同伴小窗，请允许此站点打开弹窗。', 'error')
  })
  return { select, reset() {
    for (const popup of popups.keys()) if (!popup.closed) popup.postMessage({ type: 'companion-disconnect' }, location.origin)
    popups.clear()
    select(null)
  } }
}
