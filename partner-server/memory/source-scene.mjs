// The immutable scene belongs to an observed utterance. Task receipts and
// other non-conversational sources do not require a dialogue roster.
export function sourceScene(row) {
  return row?.scene ? JSON.parse(row.scene) : undefined
}

export function observedScene(event) {
  if (event.kind!=='message') return
  return {visibility:event.visibility,audience:event.audience,audienceKind:event.audienceKind,
    audienceSource:event.audienceSource,mentionIds:event.mentionIds,members:event.membersAtSend,
    ...(event.choiceEventId && {choiceEventId:event.choiceEventId}),
    ...(event.replyIntent && {replyIntent:event.replyIntent}),
    ...(event.disclosure && {disclosure:event.disclosure}),
    ...(event.directPeerId && {directPeerId:event.directPeerId})}
}
