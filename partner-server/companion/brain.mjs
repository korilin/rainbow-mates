import { clamp, observedSource, problem, token } from './protocol.mjs'

const hour = 3_600_000
const rounded = (n) => Math.round(n * 1000) / 1000
const unit = (n, otherwise = 0.5) => (Number.isFinite(n) ? clamp(n, 0, 1) : otherwise)
const signed = (n) => (Number.isFinite(n) ? clamp(n, -1, 1) : 0)
const label = (value, size) => (typeof value === 'string' ? value.trim().slice(0, size) : '')
const towards = (value, target, elapsed, halfLife) => target + (value - target) * 0.5 ** (elapsed / halfLife)
const needs = ['connection', 'curiosity', 'rest', 'duty']
const active = new Set(['speak', 'ask', 'work'])
const internal = new Set(['listen', 'reflect', 'defer'])
const interpersonal = new Set(['speak', 'ask'])
// Positive values reduce the corresponding need, negative ones indicate expenditure.
const relief = {
  speak: { connection: 0.9, curiosity: 0.05, rest: -0.5, duty: 0.1 },
  ask: { connection: 0.55, curiosity: 0.9, rest: -0.45, duty: 0.2 },
  work: { connection: -0.15, curiosity: 0.45, rest: -0.9, duty: 1 },
  listen: { connection: 0.1, curiosity: 0.1, rest: 0.55, duty: -0.05 },
  reflect: { connection: -0.05, curiosity: 0.7, rest: 0.15, duty: 0.15 },
  defer: { connection: -0.2, curiosity: -0.15, rest: 0.85, duty: -0.35 }
}
const traitForAction = { speak: 'sociability', ask: 'openness', work: 'persistence', reflect: 'openness' }

export const plannerInstructions = [
  '在当前角色的立场，提出这个时刻真正不同且可行的选择。根据原始谈话、自己的兴趣、能力、他人可能的意图与尚未核实的证据，估计每种选择的意义和可观察的预期。只给可核对的简短依据，勿记录隐式思考过程。',
  '输出 JSON {"appraisal":{"focus":"此刻真正关心的事","uncertainty":0.5},"candidates":[{"kind":"ask","optionId":"复制公开备选中想问的那一项的真实 ID","reason":"具体缘由","expectation":"可见的后续反应","effort":0.3,"confidence":0.7},{"kind":"listen","reason":"同伴可能还在说明","expectation":"后续发言将提供细节","effort":0.1,"confidence":0.5}]}。例子只说明格式。',
  'candidates 提出 2 到 6 项、至少两种 kind，至少含 listen、reflect 或 defer（倾听、反思、延后）。对想说的话、提问、工作，可各选多项公开备选；每项仅写其 kind 和 optionId 以及评价，不重复 topic/skill/audience/text/action。没有想采取的公开行动，可以只给不同的内部行动。按本人最终意愿从强到弱排列，服务端执行第一项获准的候选。综合自己的经历、关系、情绪、任务、精力和对话节奏自行取舍，@ 只提供注意线索。effort 是代价，confidence 是该选项原有目标达成的概率：任务看选中事项的验收，提问看这个具体问题是否获答。私有理由与预期不能改写所选目标。都是 0..1。可加与真实目标相符的 goalKey。',
  '若公开选项有 canonical，比较 text 与 canonical，只有两者完全等义且无新增承诺、推断、删减或改变时间、对象、来源、状态时才能引用该项，并在候选中填 equivalent:true。否则选择其他选项。这也适用于联合发言。',
  '本人独立选择是否说话和是否工作。要一边工作一边发言，就在 work 候选内额外填 speechOptionId，引用同一公开表中的一条 speak 或 ask；对方和原话取自这条引用。发言的 when 随公开选项固定。independent 可在工作被拒时独立送达；work_accepted 必须与所指工作同时选中。省略 when 时联合发言等待工作获准。可以比较同一个任务单独执行、执行并发言、只发言或安静的效果。联合候选的 effort 衡量整体，confidence/expectation 衡量工作，可用 speechConfidence/speechExpectation 分别评估发言收到回应的把握与预期。',
  '现场轮数与发言次数是交流节奏的线索。结合个人精力、对话内容、对方是否在问你、你的义务与兴趣，决定是否继续深谈、开工或安静，轮数本身不决定行动。',
  'appraisal.goalImpact 是这条观察对既有目标的阻碍或帮助，范围 -1..1；goalRelevance、novelty、uncertainty、socialDemand 均为 0..1。明确请求、抄送、向全群表达观点可以产生不同的 socialDemand。不要默认每句都是向用户或向你提问。',
  '如果本条是对你以往公开行动的直接回应，appraisal.feedback 可写 {status:"success"或"failure",quote:"对方在本条中明确证实或否定原来预期的原话"}。沉默和一般转述不能当作证实。',
  '若自己的真实体验改变你对当时那种做法的偏好，可写 appraisal.preferenceEvidence={stance:"support"或"challenge",sourceIds:["亲自做过的选择、发出的消息或当前有效结果的事件 ID"]}。服务端从亲历读取行动种类、具体技能和话题。support 表示愿意再这样做，challenge 表示更不愿意。此项可省略。能力把握按同一行动类别、技能和话题的实际回执独立计算；工具步骤完成只能提供暂定线索。'
].join('\n')

function restState(identity, goals, now) {
  const open = goals.filter((goal) => goal.status === 'open' && (!goal.expiresAt || goal.expiresAt > now))
  const urgency = Math.max(
    0,
    ...open.map((goal) => {
      if (goal.dueAt == null) return goal.kind === 'commitment' ? 0.45 : 0.2
      return unit(1 - (goal.dueAt - now) / (48 * hour), 0)
    })
  )
  // These are pressure setpoints. Time alone gradually rebuilds curiosity and desire for contact.
  return {
    connection: 0.62,
    curiosity: 0.6,
    rest: unit(0.22 + 0.18 * identity.baselineArousal),
    duty: unit(0.12 + 0.72 * urgency)
  }
}

function applicationState(row, target, now) {
  if (!row) return { drives: { ...target }, valence: 0, arousal: 0, focus: null, at: now }
  const elapsed = Math.max(0, now - row.at)
  const last = JSON.parse(row.drives)
  const drives = Object.fromEntries(
    needs.map((key) => [
      key,
      rounded(towards(last[key], target[key], elapsed, key === 'rest' ? 3 * hour : 9 * hour))
    ])
  )
  return {
    drives,
    valence: towards(row.valence, 0, elapsed, 3 * hour),
    arousal: towards(row.arousal, 0, elapsed, 2 * hour),
    focus: row.focus ? JSON.parse(row.focus) : null,
    at: now
  }
}

function parseAppraisal(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const update = raw.preferenceEvidence
  const sourceIds = update?.sourceIds
  return {
    focus: label(raw.focus, 400),
    goalRelevance: unit(raw.goalRelevance, 0),
    goalImpact: signed(raw.goalImpact),
    novelty: unit(raw.novelty, 0),
    uncertainty: unit(raw.uncertainty, 0.5),
    socialDemand: unit(raw.socialDemand, 0),
    feedback:
      ['success', 'failure'].includes(raw.feedback?.status) && label(raw.feedback?.quote, 400)
        ? { status: raw.feedback.status, quote: label(raw.feedback.quote, 400) }
        : null,
    preferenceEvidence:
      ['support', 'challenge'].includes(update?.stance) &&
      Array.isArray(sourceIds) &&
      Object.keys(update).every((key) => key === 'stance' || key === 'sourceIds')
        ? {
            stance: update.stance,
            sourceIds: [...new Set(sourceIds.filter((id) => typeof id === 'string' && id.length <= 256))].slice(
              0,
              6
            )
          }
        : null
  }
}

function parseCandidate(input, publicOptions) {
  if (!Object.hasOwn(relief, input?.kind) || !label(input.reason, 500) || !label(input.expectation, 500))
    return null
  let publicOption, speech
  if (input.speechOptionId !== undefined) {
    speech = publicOptions.find(option => option.optionId === input.speechOptionId && interpersonal.has(option.kind))
    if (input.kind !== 'work' || !speech) throw problem('仅工作可同时引用本轮一条发言或提问的 speechOptionId。', 422)
    if (speech.workOptionId && speech.workOptionId !== input.optionId)
      throw problem('这段话须与公开备选中为它绑定的同一工作及版本一起选择。', 422)
    // An utterance paired with work waits for acceptance unless the public option explicitly allows independent delivery.
    speech = { ...speech, when: speech.when ?? 'work_accepted' }
  }
  if (['speech','speechText','speechAudience','speechWhen','when','workOptionId','publicOption','factId','statements','used','replyToId'].some(key => key in input))
    throw problem('发言正文、接收人、发送条件和证据只能取自公开备选。', 422)
  if (active.has(input.kind)) {
    publicOption = publicOptions.find((option) => option.optionId === input.optionId && option.kind === input.kind)
    if (!publicOption) throw problem('外向候选必须引用本轮公开备选表中同 kind 的 optionId。', 422)
    if (publicOption.when === 'work_accepted')
      throw problem('这句话仅在所选工作获准后才能发送。请在对应的 work 候选中引用其 speechOptionId。', 422)
    if (['text', 'action', 'skill', 'topic', 'audience'].some((key) => input[key] !== undefined))
      throw problem('外向候选只引用 optionId，具体内容、任务、能力、主题和受众由公开备选绑定。', 422)
  } else if (input.optionId !== undefined) throw problem('内部行动不引用公开备选。', 422)
  if ((publicOption?.canonical || speech?.canonical) && input.equivalent!==true)
    throw problem('选择转述前须核对原始陈述并确认等义。',422)
  return {
    kind: input.kind,
    ...(publicOption && { optionId: publicOption.optionId, publicOption, audience: publicOption.audience }),
    ...(speech && { speech, speechConfidence: unit(input.speechConfidence), speechExpectation: label(input.speechExpectation, 500) }),
    reason: label(input.reason, 500),
    expectation: label(input.expectation, 500),
    effort: unit(input.effort, 0.3),
    confidence: unit(input.confidence),
    skill: publicOption?.skill ?? (label(input.skill, 120) || input.kind),
    topic: publicOption?.topic ?? label(input.topic, 120),
    goalKey: label(input.goalKey, 120),
    relief: Object.fromEntries(
      needs.map((key) => [
        key,
        Number.isFinite(input.needs?.[key]) ? signed(input.needs[key]) : relief[input.kind][key]
      ])
    )
  }
}

const parseRow = (row) => (row ? JSON.parse(row.body) : null)
const likelihood = (mass, positive, prior = 0.5, priorWeight = 4) =>
  (positive + priorWeight * prior) / (mass + priorWeight)

export class CognitiveBrain {
  constructor(core) {
    this.core = core
    this.atomic(() => this.setup())
  }

  setup() {
    const core = this.core
    core.db.exec(`
      CREATE TABLE IF NOT EXISTS brain_state(
        role TEXT PRIMARY KEY,at INTEGER NOT NULL,drives TEXT NOT NULL,valence REAL NOT NULL,arousal REAL NOT NULL,focus TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS brain_choice(
        role TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),at INTEGER NOT NULL,kind TEXT NOT NULL,
        skill TEXT NOT NULL,topic TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(role,event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS brain_choice_role_time ON brain_choice(role,at DESC);
      CREATE TABLE IF NOT EXISTS brain_work(
        role TEXT NOT NULL,choice_id TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(role,choice_id),
        FOREIGN KEY(role,choice_id) REFERENCES brain_choice(role,event_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS brain_publication(
        role TEXT NOT NULL,choice_id TEXT NOT NULL,message_id TEXT NOT NULL UNIQUE,space_id TEXT NOT NULL,at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('speak','ask','delivery')),
        PRIMARY KEY(role,choice_id,kind),FOREIGN KEY(role,choice_id) REFERENCES brain_choice(role,event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS brain_publication_space ON brain_publication(role,space_id,at);
      CREATE TABLE IF NOT EXISTS brain_feedback(
        role TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),choice_id TEXT NOT NULL,
        domain TEXT NOT NULL,evidence_key TEXT NOT NULL,source_actor TEXT NOT NULL,status TEXT NOT NULL,quality REAL NOT NULL,priority INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL,at INTEGER NOT NULL,observation TEXT NOT NULL,changes TEXT NOT NULL,act_kind TEXT NOT NULL,
        PRIMARY KEY(role,event_id),UNIQUE(role,domain,evidence_key),FOREIGN KEY(role,choice_id) REFERENCES brain_choice(role,event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS brain_feedback_action ON brain_feedback(role,choice_id,priority DESC,occurred_at DESC);
      CREATE TABLE IF NOT EXISTS brain_resolved_prediction(
        role TEXT NOT NULL,choice_id TEXT NOT NULL,event_id TEXT NOT NULL,kind TEXT NOT NULL,skill TEXT NOT NULL,
        topic TEXT NOT NULL,status TEXT NOT NULL,quality REAL NOT NULL,priority INTEGER NOT NULL,occurred_at INTEGER NOT NULL,
        at INTEGER NOT NULL,PRIMARY KEY(role,choice_id,kind),FOREIGN KEY(role,event_id) REFERENCES brain_feedback(role,event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS brain_prediction_skill ON brain_resolved_prediction(role,skill);
      CREATE INDEX IF NOT EXISTS brain_prediction_kind ON brain_resolved_prediction(role,kind);
      CREATE INDEX IF NOT EXISTS brain_prediction_topic ON brain_resolved_prediction(role,topic);
      CREATE INDEX IF NOT EXISTS brain_capability_scope ON brain_resolved_prediction(role,kind,skill,topic);
      CREATE VIEW IF NOT EXISTS brain_enacted_choice AS
        SELECT c.role,c.event_id,c.kind,c.topic,c.skill,p.message_id FROM brain_choice c
        JOIN brain_work w ON w.role=c.role AND w.choice_id=c.event_id
        LEFT JOIN brain_publication p ON p.role=c.role AND p.choice_id=c.event_id AND p.kind='delivery'
        UNION ALL
        SELECT c.role,c.event_id,p.kind,COALESCE(json_extract(c.body,'$.selected.speech.topic'),c.topic),
          COALESCE(json_extract(c.body,'$.selected.speech.skill'),c.skill),p.message_id FROM brain_choice c
        JOIN brain_publication p ON p.role=c.role AND p.choice_id=c.event_id AND p.kind IN ('speak','ask');
      CREATE VIEW IF NOT EXISTS brain_practiced_result AS
        SELECT r.*,f.domain FROM brain_resolved_prediction r JOIN brain_feedback f
        ON f.role=r.role AND f.event_id=r.event_id JOIN brain_enacted_choice c
        ON c.role=r.role AND c.event_id=r.choice_id AND c.kind=r.kind AND c.topic=r.topic AND c.skill=r.skill;
      CREATE TABLE IF NOT EXISTS brain_preference_evidence(
        seq INTEGER PRIMARY KEY,role TEXT NOT NULL,choice_id TEXT NOT NULL,stance TEXT NOT NULL,
        basis_id TEXT,source_id TEXT NOT NULL REFERENCES event(id),reflection_id TEXT NOT NULL REFERENCES event(id),
        at INTEGER NOT NULL,kind TEXT NOT NULL, UNIQUE(role,choice_id,kind,reflection_id),FOREIGN KEY(role,choice_id) REFERENCES brain_choice(role,event_id)
      ) STRICT;
      CREATE VIEW IF NOT EXISTS brain_current_preference AS
        SELECT votes.*,c.skill,c.topic,CASE WHEN votes.basis_id IS NULL OR votes.basis_id=r.event_id THEN 1 ELSE 0 END AS valid
        FROM (SELECT e.*,ROW_NUMBER() OVER(PARTITION BY role,choice_id,kind ORDER BY seq DESC) AS latest
        FROM brain_preference_evidence e) votes JOIN brain_enacted_choice c ON c.role=votes.role AND c.event_id=votes.choice_id AND c.kind=votes.kind
        LEFT JOIN brain_practiced_result r ON r.role=votes.role AND r.choice_id=votes.choice_id AND r.kind=votes.kind WHERE votes.latest=1;
      CREATE INDEX IF NOT EXISTS brain_outcome_cause ON event(json_extract(payload,'$.outcome.choiceEventId')) WHERE kind='outcome';
    `)
  }

  atomic(fn) {
    return this.core.db.isTransaction ? fn() : this.core.transaction(fn)
  }

  // Learning is aggregated per actual choice: ten tool events from one task are one experience.
  performance(role, { kind, skill, topic }) {
    const row = this.core.one(
      `SELECT COALESCE(SUM(quality),0) AS mass,
      COALESCE(SUM(CASE WHEN status='success' THEN quality ELSE 0 END),0) AS positive
      FROM brain_practiced_result WHERE role=? AND kind=? AND skill=? AND topic=?`,
      role,
      kind,
      skill,
      topic
    )
    return { estimate: rounded(likelihood(row.mass, row.positive)), mass: row.mass }
  }

  preferences(role) {
    return this.core
      .rows(
        `SELECT kind,skill,topic,SUM(valid) AS samples,SUM(stance='support' AND valid=1) AS support,MAX(seq) AS latest
      FROM brain_current_preference WHERE role=? GROUP BY kind,skill,topic ORDER BY latest DESC LIMIT 40`,
        role
      )
      .map((row) => {
        const sources = this.core.rows(
          `SELECT source_id AS sourceId,choice_id AS choiceId,reflection_id AS reflectionId,
        basis_id AS outcomeId,stance,valid FROM brain_current_preference WHERE role=? AND kind=? AND skill=? AND topic=? ORDER BY seq DESC LIMIT 8`,
          role,
          row.kind,
          row.skill,
          row.topic
        )
        return {
          kind: row.kind,
          skill: row.skill,
          topic: row.topic,
          samples: row.samples,
          support: row.support,
          confidence: rounded(likelihood(row.samples, row.support)),
          sources
        }
      })
  }

  context(role, event) {
    const now = this.core.clock()
    const identity = this.core.identity(role)
    const goals = this.core.entries(role, 'goal', 40)
    const state = applicationState(
      this.core.one('SELECT * FROM brain_state WHERE role=?', role),
      restState(identity, goals, now),
      now
    )
    const base = this.core.affect(role, identity)
    const affect = {
      valence: rounded(signed(base.valence + state.valence)),
      arousal: rounded(unit(base.arousal + state.arousal))
    }
    const activities = this.core
      .rows(
        `SELECT kind,COUNT(*) AS samples,SUM(quality) AS mass,
      SUM(CASE WHEN status='success' THEN quality ELSE 0 END) AS positive,MAX(at) AS at
      FROM brain_practiced_result WHERE role=? GROUP BY kind ORDER BY kind`,
        role
      )
      .map((row) => ({ ...row, estimate: rounded(likelihood(row.mass, row.positive)) }))
    const traits = {}
    const baseline = {
      sociability: unit(0.5 + 0.25 * identity.baselineValence),
      openness: unit(0.32 + 0.5 * identity.baselineArousal),
      persistence: 0.5
    }
    for (const trait of Object.keys(baseline)) {
      const rows = activities.filter((row) => traitForAction[row.kind] === trait)
      const mass = rows.reduce((s, r) => s + r.mass, 0)
      const positive = rows.reduce((s, r) => s + r.positive, 0)
      const initial = unit(identity.temperament?.[trait], baseline[trait])
      traits[trait] = {
        baseline: initial,
        value: rounded(likelihood(mass, positive, initial, 18)),
        samples: rows.reduce((s, r) => s + r.samples, 0)
      }
    }
    const capabilities = this.core
      .rows(
        `SELECT kind,skill,topic,COUNT(*) AS samples,SUM(quality) AS mass,
      SUM(CASE WHEN status='success' THEN quality ELSE 0 END) AS positive,MAX(at) AS at
      FROM brain_practiced_result WHERE role=? GROUP BY kind,skill,topic ORDER BY at DESC,skill,topic LIMIT 20`,
        role
      )
      .map(({ kind, skill, topic, samples, mass, positive, at }) => ({
        kind,
        skill,
        topic,
        samples,
        estimate: rounded(likelihood(mass, positive)),
        at,
        sources: this.core.rows(
          `SELECT choice_id AS choiceId,event_id AS outcomeId,status,domain FROM brain_practiced_result
          WHERE role=? AND kind=? AND skill=? AND topic=? ORDER BY at DESC,choice_id LIMIT 8`,
          role,
          kind,
          skill,
          topic
        )
      }))
    const preferences = this.preferences(role)
    const predictions = this.core.rows(
      `WITH choices AS (SELECT rowid AS seq,* FROM brain_choice WHERE role=? ORDER BY rowid DESC LIMIT 12),
      acts AS (SELECT role,event_id,seq,kind,skill,topic,json_extract(body,'$.selected.expectation') AS expectation,
        json_extract(body,'$.predicted') AS predicted FROM choices
        UNION ALL SELECT role,event_id,seq,json_extract(body,'$.selected.speech.kind'),json_extract(body,'$.selected.speech.skill'),
        json_extract(body,'$.selected.speech.topic'),json_extract(body,'$.selected.speechExpectation'),
        json_extract(body,'$.selected.speechPredicted') FROM choices WHERE json_type(body,'$.selected.speech')='object')
      SELECT c.event_id AS eventId,c.kind,c.skill,c.topic,c.expectation,c.predicted,p.message_id AS publishedMessageId,
      w.at AS workStartedAt,f.status AS outcome,f.event_id AS outcomeId FROM acts c
      LEFT JOIN brain_work w ON w.role=c.role AND w.choice_id=c.event_id AND c.kind='work'
      LEFT JOIN brain_publication p ON p.role=c.role AND p.choice_id=c.event_id AND p.kind=CASE c.kind WHEN 'work' THEN 'delivery' ELSE c.kind END
      LEFT JOIN brain_practiced_result f ON f.role=c.role AND f.choice_id=c.event_id AND f.kind=c.kind
      ORDER BY c.seq DESC,c.kind='work' DESC`,
      role
    )
    const history = this.core
      .rows(
        `SELECT f.choice_id AS choiceEventId,f.event_id AS sourceId,f.domain,f.source_actor AS reporter,
      json_extract(e.payload,'$.outcome.actorId') AS actionActorId,
      json_extract(e.payload,'$.outcome.version') AS version,json_extract(e.payload,'$.outcome.attemptId') AS attemptId,
      f.status,f.observation,f.changes,f.at FROM brain_feedback f JOIN event e ON e.id=f.event_id
      WHERE f.role=? ORDER BY f.rowid DESC LIMIT 12`,
        role
      )
      .map((row) => ({ ...row, changes: JSON.parse(row.changes) }))
    const engagement = event?.spaceId
      ? this.core.one(
          `SELECT COUNT(*) AS n FROM brain_publication WHERE role=? AND space_id=? AND at>?`,
          role,
          event.spaceId,
          now - 10 * 60_000
        ).n
      : 0
    return {
      identity,
      affect,
      drives: state.drives,
      focus: state.focus,
      goals: goals.filter((g) => g.status === 'open' && (!g.expiresAt || g.expiresAt > now)),
      recentPublicActs: engagement,
      development: { traits, activities, capabilities, preferences, history },
      predictions
    }
  }

  choose(role, event, proposal, { allowedKinds, publicOptions = [] } = {}) {
    const observed = this.core.eventFor(role, event?.id)
    if (!observed) throw problem('该角色没有收到决策来源。', 403)
    const old = parseRow(
      this.core.one('SELECT body FROM brain_choice WHERE role=? AND event_id=?', role, event.id)
    )
    if (old) return old
    if (!Array.isArray(proposal?.candidates) || proposal.candidates.length > 6)
      throw problem('需要为此次情境提出候选行动。', 422)
    const candidates = proposal.candidates.map((input) => parseCandidate(input, publicOptions))
    if (candidates.some((item) => !item) || new Set(candidates.map((c) => c.kind)).size < 2)
      throw problem('候选行动须有至少两种做法，各附理由和可核对的预期。', 422)
    if (new Set(candidates.map(c => JSON.stringify([c.optionId || c.kind, c.speech?.optionId]))).size !== candidates.length)
      throw problem('请各评估一次不同的行动。', 422)
    if (!candidates.some((candidate) => internal.has(candidate.kind)))
      throw problem('候选中须有一种可安静进行的做法。', 422)
    const appraisal = parseAppraisal(proposal.appraisal)
    const mentioned = observed.mentionIds.includes(role)
    const context = this.context(role, observed)
    const allowed = allowedKinds && new Set(allowedKinds)
    const feasible = allowed ? candidates.filter(c => allowed.has(c.kind) && (!c.speech || allowed.has(c.speech.kind))) : candidates
    if (!feasible.length) throw problem('当前环境中没有可行的候选行动。', 422)
    // The private planner ranks actions. Historical outcomes calibrate predictions
    // for later reflection, never silently override the role's stated preference.
    const predict = candidate => {
      const {estimate,mass}=this.performance(role,candidate)
      const observations=Math.min(6,mass)
      return rounded((candidate.confidence*2+estimate*observations)/(2+observations))
    }
    const alternatives=feasible.map(candidate=>({
      ...candidate,
      predicted:predict(candidate),
      ...(candidate.speech && {speechPredicted:predict({...candidate.speech,confidence:candidate.speechConfidence})})
    }))
    return {
      attentionSignals: { mentioned, audience: observed.audience ?? null, sourceId: observed.id },
      selected: alternatives[0],
      predicted: alternatives[0].predicted,
      appraisal,
      alternatives,
      at: this.core.clock(),
      eventId: event.id,
      roleId: role,
      before: { drives: context.drives, affect: context.affect }
    }
  }

  writeState(role, state) {
    this.core.run(
      `INSERT INTO brain_state(role,at,drives,valence,arousal,focus) VALUES(?,?,?,?,?,?)
      ON CONFLICT(role) DO UPDATE SET at=excluded.at,drives=excluded.drives,valence=excluded.valence,arousal=excluded.arousal,focus=excluded.focus`,
      role,
      state.at,
      JSON.stringify(state.drives),
      signed(state.valence),
      signed(state.arousal),
      state.focus && JSON.stringify(state.focus)
    )
  }

  liveState(role) {
    const now = this.core.clock()
    return applicationState(
      this.core.one('SELECT * FROM brain_state WHERE role=?', role),
      restState(this.core.identity(role), this.core.entries(role, 'goal', 40), now),
      now
    )
  }

  commit(role, event, choice) {
    return this.atomic(() => {
      const stored = this.core.eventFor(role, event?.id)
      if (!stored || role !== choice.roleId || stored.id !== choice.eventId)
        throw problem('选择与自己的来源不符。', 403)
      const { selected, appraisal } = choice
      const inserted = this.core.run(
        'INSERT OR IGNORE INTO brain_choice VALUES(?,?,?,?,?,?,?)',
        role,
        stored.id,
        this.core.clock(),
        selected.kind,
        selected.skill,
        selected.topic,
        JSON.stringify(choice)
      )
      if (!inserted.changes) return false
      const state = this.liveState(role)
      if (internal.has(selected.kind)) this.applyRelief(state, selected.relief)
      state.drives.curiosity = unit(state.drives.curiosity + 0.12 * appraisal.uncertainty * appraisal.novelty)
      state.drives.duty = unit(
        state.drives.duty + (0.1 * appraisal.goalRelevance * (1 - appraisal.goalImpact)) / 2
      )
      state.valence += 0.18 * appraisal.goalImpact * appraisal.goalRelevance
      state.arousal += 0.1 * (appraisal.novelty + Math.abs(appraisal.goalImpact)) * appraisal.goalRelevance
      if (appraisal.focus)
        state.focus = {
          text: appraisal.focus,
          topic: selected.topic,
          goalKey: selected.goalKey,
          sourceId: stored.id,
          at: state.at
        }
      this.writeState(role, state)
      if (appraisal.feedback) this.socialFeedback(role, stored, appraisal.feedback)
      this.recordPreference(role, stored, appraisal.preferenceEvidence)
      return true
    })
  }

  applyRelief(state, shifts) {
    for (const key of needs) state.drives[key] = rounded(unit(state.drives[key] - shifts[key] * 0.13))
  }

  recordWork(role, choiceId) {
    return this.atomic(() => {
      const choice = parseRow(
        this.core.one("SELECT body FROM brain_choice WHERE role=? AND event_id=? AND kind='work'", role, choiceId)
      )
      if (!choice) return false
      const inserted = this.core.run(
        'INSERT OR IGNORE INTO brain_work VALUES(?,?,?)',
        role,
        choiceId,
        this.core.clock()
      )
      if (!inserted.changes) return false
      const state = this.liveState(role)
      this.applyRelief(state, choice.selected.relief)
      this.writeState(role, state)
      // Outcome observations can reach the private journal before the action-start receipt.
      for (const row of this.core.rows(
        `SELECT e.payload FROM event e JOIN observation o ON e.id=o.event_id
        WHERE e.kind='outcome' AND json_extract(e.payload,'$.outcome.choiceEventId')=? AND o.role=? ORDER BY o.seq`,
        choiceId,
        role
      )) {
        this.learnOutcome(role, JSON.parse(row.payload))
      }
      return true
    })
  }

  recordPublication(role, choiceId, { messageId, spaceId, at, delivery }) {
    return this.atomic(() => {
      const choice = parseRow(
        this.core.one('SELECT body FROM brain_choice WHERE role=? AND event_id=?', role, choiceId)
      )
      if (!choice || !active.has(choice.selected.kind)) return false
      const selected = choice.selected
      // A worker's delivered result and the role's own utterance can reach the channel in either order.
      const isDelivery = delivery ?? (selected.kind === 'work' && !selected.speech)
      const kind = isDelivery ? 'delivery' : selected.speech?.kind ?? selected.kind
      if (isDelivery ? selected.kind !== 'work' : !interpersonal.has(kind)) return false
      token(messageId, '发言消息 ID')
      token(spaceId, '发言空间 ID')
      if (!Number.isSafeInteger(at) || at < 0) throw problem('发言时间无效。')
      const inserted = this.core.run(
        'INSERT OR IGNORE INTO brain_publication(role,choice_id,message_id,space_id,at,kind) VALUES(?,?,?,?,?,?)',
        role,
        choiceId,
        messageId,
        spaceId,
        at,
        kind
      )
      if (!inserted.changes) return false
      const state = this.liveState(role)
      this.applyRelief(state, isDelivery ? relief.speak : selected.speech ? relief[kind] : selected.relief)
      this.writeState(role, state)
      return true
    })
  }

  publishedRecall(sourceId,speakerId,body) {
    if (!sourceId.startsWith('message:')) return false
    // Only the public speech contract attached to this exact published message
    // establishes reuse. Its private decision and upstream references stay here.
    return Boolean(this.core.one(`WITH utterance AS (
      SELECT json_extract(c.body,CASE c.kind WHEN 'work' THEN '$.selected.speech' ELSE '$.selected.publicOption' END) AS opt FROM brain_publication p
      JOIN brain_choice c ON c.role=p.role AND c.event_id=p.choice_id
      WHERE p.message_id=? AND p.role=? AND p.kind='speak')
      SELECT 1 FROM utterance WHERE json_extract(opt,'$.text')=?
      AND json_type(opt,'$.factId')='text' AND json_array_length(opt,'$.statements')>0`,
      sourceId.slice('message:'.length),speakerId,body))
  }

  recordPreference(role, event, update) {
    if (!update) return
    const votes = new Map()
    for (const reference of update.sourceIds) {
      const source = observedSource(this.core, role, reference)?.id
      if (!source) continue
      const act = this.core.one(
        `SELECT c.event_id AS choiceId,c.kind,r.event_id AS resultId,f.event_id AS feedbackId
        FROM brain_enacted_choice c JOIN brain_choice b ON b.role=c.role AND b.event_id=c.event_id
        LEFT JOIN brain_practiced_result r ON r.role=c.role AND r.choice_id=c.event_id AND r.kind=c.kind
        LEFT JOIN brain_feedback f ON f.role=c.role AND f.choice_id=c.event_id AND f.act_kind=c.kind AND f.event_id=?
        WHERE c.role=? AND c.topic<>'' AND ((c.event_id=? AND json_type(b.body,'$.selected.speech') IS NULL)
          OR c.message_id=? OR f.event_id IS NOT NULL)`,
        source,
        role,
        source,
        source
      )
      if (!act) continue
      const key = JSON.stringify([act.choiceId, act.kind])
      if (votes.get(key)?.invalid) continue
      // A reflection citing both the choice and its receipt depends on that receipt.
      // A superseded result cannot contribute through a second reference to the choice.
      if (act.feedbackId && act.feedbackId !== act.resultId) votes.set(key, { invalid: true })
      else if (act.feedbackId || !votes.has(key))
        votes.set(key, { ...act, source, basis: act.feedbackId })
    }
    for (const vote of votes.values()) {
      if (vote.invalid) continue
      this.core.run(
        `INSERT OR IGNORE INTO brain_preference_evidence
        (role,choice_id,kind,stance,basis_id,source_id,reflection_id,at) VALUES(?,?,?,?,?,?,?,?)`,
        role,
        vote.choiceId,
        vote.kind,
        update.stance,
        vote.basis,
        vote.source,
        event.id,
        this.core.clock()
      )
    }
  }

  learnOutcome(role, event) {
    return this.atomic(() => {
      const observed = this.core.eventFor(role, event?.id)
      const signal = observed?.outcome
      if (
        observed?.kind !== 'outcome' ||
        ![role, 'system'].includes(observed.actorId) ||
        signal?.actorId !== role ||
        !['task', 'tool'].includes(signal.domain) ||
        !['success', 'failure'].includes(signal.status) ||
        !signal.choiceEventId
      )
        return false
      return this.recordFeedback(
        role,
        observed,
        signal.choiceEventId,
        signal.domain,
        signal.status,
        observed.text,
        signal.evidenceId,
        'work'
      )
    })
  }

  socialFeedback(role, event, feedback) {
    if (
      event.kind !== 'message' ||
      event.actorId === role ||
      !event.replyToId ||
      !event.text.includes(feedback.quote)
    )
      return false
    const action = this.core.eventFor(role, event.replyToId)
    if (action?.actorId !== role || action.spaceId !== event.spaceId || !action.choiceEventId) return false
    const published = this.core.one(
      'SELECT kind FROM brain_publication WHERE role=? AND choice_id=? AND message_id=? AND space_id=?',
      role,
      action.choiceEventId,
      action.id,
      action.spaceId
    )
    if (!published) return false
    return this.recordFeedback(role, event, action.choiceEventId, 'social', feedback.status, feedback.quote,
      event.id, published.kind === 'delivery' ? 'work' : published.kind)
  }

  recordFeedback(role, event, choiceId, domain, status, observation, evidenceKey, kind) {
    const choice = parseRow(
      this.core.one('SELECT body FROM brain_choice WHERE role=? AND event_id=?', role, choiceId)
    )
    if (
      !choice ||
      this.core.one(
        'SELECT 1 FROM brain_feedback WHERE role=? AND (event_id=? OR (domain=? AND evidence_key=?))',
        role,
        event.id,
        domain,
        evidenceKey
      )
    )
      return false
    if (!this.core.one('SELECT 1 FROM brain_enacted_choice WHERE role=? AND event_id=? AND kind=?', role, choiceId, kind))
      return false
    const secondary = kind !== choice.selected.kind
    const act = secondary ? choice.selected.speech : choice.selected
    const predicted = secondary ? choice.selected.speechPredicted : choice.predicted
    const prior = this.core.one(
      'SELECT status,quality FROM brain_resolved_prediction WHERE role=? AND choice_id=? AND kind=?',
      role,
      choiceId,
      kind
    )
    const quality = { task: 1, tool: 0.45, social: 0.35 }[domain]
    const priority = { task: 3, tool: 1, social: 2 }[domain]
    const { skill } = act
    const before = this.performance(role, act).estimate
    const surprise = rounded(Number(status === 'success') - predicted)
    this.core.run(
      `INSERT INTO brain_feedback(role,event_id,choice_id,domain,evidence_key,source_actor,status,quality,priority,
        occurred_at,at,observation,changes,act_kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      role,
      event.id,
      choiceId,
      domain,
      evidenceKey,
      event.actorId,
      status,
      quality,
      priority,
      event.at,
      this.core.clock(),
      label(observation, 600),
      JSON.stringify({}),
      kind
    )
    // An ordinary reaction to a delivered artifact describes the person's response.
    // It cannot attest to the underlying work even if they explicitly liked the message.
    const trainsPrediction = domain !== 'social' || interpersonal.has(kind)
    const updated =
      trainsPrediction &&
      this.core.run(
        `INSERT INTO brain_resolved_prediction(role,choice_id,event_id,kind,skill,topic,status,quality,priority,occurred_at,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(role,choice_id,kind) DO UPDATE SET event_id=excluded.event_id,status=excluded.status,quality=excluded.quality,
        priority=excluded.priority,occurred_at=excluded.occurred_at,at=excluded.at
      WHERE excluded.priority>priority OR (excluded.priority=priority AND excluded.occurred_at>=occurred_at)`,
        role,
        choiceId,
        event.id,
        kind,
        skill,
        act.topic,
        status,
        quality,
        priority,
        event.at,
        this.core.clock()
      )
    const effective = Boolean(updated?.changes)
    const after = this.performance(role, act).estimate
    const newEffect = (2 * Number(status === 'success') - 1) * quality
    const priorEffect = prior ? (2 * Number(prior.status === 'success') - 1) * prior.quality : 0
    // Replayed or correlated telemetry cannot repeatedly train mood or disposition. A final
    // task failure can reverse an earlier successful tool invocation in the same prediction.
    if (effective && newEffect !== priorEffect) {
      const state = this.liveState(role)
      state.valence += 0.12 * (newEffect - priorEffect)
      state.arousal += 0.07 * (Math.abs(newEffect) - Math.abs(priorEffect))
      state.drives.duty = unit(state.drives.duty - 0.09 * (newEffect - priorEffect))
      this.writeState(role, state)
    }
    this.core.run(
      'UPDATE brain_feedback SET changes=? WHERE role=? AND event_id=?',
      JSON.stringify({
        skill,
        predicted,
        surprise: trainsPrediction ? surprise : null,
        effective,
        estimateBefore: before,
        estimateAfter: after
      }),
      role,
      event.id
    )
    return true
  }
}
