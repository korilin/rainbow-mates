import { reminderWords } from './due-reminder.mjs'
import { createHash } from 'node:crypto'
import { canRephrase, readExpression, expressionInstructions, formatQuestionAnswers } from './expression.mjs'
import { reviewedAnswers } from './present-answer.mjs'
import { visibleExperience } from './public-experience.mjs'
import { boundedText, problem } from './protocol.mjs'
import { reminderOption } from './reminder.mjs'

export const outward = new Set(['speak', 'ask', 'work'])

export function publicSelf(service, role, scene, state, presentOnly=false) {
  const core = service.companion
  const { identity, affect, drives, development } = state ?? service.brain.context(role.id)
  const changes = development.history
    .filter((item) => item.changes.effective)
    .slice(0, 6)
    .map((item) => {
      const change = {
        activity: item.domain,
        outcome: item.status,
        before: item.changes.estimateBefore,
        after: item.changes.estimateAfter
      }
      if (item.domain === 'social' && core.mayDiscloseEvent(role.id, item.sourceId, scene)) {
        const source = core.eventFor(role.id, item.sourceId)
        change.evidence = { sourceId: source.id, quote: item.observation }
      }
      return change
    })
  return {
    roleId: role.id,
    name: role.name,
    personality: role.personality,
    selfDescription: identity.selfDescription,
    principles: identity.principles,
    interests: identity.interests,
    longTermGoals: identity.publicLongTermGoals ?? [],
    learned: visibleExperience(core, role.id, scene, development.preferences),
    affect,
    drives:{connection:drives.connection,curiosity:drives.curiosity,rest:drives.rest,duty:drives.duty},
    traits: development.traits,
    capabilities: development.activities.map(({ kind, samples, estimate }) => ({ kind, samples, estimate })),
    changes:presentOnly ? changes.filter(change=>change.evidence) : changes
  }
}

export const publicOptionsInstructions = (replies, selfQuestions = [], discussionQuestions = []) =>
  [
    '角色公开行动备选。依据本场合可用的材料，拟出自己可能真正愿意送达的不同话语或任务。此阶段只拟备选，稍后由本人决定，尚未发出或执行。',
    '只输出 JSON {"options":[...]}。给 0 至 5 项。若没有合适的公开行动可以留空，让本人倾听。可以给同类的多种不同做法。如有明确提问，备选中应有能直接回答它的内容。',
    '普通选项填 kind、topic、skill（简短能力名）；核对事实时请按下方事实选项及本人自述的格式填写。群里普通发言、私聊和任务都可以省略 audience：默认发给全群或私聊对方。需要点名时才填 audience，必须逐字复制 availableAudiences 中的接收人 ID，不能填自己的 ID 或显示名。任务交付给本场合，不用填执行人。自由交流时 speak/ask 填 text，是要原样发给现场的完整措辞；work 填 action，是实际交给执行器的任务参数，不写 text。',
    'replyToId 决定消息上显示的引用，独立于接收对象 audience 和触发你的现场。另起话题填 null；确实回应某条消息时，填 availableReplyTargets 中该消息的 id。省略采用 defaultReplyToId：收到提问时通常是当前原文，自主检查时为空。定时提醒可以独立送达或明确引用可见的原请求。不要为了发言而引用最近一条无关消息。work 选项的 replyToId 决定该任务交付时的引用。并行选择的发言单独决定自己的引用。',
    '任务 action 为 {"kind":"start","title":"核对排期","instructions":"具体授权范围与交付","access":"read"} 或 {"kind":"update","taskId":"现场给出的任务 ID","version":1,"instructions":"本次明确修订"}。工作主题和能力应与这一个任务一致。若既想回应某位在场者，也想开展或修订自己的工作，分别拟一条 speak/ask 和一条 work，由本人稍后选择其中任一项或两项。说话时只表达当下已知的事，任务结果等到实际交付再确认。',
    '每条 speak/ask 的 when 可填 independent 或 work_accepted。即使新工作没有获准也依然完全准确、仍想对原收件人说的观点、问题、已知事实，可填 independent。如果措辞声称刚开工、已改任务、正在执行本次修订，或依赖本次工作获准，必须填 work_accepted，只能随对应工作发送。同批有多项工作时用 workIndex 指定它在 options 中的下标（从 0 开始）；只有一项工作时可省略。工作获准从不证明执行完成。组合时省略 when 会等待工作获准。',
    '需要回忆时可用 memory_search。逐条核对所问对象、来源和答案。可以转述有依据的计划。只有独立证据才能确认已经发生。若某条记忆实际帮助形成一个选项，在该选项的 used 数组内列 {id,version,reason}，不用控制块。',
    'self 是自己可向本场合表达的资料。interests/principles/longTermGoals 是自己登记的兴趣、原则和可谈论的目标；提到具体兴趣时可直接说出其名称。learned 是经实际行动和本场合可用引文支持的后天倾向、练过的能力、习惯与经历。练过某事不等于已完成或精通它。changes 表示自己经历反馈后的判断变化。可结合当前谈话用第一人称交流，切勿补写未获得的经历细节。',
    'self.affect.valence 从 -1 到 1 表示本人现在的愉快程度，arousal 从 0 到 1 表示唤醒水平。self.drives 是此刻 0 到 1 的需要，rest 是休息需求或疲劳感，connection、curiosity、duty 分别是想联结、探索和履约的倾向。本人可以自行选择措辞表达这些感受、愿望和看法，也可以安静。数值不能证明某段过去、具体诱因或别人如何感受。perspective=self_present 时根据本人的状态和公开资料直接交流；self_development 时可结合有依据的匿名变化、公开习惯与练习来谈自己。other_present 指询问另一人，可向本人询问、对可见言行表达有保留的理解，或倾听。涉及外部事件的结果仍要用可核对的记录。',
    'recall.uncertainty 是本场合证据核查结果。若 recall.nextCursor 有值，用 memory_search 传相同的 recall.query 和 after=nextCursor 续读。多问题时在 recall.questions 中逐项阅读，每个游标只用于该项的 query。可以继续翻到没有游标。事实清单的未列完说明由服务端附加。自由交流的清单如未读完，partialNotice 填自己给对方的说明。',
    '当 recall.basis 为 advice，自行提出建议并表明尚待商定；general_knowledge 可以用通识解释、说明不确定或提出澄清。个人记忆、实际约定和履约结果仍按各自证据回答。',
    expressionInstructions(replies,selfQuestions,discussionQuestions)
  ].join('\n')

function usedMemories(raw, sent) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > 12) throw problem('选项的记忆引用无效。', 422)
  return raw.map(({ id, version, reason }) => {
    if (sent.get(id) !== version || !Number.isSafeInteger(version) || version < 1)
      throw problem('选项引用了未向该受众提供的记忆版本。', 422)
    return { id, version, reason: boundedText(reason, 400, '记忆用途') }
  })
}

function readOption(
  raw,
  { role, event, allowedKinds, addressee, availableAudiences, replyTargets, defaultReplyToId=null, replies, sent, disclosedVersion, selfQuestions=[], reviewedSelf, discussionQuestions=[], reviewedDiscussion, discussionBasis, taskAccess, tasks, hasUnread, reminderContext },
  workOptionId
) {
  if (!raw || !outward.has(raw.kind) || !allowedKinds.includes(raw.kind))
    throw problem('当前场合没有此类行动。', 422)
  const { kind } = raw
  const replyToId=raw.replyToId===undefined ? defaultReplyToId : raw.replyToId
  if (replyToId!==null && !replyTargets?.has(replyToId))
    throw problem('引用须选择 availableReplyTargets 中的同场消息 ID，或用 null 独立发言。',422)
  const defaultAudience = addressee()
  const audience = raw.audience === undefined ? defaultAudience : boundedText(raw.audience, 256, '接收对象')
  if (audience === role || addressee(audience) !== audience || (kind === 'work' && audience !== defaultAudience))
    throw problem(
      '本场合默认接收对象为 ' +
        defaultAudience +
        '。请省略 audience，或在发言/提问时从这些对象中逐字复制一个 ID：' +
        availableAudiences.join('、'),
      422
    )
  if (raw.when !== undefined && (kind === 'work' || !['independent', 'work_accepted'].includes(raw.when)))
    throw problem('发言的 when 仅支持 independent 或 work_accepted。', 422)
  if (raw.workIndex !== undefined && raw.when !== 'work_accepted')
    throw problem('只有依赖本次开工的发言才能指定 workIndex。', 422)
  if (raw.when === 'work_accepted' && !workOptionId)
    throw problem('work_accepted 发言须关联同一批次里有效的工作。多项工作时用 workIndex 指定其 options 下标。', 422)
  const facts = replies?.()
  const selfOnly = facts && kind==='speak' && ((raw.factId==='self' && raw.selfAnswers!==undefined) || (raw.factId==='discussion' && raw.discussionAnswers!==undefined))
  const fact = selfOnly ? {factId:raw.factId,statements:[],sections:[]} : facts && kind!=='work' ? facts.find(f=>f.factId===raw.factId && f.kind===kind) : null
  let personal,discussion
  if (raw.selfAnswers!==undefined) {
    if (!fact?.sections) throw problem('这里没有可以随事实选项回应的本人问题。',422)
    personal=reviewedAnswers(raw.selfAnswers,selfQuestions,reviewedSelf,'selfAnswers')
  }
  if (raw.discussionAnswers!==undefined) {
    if (!fact?.sections) throw problem('本次没有和事实一同提出的建议或通识问题。',422)
    discussion=reviewedAnswers(raw.discussionAnswers,discussionQuestions,reviewedDiscussion,'discussionAnswers')
  }
  let topic, skill, rendered, used
  if (facts && kind !== 'work') {
    if (!fact || Object.keys(raw).some(key => !['kind','audience','factId','paraphrase','when','workIndex','selfAnswers','discussionAnswers','replyToId'].includes(key)))
      throw problem('事实选项只选择已提供的 factId 与对应 kind，可另填 audience 与 when。正文和证据由服务端绑定。',422)
    topic = '核对本次问题'
    skill = kind === 'ask' ? '澄清问题' : '依据记录作答'
    rendered = {text:personal || discussion ? formatQuestionAnswers([...fact.sections,...(personal ?? []),...(discussion ?? [])].sort((a,b)=>a.questionIndex-b.questionIndex)) : fact.text}
    if (raw.paraphrase!==undefined) {
      const words=boundedText(raw.paraphrase,1200,'转述')
      const numbers=text=>JSON.stringify(text.match(/\d+/gu) ?? [])
      const entities=[...fact.text.matchAll(/「([^」]+)」/gu)].map(m=>m[1])
      if (!canRephrase(fact) || personal || discussion || /[<>]/u.test(words) ||
          numbers(words)!==numbers(fact.text) || entities.some(name=>!words.includes(name)))
        throw problem('转述必须保留单条证据的实体和数字，不可用于结果、冲突或引文。',422)
      rendered={text:words}
    }
    // Only versioned memories accrue recall credit. A quoted message and the calendar
    // keep their own evidence in the selected statement.
    used = [...new Map(fact.statements.filter(s=>s.memoryId).map(s => [s.memoryId+'@'+s.version,{id:s.memoryId,version:s.version,reason:'回答时引用' + s.type}])).values()]
    if (used.some(ref => !(disclosedVersion ? disclosedVersion(ref.id,ref.version) : sent.get(ref.id) === ref.version))) throw problem('事实引用版本不在本场合提供的资料中。',422)
  } else {
    topic = boundedText(raw.topic, 120, '选项主题')
    skill = boundedText(raw.skill, 120, '选项能力')
    used = usedMemories(raw.used,sent)
  }
  if (kind === 'work') {
    if (raw.text !== undefined || !raw.action || typeof raw.action !== 'object')
      throw problem('请选择具体的任务参数。', 422)
    if (raw.action.kind === 'update' && (!Number.isSafeInteger(raw.action.version) || raw.action.version < 1))
      throw problem('任务更新缺少有效版本。', 422)
    rendered = readExpression('<rainbow-action>' + JSON.stringify(raw.action) + '</rainbow-action>', kind)
    if (rendered.action.kind === 'start' && rendered.action.access === 'write' && taskAccess !== 'write')
      throw problem('本场合只允许只读任务。', 422)
    if (
      rendered.action.kind === 'update' &&
      !tasks.some((task) => task.id === rendered.action.taskId && task.version === rendered.action.version)
    )
      throw problem('要修改的任务及版本不在可更新的本人任务中。', 422)
    // For work the action itself names what is being practiced. A separate private label
    // must never transfer a verified release check to an unrelated build skill.
    skill = rendered.action.kind === 'start' ? rendered.action.title : rendered.action.instructions.slice(0, 120)
  } else if (!fact) {
    const words = boundedText(raw.text, 12000, '公开措辞')
    if (raw.action !== undefined || /<\/?(?:rainbow-|companion-decision)/iu.test(words))
      throw problem('公开措辞包含控制字段。', 422)
    rendered = readExpression(words, kind)
    if (kind === 'speak' && hasUnread?.()) {
      const notice = boundedText(raw.partialNotice,200,'未列完时给对方的说明')
      if (/<\/?(?:rainbow-|companion-decision)/iu.test(notice)) throw problem('清单说明中含有控制字段。',422)
      rendered.text += '\n' + notice
    }
  }
  const reminder=!fact && kind!=='work' && reminderOption(rendered.text,reminderContext,audience,raw.when)
  const contract = {
    kind,
    audience,
    replyToId,
    audienceSource:raw.audience===undefined ? 'channel' : 'explicit',
    ...(raw.when !== undefined && { when: raw.when }),
    ...(workOptionId && { workOptionId }),
    skill,
    topic,
    text: kind === 'work' ? '' : rendered.text,
    ...(rendered.action && { action: rendered.action }),
    ...(reminder && {reminder}),
    ...(fact && {factId:fact.factId, statements:fact.statements}),
    ...(fact && raw.paraphrase!==undefined && {canonical:fact.text}),
    ...(personal && {selfAnswers:personal}),
    ...(discussion && {discussionAnswers:discussion}),
    ...(discussionBasis && !fact && kind!=='work' && {basis:discussionBasis}),
    used
  }
  const optionId = createHash('sha256')
    .update(JSON.stringify([role, event.id, contract]))
    .digest('hex')
    .slice(0, 24)
  return { optionId, ...contract }
}

export async function prepareOptions(run, prompt, context) {
  const options = new Map()
  // These speech acts are always available in a factual turn. The private chooser
  // may answer, clarify, work or stay silent even if the public model proposes nothing.
  const grounded = () => (context.replies?.() ?? []).filter(f => context.allowedKinds.includes(f.kind))
    .map(f => readOption({kind:f.kind,factId:f.factId},context))
  let requestedSpeech
  if (context.reminder && context.allowedKinds.includes('speak') && context.availableAudiences.includes(context.reminder.requesterId)) {
    // Subject literal wording to the same validation as a model-drafted option.
    try {
      requestedSpeech=readOption({kind:'speak',audience:context.reminder.requesterId,text:reminderWords(context.reminder),
        topic:'到期提醒',skill:'按约提醒',replyToId:context.replyTargets?.has(context.reminder.sourceId) ? context.reminder.sourceId : null},context)
    } catch (error) { if (error.status!==422 && error.status!==502 && error.status!==400) throw error }
  }
  let issue
  for (let attempt = 0; attempt < 2; attempt++) {
    // The retry receives only public validation errors. No private appraisal ever goes back.
    let result
    try {
      result = await run(issue ? prompt + '\n请修正公开备选的错误：' + issue : prompt)
    } catch (error) {
      if (attempt && options.size && error?.name !== 'AbortError') break
      throw error
    }
    const errors = []
    try {
      const batch = JSON.parse(result.text.trim().replace(/^```(?:json)?\s*|\s*```$/gu, ''))
      if (!Array.isArray(batch?.options) || batch.options.length > 5)
        throw problem('请输出 options 数组，最多五项。', 422)
      if (context.reviewReminders) await context.reviewReminders(batch.options)
      if (context.reviewSelf && batch.options.some(option=>Array.isArray(option?.selfAnswers)))
        await context.reviewSelf(batch.options)
      if (context.reviewDiscussion && batch.options.some(option=>Array.isArray(option?.discussionAnswers)))
        await context.reviewDiscussion(batch.options)
      // Bind a conditional utterance to the exact task and version before private appraisal.
      // Array indices are local to this draft. Only the content-derived ID survives storage.
      const work = new Map()
      const declaredWork = batch.options.filter(option => option?.kind === 'work').length
      for (const [index, raw] of batch.options.entries()) {
        if (raw?.kind !== 'work') continue
        try {
          work.set(index, readOption(raw, context))
        } catch (error) {
          errors.push('第 ' + (index + 1) + ' 项：' + error.message)
        }
      }
      for (const [index, raw] of batch.options.entries()) {
        if (raw?.kind === 'work' && !work.has(index)) continue
        try {
          const dependency = raw?.when === 'work_accepted'
            ? (raw.workIndex === undefined && declaredWork === 1 ? [...work.values()][0] : work.get(raw.workIndex))
            : null
          const option = work.get(index) ?? readOption(raw, context, dependency?.optionId)
          options.set(option.optionId, option)
        } catch (error) {
          errors.push('第 ' + (index + 1) + ' 项：' + error.message)
        }
      }
    } catch (error) {
      errors.push(error.message)
    }
    if (!errors.length) break
    issue = errors.join(' ')
    if (attempt && !options.size && !grounded().length && !context.reminderContext) throw problem('未取得可校验的公开备选。' + issue, 502)
  }
  const final = new Map()
  for (const option of options.values()) {
    // A continuation on the repair turn can add evidence. Re-bind the selected
    // speech act to the final page set instead of preserving an outdated answer.
    if (option.factId && !['self','discussion'].includes(option.factId) && !context.replies()?.some(f => f.factId === option.factId && f.kind === option.kind)) continue
    if (!option.factId && option.used.some(ref => context.sent.get(ref.id) !== ref.version)) continue
    if (option.canonical && !context.replies().some(f=>f.factId===option.factId && f.text===option.canonical &&
      JSON.stringify(f.statements)===JSON.stringify(option.statements))) continue
    const current = option.factId ? readOption({kind:option.kind,factId:option.factId,paraphrase:option.canonical ? option.text : undefined,
      ...(option.audienceSource==='explicit' && {audience:option.audience}),when:option.when,selfAnswers:option.selfAnswers,discussionAnswers:option.discussionAnswers,replyToId:option.replyToId},context,option.workOptionId) : option
    final.set(current.optionId,current)
  }
  for (const option of grounded()) final.set(option.optionId,option)
  if (requestedSpeech) final.set(requestedSpeech.optionId,requestedSpeech)
  return [...final.values()].filter(option => !option.workOptionId || final.has(option.workOptionId))
}
