import { deliveryStatus, receiptText } from '../task-receipt.mjs'
import { normalizeSlot } from './event.mjs'

// These fields are an attestation already issued by the server. Index the exact
// statement atomically with capture, without asking a model to paraphrase it.
export function deliveryOperation(root, receipt, previous) {
  const [,label,status] = deliveryStatus(receipt.state)
  const slot = (name,value) => ({slot:name,rawValue:value,normalizedValue:normalizeSlot(value),source:root,quote:value,derivation:'direct'})
  const iso = new Date(receipt.at).toISOString()
  const instant = role => ({role,rawText:iso,timezone:root.timezone,anchorSource:root.seq,startMs:receipt.at,endMs:receipt.at+1,
    precision:'instant',resolution:'resolved',source:root,quote:iso,derivation:'direct'})
  const slots = [slot('object',receipt.title),slot('object',receipt.taskId),slot('version','第'+receipt.version+'版'),
    slot('condition',receipt.attemptId),slot('condition','第'+receipt.attemptNumber+'次尝试'),slot('status',label)]
  for (const [entity] of receipt.title.matchAll(/(?:功能|项目|模块|feature)\s*[a-z0-9][a-z0-9_-]*/giu))
    if (entity!==receipt.title) slots.push(slot('object',entity))
  for (const action of ['上线','发布','发版','复盘','回顾']) if (receipt.title.includes(action)) slots.push(slot('action',action))
  if (receipt.reviewer) slots.push(slot('actor',receipt.reviewer))
  return {op:previous?'revise':'add',targets:previous?[previous]:[],sources:[root],root,eventIndex:0,body:receiptText(receipt),
    kind:'result',factKey:'delivery:'+receipt.taskId+':'+receipt.version+':'+receipt.attemptId,subject:'delivery',scope:'',
    cardinality:'single',evidence:'delivery',validUntil:null,importance:10,complexity:1,aliases:['任务交付','验收状态'],
    slots,times:[instant('occurred_at'),instant('spoken_at')],passage:{start:0,end:root.body.length},
    claim:{source:root,basis:status?'verified_receipt':'reported',quote:label}}
}
