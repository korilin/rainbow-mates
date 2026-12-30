const actionBlock = /(?:^|\n)<rainbow-action>\s*([\s\S]*?)\s*<\/rainbow-action>/

export const chatActionInstructions = [
  '这是你的聊天线程。闲聊、讨论、澄清、进度询问直接用简短文字回答。不要在这里运行命令、编辑文件或操作桌面。',
  '需要实际执行时选择 work，由服务端核验范围并创建或更新任务。可以同时发言，或保持沉默。实际结果以独立回执为准。',
  '任务写入范围受工作区权限限制。参考本人已有任务 ID 和版本决定是否复用，不代替其他成员接受任务。'
].join('\n')

export function parseChatAction(output) {
  const match = actionBlock.exec(output)
  if (!match) return { text: output }
  const text = (output.slice(0, match.index) + output.slice(match.index + match[0].length)).trim()
  try {
    const value = JSON.parse(match[1])
    const instructions = typeof value.instructions === 'string' && value.instructions.trim().slice(0, 4000)
    if (instructions && value.kind === 'start' && typeof value.title === 'string' && value.title.trim() && ['read', 'write'].includes(value.access)) {
      return { text, action: { kind: value.kind, title: value.title.trim().slice(0, 100), access: value.access, instructions } }
    }
    if (instructions && value.kind === 'update' && typeof value.taskId === 'string' && Number.isSafeInteger(value.version)) {
      return { text, action: { kind: value.kind, taskId: value.taskId, version: value.version, instructions } }
    }
  } catch { /* An invalid action cannot start or change a task. */ }
  return { text, error: '成员返回的任务操作格式无效。' }
}
