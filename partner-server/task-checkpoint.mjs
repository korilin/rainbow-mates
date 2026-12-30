// These envelopes belong to the server, including malformed or unfinished model output.
// Preserve the surrounding report and never replay an embedded task as chat content.
const controls=/<(rainbow-action|rainbow-memory|companion-decision)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<\/?(?:rainbow-action|rainbow-memory|companion-decision)\b[^>]*(?:>|$)/giu
const clean = value => typeof value === 'string' ? value.replace(controls,'').trim() : ''
const unique = values => [...new Set(values)].slice(-24)
const rows = (values,key) => [...new Map(values.map(value=>[value[key],value])).values()].slice(-32)
const actionable = item => ['command','changes','tool','web','asset'].includes(item.kind)
const succeeded = item => item.status==='completed' && item.isError!==true &&
  (item.kind!=='command' || item.exitCode===0) && (item.exitCode===undefined || item.exitCode===0)

// A checkpoint can cite a raw runtime call ID. Stored citations also include the execution attempt.
export function taskCheckpoint(task,message,{now,revisions,outcome,proposed,previous,acceptance}={}) {
  const attemptId=message.id
  const same=previous?.attemptId===attemptId && previous.revision===revisions
  const current=same ? previous : undefined
  const raw=(message.activity ?? []).filter(actionable)
  const ref=id=>'tool:'+attemptId+':'+id
  const lookup=new Map()
  for (const item of raw) {
    lookup.set(item.id,item)
    lookup.set(ref(item.id),item)
  }
  const artifacts=raw.filter(item=>succeeded(item) && item.kind==='asset' && clean(item.path))
  const locate=citation=>lookup.get(citation) ?? artifacts.find(item=>item.path===citation)
  const normalized=citation=>locate(citation) ? ref(locate(citation).id) : null
  const completed=(proposed?.completed ?? []).flatMap(step=>{
    const item=locate(step.evidence)
    return item && succeeded(item) ? [{step:step.step,evidence:ref(item.id)}] : []
  })
  const effects=raw.filter(item=>['command','changes','tool'].includes(item.kind)).map(item=>({
    action:item.label || item.kind,status:succeeded(item)?'confirmed':'uncertain',evidence:ref(item.id)
  }))
  for (const effect of proposed?.effects ?? []) {
    const evidence=normalized(effect.evidence)
    effects.push({...effect,evidence:evidence ?? effect.evidence,
      status:evidence && succeeded(locate(effect.evidence)) && effect.status==='confirmed'?'confirmed':'uncertain'})
  }
  const goal=task.revisions?.find(row=>row.version===revisions)?.instructions ?? task.instructions
  const result=clean(message.text)
  // Only an executor receipt for the exact command chosen by the requester before this revision
  // can attest to its acceptance criterion. Model-authored claims and arbitrary tool successes cannot.
  const check=acceptance && raw.find(item=>item.kind==='command' && item.label===acceptance.command && succeeded(item))
  const remaining=(proposed?.remaining ?? current?.remaining ?? []).map(clean).filter(Boolean)
  const blockers=unique([...(proposed?.blockers ?? current?.blockers ?? []),...(message.error?[message.error]:[])].map(clean).filter(Boolean))
  const verified=Boolean(check && !remaining.length && !blockers.length && !proposed?.next &&
    (proposed?.completed?.length ?? 0)===completed.length && effects.every(e=>e.status==='confirmed'))
  return {
    schemaVersion:2,version:same?current.version:(previous?.version ?? 0)+1,attemptId,revision:revisions,at:now,
    outcome:outcome==='finished' ? verified?'done':'unverified' : outcome, goal,
    ...(acceptance && {acceptance:{...acceptance,evidence:check?ref(check.id):null}}),
    completed:rows(completed,'evidence'),effects:rows(effects,'evidence'),remaining,blockers,
    next:proposed?.next ?? null,artifacts:unique(artifacts.map(item=>item.path)),evidence:unique(raw.map(item=>ref(item.id))),
    ...(result && {result})
  }
}

export function checkpointContext(task) {
  if (!task?.checkpoint) return ''
  return '已提交的任务检查点。按最新要求继续，先核对尚未确认的外部动作。\n'+JSON.stringify(task.checkpoint)
}
