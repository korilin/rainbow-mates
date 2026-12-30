import { contextualBody, normalizeSlot } from './event.mjs'

const speechKinds = new Set(['user','role'])

// The speaker slot is created by the server from the root envelope. Context sources,
// the proposed subject and a name copied into body cannot identify the witness.
function statementSource(row) {
  const speakers=row.slots?.filter(field=>field.slot==='speaker' && field.derivation==='metadata') || []
  if (speakers.length!==1) return
  const [field]=speakers
  const proof=field.evidence?.filter(item=>item.derivation==='metadata')
  if (proof?.length!==1) return
  const source=row.sources.find(s=>s.id===proof[0].sourceId && s.speaker && normalizeSlot(s.speaker)===field.normalizedValue)
  if (source && (!row.origin || row.origin.sourceId===source.id)) return source
}

function sentence(root, passage) {
  if (!passage) return root.body
  const quote=root.body.slice(passage.start,passage.end)
  const before=root.body.slice(0,passage.start).match(/[^。；;！？!?\r\n]*$/u)[0]
  const after=/[。；;！？!?\r\n]$/u.test(quote) ? '' : root.body.slice(passage.end).match(/^[^。；;！？!?\r\n]*[。；;！？!?]?/u)[0]
  return before+quote+after
}

function indirect(text) {
  return /[？?]|是否|是不是|有没有|能否|可否|吗(?:[，,。！!]|$)|听说|据说|据称|听.{0,16}说|转述|转达|传闻|援引|引用|说[过的：:]|表示|告诉|认为|可能|也许|假如|如果|根据|据.{1,24}(?:的|称)|按.{1,30}(?:排期|计划|安排)|[^我]说.{0,20}(?:改|调|延|推|提)|\b(?:according to|said|says|reportedly|heard|if|whether|maybe)\b/iu.test(text)
}

function samePlan(row,event,text,prior) {
  if (!/改(?:到|成|至|为|期|在|了|时间)|调整|推迟|延期|提前|取消|变更|更新|重新安排|\b(?:reschedul\w*|postpon\w*|mov(?:ed|ing)|chang(?:ed|ing)|cancel\w*)\b/iu.test(text)) return false
  const objects = row.slots.filter(f=>f.slot==='object' && f.derivation!=='inferred')
  const named=event.slots.filter(f=>f.slot==='object' && f.source.id===event.root.id && f.derivation==='direct' &&
    objects.some(old=>old.normalizedValue===f.normalizedValue))
  const lead=normalizeSlot(text).replace(/^(?:更正|更新通知|最新安排|update)[：:,，]/u,'')
  const directLead=Boolean(event.alignment && named.length) || named.some(f=>lead.startsWith(f.normalizedValue)) ||
    /^(?:我|我们|现(?:在|在此)?(?:将|把|决定)|决定(?:将|把)|i(?:am|will|have)|we(?:are|will|have))/iu.test(lead)

  const reply=event.root.reply_to===prior.id
  const actions=row.slots.filter(f=>f.slot==='action' && f.derivation!=='inferred')
  const current=event.slots.filter(f=>f.slot==='action' && f.derivation!=='inferred')
  if (actions.length && (!current.length && !reply || current.some(f=>!actions.some(old=>old.normalizedValue===f.normalizedValue)))) return false
  if (event.times.some(t=>t.role!=='spoken_at' && (t.source.id!==event.root.id || t.derivation!=='direct'))) return false
  return named.length>0 && directLead || reply && !event.slots.some(f=>f.slot==='object' &&
    objects.length && !objects.some(old=>old.normalizedValue===f.normalizedValue))
}

// Destructive edits concern one witnessed event. Idle organization can coalesce
// duplicate representations of the same passage, never retire another statement.
export function canReviseStatement(old,event,{organizing,op,publishedRecall}) {
  const {root,passage}=event
  const text=sentence(root,passage)
  if (op==='merge' && (!passage || old.some(row=>row.origin?.sourceId!==root.id) ||
    Math.max(passage.start,...old.map(row=>row.origin.start))>=Math.min(passage.end,...old.map(row=>row.origin.end)))) return false
  return old.every(row=>{
    const prior=statementSource(row)
    if (!prior || row.kind!==event.kind) return false
    if (prior.id===root.id) {
      if (!row.origin || !passage || passage.start>=row.origin.end || row.origin.start>=passage.end) return false
      return row.slots.filter(f=>f.derivation==='direct' && f.evidence?.some(q=>q.sourceId===root.id)).every(oldField=>
        event.slots.some(f=>f.slot===oldField.slot && f.normalizedValue===oldField.normalizedValue && f.source.id===root.id && f.derivation==='direct')) &&
        row.times.filter(t=>t.role!=='spoken_at' && t.evidence?.some(q=>q.sourceId===root.id && q.derivation==='direct')).every(oldTime=>
          event.times.some(t=>t.role===oldTime.role && t.rawText===oldTime.rawText && t.source.id===root.id && t.derivation==='direct'))
    }
    if (organizing || op==='merge' || !speechKinds.has(root.kind) || prior.kind!==root.kind ||
        prior.speaker!==root.speaker || root.at<prior.at || indirect(text)) return false
    if (root.kind==='role' && publishedRecall?.({sourceId:root.id,speakerId:root.speaker,body:root.body})) return false
    return row.kind!=='plan' || samePlan(row,event,text,prior)
  })
}

export function independentStatement(event,{importance,complexity,factKey},publishedRecall) {
  const {root,passage}=event
  const text=sentence(root,passage)
  const secondary=speechKinds.has(root.kind) && (indirect(text) ||
    root.kind==='role' && publishedRecall?.({sourceId:root.id,speakerId:root.speaker,body:root.body}))
  // The proposed summary could import private context or conflate an older account.
  // Publish only current words, direct fields, and times anchored to this observation.
  const slots=event.slots.filter(f=>f.source.id===root.id && (f.derivation==='metadata' ||
    f.derivation==='direct' && (!secondary || ['object','action'].includes(f.slot))))
  const times=event.times.filter(f=>f.source.id===root.id && f.anchorSource===root.seq &&
    (f.role==='spoken_at' || !secondary && f.derivation==='direct' && !f.anchorEvidence))
  const quote=passage ? root.body.slice(passage.start,passage.end) : root.body
  return {...event,op:'add',targets:[],sources:[root],kind:secondary?'experience':event.kind,
    body:contextualBody((secondary?text:quote).slice(0,12000).replace(/[\uD800-\uDBFF]$/u,''),times),factKey,subject:root.speaker.normalize('NFKC').toLowerCase(),scope:root.scope || '',
    cardinality:'multiple',evidence:'unverified',validUntil:null,aliases:[],importance,complexity,slots,times}
}
