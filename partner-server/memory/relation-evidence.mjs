import { normalizeSlot, questionRecipients } from './event.mjs'
import { relationQuestion } from './relation-question.mjs'

const same = (left,right) => normalizeSlot(left)===normalizeSlot(right)
// A short answer can be restated when it is the whole assertion. If a
// surrounding clause adds qualifications or attribution, quote the answer
// verbatim so omissions cannot turn an estimate into a diagnosis.
function canRestate(reply, value, relation) {
  const at=reply.indexOf(value)
  if (at<0 || reply.indexOf(value,at+value.length)>=0 || !/^[\s。.!！]*$/u.test(reply.slice(at+value.length))) return false
  let before=reply.slice(0,at).trim()
  if (!before) return true
  if (before.includes(relation)) {
    const prefix=before.slice(0,before.indexOf(relation))
    if (!/^(?:(?:回(?:复)?|答(?:复)?|回答)?(?:你|您)?(?:刚才|刚刚|之前)?(?:问(?:到|起)?|提到)?的?|关于)$/u.test(prefix)) return false
    before=before.slice(prefix.length+relation.length)
  }
  return /^[，,：:\s]*(?:是|为)?[，,：:\s]*$/u.test(before)
}

// Only the version's bound antecedent can supply a missing subject. The
// respondent, the person asking, and the recipient are distinct event roles.
export function relationEvidence(row, plan, witness) {
  if (!witness?.replyId || !witness.replyBody || !['user','role'].includes(witness.sourceKind) ||
      !witness.speakerId || !Number.isSafeInteger(witness.start) || !Number.isSafeInteger(witness.end)) return []
  const {object,relation} = plan.relationQuestion
  const named = relationQuestion(witness.replyBody)
  if (named && (!same(named.object,object) || !same(named.relation,relation))) return []
  const reply = witness.body.slice(witness.start,witness.end)
  const cited = (type,raw,sourceId,body,derivation,start=0,end=body.length) => row.slots.find(slot=>slot.slot===type &&
    (raw==null || same(slot.rawValue,raw)) && slot.derivation===derivation && slot.evidence.some(e=>
      e.sourceId===sourceId && e.derivation===derivation && Number.isInteger(e.start) && Number.isInteger(e.end) &&
      e.start>=start && e.end<=end && e.quote===slot.rawValue && body.slice(e.start,e.end)===slot.rawValue))
  const target=cited('object',object,witness.replyId,witness.replyBody,'context')
  const label=cited('relation',relation,witness.replyId,witness.replyBody,'context')
  const valueSlot=cited('value',null,witness.sourceId,witness.body,'direct',witness.start,witness.end)
  if (!target || !label || !valueSlot || row.slots.filter(s=>s.slot==='value').length!==1) return []
  const question = {sourceId:witness.replyId,quote:witness.replyBody,start:0,end:witness.replyBody.length,derivation:'context'}
  const statement = {sourceId:witness.sourceId,quote:reply,start:witness.start,end:witness.end,derivation:'direct',
    speakerId:witness.speakerId,speakerName:witness.speakerName || witness.speakerId}
  const field = plan.expected
  let value = valueSlot.rawValue
  const binding = {object:target.rawValue,relation:label.rawValue,question,statement}
  if (field==='relation_respondent') value=statement.speakerName
  if (field==='relation_asker') {
    if (!witness.replySpeakerId) return []
    value=witness.replySpeakerName || witness.replySpeakerId
  }
  if (field==='relation_addressee') {
    const scene=witness.replyScene
    const members=scene?.members
    if (!members?.length) return []
    const recipients=scene.visibility==='direct' && scene.audienceSource==='channel' ? [scene.audience] :
      questionRecipients({body:witness.replyBody,scene:JSON.stringify(scene)},members)
    if (!recipients.length || recipients.some(id=>!members.some(member=>member.id===id))) return []
    value=recipients.map(id=>members.find(member=>member.id===id).name || id).join('、')
  }
  if (!canRestate(reply,valueSlot.rawValue,label.rawValue)) binding.qualified=true
  return [{field,value,binding,sources:[question,statement]}]
}
