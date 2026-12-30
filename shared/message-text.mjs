export const desktopMessageLimit = 24_000

export function messageText(value, limit = 64_000) {
  let issue
  if (typeof value !== 'string' || !value.trim()) issue = '请填写消息正文。'
  else if (value.length > limit) issue = '消息正文超过 ' + limit + ' 字符。'
  // SQLite text round trips require valid Unicode without an embedded NUL.
  else if (!value.isWellFormed() || value.includes('\0')) issue = '消息正文包含无法保存的字符。'
  if (issue) throw Object.assign(new Error(issue), { status: 400 })
  return value
}
