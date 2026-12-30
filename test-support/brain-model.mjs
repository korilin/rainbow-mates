// Mock the two model sessions independently. The server creates an option ID only
// after validating the public output. The private proposal must read that ID back.
export const planning = (prompt) => prompt.startsWith('角色私有决策。')
export const drafting = (prompt) => prompt.startsWith('角色公开行动备选。')
export const offered = (prompt) =>
  JSON.parse(
    prompt
      .split('\n')
      .find((line) => line.startsWith('公开备选（'))
      .split('）：')[1]
  )

export function optionsReply(options) {
  return {
    text: JSON.stringify({
      options: options.map((option) => option.factId ? option : ({ topic: '当前交流', skill: option.kind, ...option }))
    })
  }
}

export function modelPlan(prompt, kind, updates = {}, optionId) {
  const make = (kind, utility, ref) => ({
    kind,
    ...(ref && { optionId: ref }),
    utility,
    identityFit: utility,
    effort: 1 - utility,
    confidence: utility,
    reason: '根据本次交流选择' + kind,
    expectation: '在下次可观察的行动中核对预期'
  })
  const option = optionId || offered(prompt).find((option) => option.kind === kind)?.optionId
  return {
    text: JSON.stringify({
      appraisal: { focus: '当前交流', goalRelevance: 0.5, socialDemand: 0.4 },
      ...updates,
      candidates: [make(kind, 1, option), make(kind === 'listen' ? 'defer' : 'listen', 0)]
    })
  }
}

export function modelReply(prompt, { kind, audience = 'group', text, action, used, updates }) {
  if (planning(prompt)) return modelPlan(prompt, kind, updates)
  return optionsReply(['speak', 'ask', 'work'].includes(kind) ? [{ kind, audience, text, action, used }] : [])
}
