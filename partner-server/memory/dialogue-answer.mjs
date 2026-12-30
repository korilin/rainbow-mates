import { sourceScene } from './source-scene.mjs'
import { relationQuestion } from './relation-question.mjs'
import { dialogueQuestion, possibleAnswer, normalizeSlot, objectInReply, replyPairAllowed, semanticAsker } from './event.mjs'

const humanSource=row=>['role','user'].includes(row.kind)
export function inDialogue(root,q) {
  if (!humanSource(root) || !humanSource(q) || root.id===q.id || root.owner!==q.owner ||
    !root.space_id || root.space_id!==q.space_id || q.at>root.at || root.speaker===q.speaker ||
    sourceScene(root)?.replyIntent==='independent' || root.reply_to && root.reply_to!==q.id) return false
  const a=sourceScene(root), b=sourceScene(q)
  if (b?.members && !b.members.some(p=>p.id===root.speaker) || a?.members && !a.members.some(p=>p.id===q.speaker)) return false
  if (a?.audienceSource==='explicit' && a.audience!=='group' && a.audience!==q.speaker) return false
  return replyPairAllowed(root,q,root.body)
}

export function dialogueCandidates(root,history) {
  if (!root || !possibleAnswer(root.body) || history.dialogueComplete===false || sourceScene(root)?.replyIntent==='independent') return []
  const prior=history.rows ?? history
  const asker=semanticAsker(root,root.body,prior)
  return prior.filter(q=>(root.reply_to || q.at>=(history.since ?? -Infinity)) && dialogueQuestion(q.originalBody ?? q.body) && inDialogue(root,q) &&
    (!q.relationAnswered || root.reply_to===q.id) && (!asker.length || asker.includes(q.speaker)))
}

function exactSpan(text,field,limit=300) {
  const words=typeof field==='string' ? field : field?.text
  if (typeof words!=='string' || !words.trim() || words.trim()!==words || words.length>limit) return
  const at=typeof field==='object' && Number.isSafeInteger(field.start) ? field.start : text.indexOf(words)
  if (at<0 || text.slice(at,at+words.length)!==words || !(typeof field==='object' && Number.isSafeInteger(field.start)) &&
    text.indexOf(words,at+1)>=0) return
  return {text:words,start:at,end:at+words.length}
}

const data=row=>({id:row.id,speaker:row.speaker_name,at:row.at,text:row.originalBody ?? row.body})
function singleAnswer(text,label) {
  const sentence=text.trim()
  if (!sentence || sentence.length>1600 || /[。；;！？!?\n].+/su.test(sentence.replace(/[。；;！？!?]+$/u,''))) return
  const stem=sentence.replace(/[。！!.]+$/u,'').trim()
  const lead=/^(?:回(?:答|复|应)?|答复|关于|针对)([^，,：:]{1,64})[，,：:]\s*/u.exec(stem)
  const content=lead && label && lead[1].includes(label) ? stem.slice(lead[0].length) : stem
  return {passage:sentence,value:content}
}

export function dialogueScene(root,history,page) {
  const choices=dialogueCandidates(root,history)
  if (!choices.length) return
  // Bound incidental history independently of the source being processed.
  // Keep every candidate ID, so a truncated context cannot create false uniqueness.
  const perQuestion=Math.floor(16000/choices.length)
  const questions=choices.map(q=>{
    const info=data(q)
    if (info.text.length<=perQuestion) return {...info,asked:relationQuestion(info.text)}
    return {...info,text:info.text.slice(-perQuestion),truncated:true}
  })
  const utterance=data(root)
  if (page) {
    utterance.start=page.start
    utterance.text=utterance.text.slice(page.start,page.end+1200)
  }
  return {questions,utterance,replyTo:root.reply_to}
}

export function bindAnswer(root,history,page,draft) {
  if (!Array.isArray(draft?.choices)) return
  const choices=dialogueCandidates(root,history)
  if (draft.choices.length!==choices.length) return
  const votes=new Map(draft.choices.map(v=>[v?.id,v?.status]))
  if (!choices.every(q=>['answer','unrelated'].includes(votes.get(q.id)))) return
  const chosen=choices.filter(q=>votes.get(q.id)==='answer')
  const parent=chosen[0]
  if (chosen.length!==1 || draft.questionId!=null && draft.questionId!==parent.id) return
  if (parent.at===root.at && !root.reply_to && !/(?:刚才|刚刚|之前|刚问|earlier)/iu.test(root.body)) return
  const question=parent.originalBody ?? parent.body
  const shape=relationQuestion(question)
  const whole=singleAnswer(root.body,shape?.relation)
  const object=exactSpan(question,draft.object ?? shape?.object), relation=exactSpan(question,draft.relation ?? shape?.relation)
  const passage=exactSpan(root.body,whole?.passage ?? draft.passage,1600)
  const value=exactSpan(root.body,draft.value ?? whole?.value)
  if (!object || !relation || !passage || !value || object.start<relation.end && object.end>relation.start ||
    value.start<passage.start || value.end>passage.end || page && (passage.start<page.start || passage.start>=page.end) ||
    !objectInReply(object.text,passage.text,question) || /[？?]/u.test(passage.text)) return
  // A correct substring can still reverse a report (“不是证书过期了”).
  // Keep the full sentence in the citation and its qualifications in the value.
  if (root.body.slice(0,passage.start).trimEnd().match(/[^。；;！？!?\n]$/u) ||
    !/[。；;！？!?\n]$/u.test(passage.text) && /^[^。；;！？!?\n]/u.test(root.body.slice(passage.end).trimStart())) return
  const content=passage.text.replace(/^(?:回(?:答|复|应)?|答复|关于|针对)[^，,：:]{1,64}[，,：:]\s*/u,'')
  const qualifiers=content.match(/不是|并非|没有|还没|不会|不确定|不一定|不能|可能|估计|似乎|或许|猜|推测|听说|据说|据称|倾向|大概|如果|只有|除非|应该|怀疑|认为|尚未|并未|\b(?:not|maybe|possibly|probably|unless|if)\b/giu) ?? []
  if (qualifiers.some(word=>!value.text.includes(word))) return
  if (shape && (normalizeSlot(shape.object)!==normalizeSlot(object.text) || normalizeSlot(shape.relation)!==normalizeSlot(relation.text))) return
  if (choices.some(q=>{
    if (q===parent) return false
    const other=relationQuestion(q.body)
    return other && normalizeSlot(other.relation)===normalizeSlot(relation.text) &&
      (!root.body.includes(object.text) || other.object===object.text || root.body.includes(other.object))
  })) return
  return {answerId:root.id,parent,object,relation,passage,value}
}
