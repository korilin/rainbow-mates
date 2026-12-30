import { deliveryStatus } from '../task-receipt.mjs'

export const judgmentInstructions = [
  '逐项核对每个候选与问题是否为同一对象、动作、时间和版本，日期需区分说话时间和计划时间。不能根据相似度直接回答。',
  'judgments:[{id,version,status,evidence:[{sourceId,quote}]}]。status 可为 supported/context/contradict/unknown。',
  'supported 和 contradict 要逐字引用本候选 sourceText[].body（sourceId 取 id）或 slots/times 中 evidence 的对应 quote。引用必要的上下文和答案，日期引用原时间短语。',
  '计划只能证明计划，口述只能证明有此报告。确定执行结果必须引用 verified_receipt 的原始凭证，交付与验收不等于其他任务成功。',
  '有冲突时列出反证。对象不同只算 context。未知或受限不猜测。'
].join('\n')

function grounded(row, proof) {
  if (typeof proof?.sourceId!=='string' || typeof proof.quote!=='string' || !proof.quote.trim() || proof.quote.length>2000) return false
  if (!row.sources.some(source=>source.id===proof.sourceId)) return false
  if (row.sourceText?.some(s=>s.id===proof.sourceId && s.body.includes(proof.quote))) return true
  return [...row.slots,...row.times].some(field=>field.evidence?.some(e=>
    e.sourceId===proof.sourceId && e.derivation!=='inferred' && e.quote?.includes(proof.quote)))
}

function receipt(row, evidence) {
  const c=row.claim
  if (row.kind!=='result' || c?.basis!=='verified_receipt' || !['success','failure'].includes(c.receiptStatus)) return false
  if (!evidence.some(e=>e.sourceId===c.sourceId && e.quote.includes(c.quote))) return false
  return c.sourceKind==='delivery' ? deliveryStatus(row.delivery?.state)?.[2]===c.receiptStatus : ['task','tool'].includes(c.sourceKind)
}

function adjudicate(row, judgment, plan) {
  const unknown={status:'unknown',evidence:[]}
  if (!judgment || !['supported','context','contradict'].includes(judgment.status)) return unknown
  if (judgment.status==='context') return {status:'context',evidence:[]}
  if (plan.unresolved || row.match?.pendingDate || row.reasons?.includes('unresolved_object_reference')) return unknown
  const proofs=judgment.evidence
  if (!Array.isArray(proofs) || !proofs.length || proofs.length>16 || !proofs.every(proof=>grounded(row,proof))) return unknown
  const evidence=proofs.map(({sourceId,quote})=>({sourceId,quote}))
  if (plan.want==='outcome' && (row.reasons?.includes('scope_requires_verification') || !receipt(row,evidence))) return {status:'context',evidence:[]}
  if (plan.want==='date' && !row.times.some(t=>(plan.answerRole ? t.role===plan.answerRole : t.role!=='spoken_at') && t.resolution==='resolved'
    && t.evidence.some(c=>evidence.some(proof=>proof.sourceId===c.sourceId && proof.quote.includes(t.rawText))))) return unknown
  return {status:judgment.status,evidence}
}

// Semantic judgments are scoped to exactly the rows delivered in this turn.
// The model cannot supply new claims, change versions, or fill in timestamps.
export function judgeEvidence(rows,judgments,plan={}) {
  const input=Array.isArray(judgments) ? judgments : []
  return rows.map(row=>{
    const matches=input.filter(item=>item?.id===row.id && item.version===row.version)
    const answerEvidence=adjudicate(row,matches.length===1 ? matches[0] : null,plan)
    return {...row,answerEvidence}
  })
}
