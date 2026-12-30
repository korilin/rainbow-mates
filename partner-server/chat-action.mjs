const actionBlock = /(?:^|\n)<rainbow-action>\s*([\s\S]*?)\s*<\/rainbow-action>/

export const chatActionInstructions = [
  '这是你的聊天线程。闲聊、讨论、澄清、进度询问直接用简短文字回答。不要在这里运行命令、编辑文件或操作桌面。',
  '需要实际执行工作时可返回动作块，由角色服务执行。可以保持沉默，同时更新自己的任务。',
  '<rainbow-action>{"kind":"start","title":"任务标题","instructions":"自己的具体职责和已授权范围","access":"read"}</rainbow-action>',
  'access 使用 read 或 write。需要修改工作目录时用 write；会话权限仍由用户控制。多人收到同一消息时，按职责选自己负责的独立部分，不重复领其他成员的工作。',
  '群里的新事实或要求影响你正在做的工作时，可以自行更新自己的任务。附上真实任务 ID，说明新情况如何改变做法。问进展可以只回复状态。',
  '<rainbow-action>{"kind":"update","taskId":"任务真实 ID","version":1,"instructions":"用户要求的修改内容"}</rainbow-action>',
  '每轮最多输出一个动作块。提交动作时用将来时说明下一步，应用负责确认任务已创建或更新。',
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
