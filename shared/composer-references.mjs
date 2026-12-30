import { desktopMessageLimit, messageText } from './message-text.mjs'

export const inlineReferenceKinds = ['skill', 'plugin', 'conversation']
export const referenceLimit = 8

export const inlineReferenceName = name => name.trim().replace(/\s+/gu, ' ')

export function referenceTrigger(text, caret) {
  const prefix = text.slice(0, caret)
  const match = [...prefix.matchAll(/(?:^|[\s(（:：])([@$/])/gu)].at(-1)
  if (!match) return null
  const symbol = match[1]
  const start = match.index + match[0].length - 1
  const query = prefix.slice(start + 1)
  if (query.length > 180 || /[\r\n@$]/u.test(query) || symbol !== '@' && query.includes('/')) return null
  return { symbol, query, start, end: caret }
}

export function rebaseReferences(previous, next, spans) {
  if (!spans.length || previous === next) return spans
  let start = 0
  let oldEnd = previous.length
  let newEnd = next.length
  const shortest = Math.min(oldEnd, newEnd)
  while (start < shortest && previous[start] === next[start]) start++
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  const delta = newEnd - oldEnd
  return spans.flatMap(span => {
    if (span.end <= start) return [span]
    if (span.start < oldEnd) return []
    return [{ ...span, start: span.start + delta, end: span.end + delta }]
  })
}

export function referencesForSend(text, inlineReferences) {
  return { text: messageText(text, desktopMessageLimit), inlineReferences }
}

export function validReferenceOffsets(text, spans) {
  let previousEnd = 0
  for (const span of spans) {
    if (!span || typeof span.id !== 'string' || !inlineReferenceKinds.includes(span.kind) ||
        !Number.isInteger(span.start) || !Number.isInteger(span.end) ||
        span.start < previousEnd || span.start >= span.end || span.end > text.length) return false
    previousEnd = span.end
  }
  return true
}

export function matchesInlineReference(text, span, item) {
  return Boolean(item && typeof item.name === 'string' && item.kind === span.kind
    && (span.kind === 'conversation' ? span.symbol === '@' : ['@', '$', '/'].includes(span.symbol))
    && text.slice(span.start, span.end) === span.symbol + inlineReferenceName(item.name))
}
