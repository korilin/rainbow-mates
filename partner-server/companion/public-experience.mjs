// Private reasoning can draw on all observations. These views are reconstructed from
// actual acts and audience-authorized quotations, never from a planner's interpretation.
import { mayExpress } from './social.mjs'

const limit = 3
function excerpt(event, term) {
  const offset = event.text.indexOf(term)
  if (offset < 0 || !term) return null
  const start = Math.max(0, offset - 35)
  return { sourceId: event.id, quote: event.text.slice(start, Math.max(start + 180, offset + term.length)) }
}

export function visibleExperience(core, role, scene, learnedPreferences) {
  const target = core.expressionScene(role, scene)
  const seen = new Map()
  const publication = new Map()
  function visibleMessage(id) {
    if (!id) return null
    if (!seen.has(id)) {
      const event = core.eventFor(role, id)
      seen.set(id, event && mayExpress(event, target, role) ? event : null)
    }
    return seen.get(id)
  }
  function action(choiceId, kind) {
    const key = JSON.stringify([choiceId, kind])
    if (!publication.has(key)) {
      const row = core.one(
        `SELECT kind,topic,skill,message_id FROM brain_enacted_choice
        WHERE role=? AND event_id=? AND kind=?`,
        role,
        choiceId,
        kind
      )
      const published = visibleMessage(row?.message_id)
      publication.set(
        key,
        published?.actorId === role
          ? { kind: row.kind, topic: row.topic, skill: row.skill, published, anchor: visibleMessage(choiceId) }
          : null
      )
    }
    return publication.get(key)
  }
  function labelEvidence(act, label) {
    if (!label) return null
    const own = excerpt(act.published, label)
    if (own) return own
    const namedInRequest = act.anchor && excerpt(act.anchor, label)
    if (!namedInRequest) return null
    return {
      ...namedInRequest,
      publicAction: { sourceId: act.published.id, quote: act.published.text.slice(0, 180) }
    }
  }

  const preferences = []
  for (const belief of learnedPreferences) {
    if (belief.samples < 2 || belief.confidence === 0.5) continue
    const evidence = []
    const contrary = []
    // A private statement may contain extra names, text from another room or an
    // inverted proposition. Present the observable tendency and its examples.
    for (const source of belief.sources) {
      const act = source.valid && action(source.choiceId, belief.kind)
      if (!act || belief.kind !== act.kind || belief.skill !== act.skill || belief.topic !== act.topic) continue
      const proof = labelEvidence(act, belief.topic)
      const skillEvidence = labelEvidence(act, belief.skill)
      if (!proof || !skillEvidence) continue
      const sample = { behavior: act.kind, evidence: proof, skillEvidence }
      if (source.stance === 'support') evidence.push(sample)
      else contrary.push(sample)
    }
    const tendency = evidence.length - contrary.length
    if (Math.abs(tendency) < 2 || Math.sign(tendency) !== Math.sign(belief.confidence - 0.5)) continue
    preferences.push({
      kind: 'preference',
      topic: belief.topic,
      skill: belief.skill,
      behavior: belief.kind,
      basis: 'observed_choices',
      inclination: tendency > 0 ? 'approach' : 'avoid',
      examples: evidence.slice(0, limit),
      counterexamples: contrary.slice(0, limit)
    })
  }

  const practiced = new Map()
  const results = core.rows(
    `SELECT r.choice_id,r.kind,r.event_id,f.domain,r.status,f.observation
    FROM brain_practiced_result r JOIN brain_feedback f ON f.role=r.role AND f.event_id=r.event_id
    JOIN brain_publication p ON p.role=r.role AND p.choice_id=r.choice_id AND p.kind=CASE r.kind WHEN 'work' THEN 'delivery' ELSE r.kind END
    WHERE r.role=? ORDER BY r.at DESC,r.choice_id DESC LIMIT 64`,
    role
  )
  for (const result of results) {
    const act = action(result.choice_id, result.kind)
    const proof = act && labelEvidence(act, act.skill)
    if (!proof) continue
    const scope = JSON.stringify([act.kind, act.skill, act.topic])
    const item = practiced.get(scope) ?? { skill: act.skill, kind: act.kind, practice: 0, examples: [] }
    const topicEvidence = labelEvidence(act, act.topic)
    if (topicEvidence) {
      item.topic = act.topic
      item.topicEvidence = topicEvidence
    }
    item.practice++
    if (item.examples.length < limit) {
      const feedback = result.domain === 'social' && visibleMessage(result.event_id)
      const evidence = feedback && excerpt(feedback, result.observation)
      item.examples.push({ evidence: proof, ...(evidence && { response: { status: result.status, evidence } }) })
    }
    practiced.set(scope, item)
  }

  function storyEvidence(sourceId, quote) {
    const message = visibleMessage(sourceId)
    if (message) {
      const proof = excerpt(message, quote)
      if (proof)
        return {
          unit: message.choiceEventId || message.id,
          kind: 'speech',
          actorId: message.actorId,
          evidence: proof
        }
    }
    // A tool/terminal payload may contain paths, tokens or a private third-party
    // message. Only the role's separately published words may be shown as a work example.
    const receipt = core.eventFor(role, sourceId)?.outcome
    if (receipt?.actorId !== role) return null
    const act = action(receipt.choiceEventId, 'work')
    if (!act || act.kind !== 'work') return null
    const proof = labelEvidence(act, act.skill)
    return proof && { unit: receipt.choiceEventId, kind: 'work', actorId: role, evidence: proof }
  }
  const habits = []
  for (const habit of core.entries(role, 'habit', 16).filter((h) => h.active)) {
    const units = new Map()
    for (const vote of habit.evidence) {
      const example = storyEvidence(vote.sourceId, vote.quote)
      if (example && !units.has(example.unit))
        units.set(example.unit, { kind: example.kind, evidence: example.evidence, support: vote.weight > 0 })
    }
    const examples = [...units.values()].filter((item) => item.support)
    if (examples.length - (units.size - examples.length) >= 3) {
      habits.push({
        basis: 'repeated_own_actions',
        occurrences: examples.length,
        examples: examples.slice(0, limit)
      })
    }
  }
  const narrative = []
  for (const item of core.entries(role, 'narrative', 6).filter((entry) => entry.active)) {
    const basis = item.grounding
    const example = basis && storyEvidence(basis.sourceId, basis.quote)
    if (example) narrative.push({ kind: example.kind, actorId: example.actorId, evidence: example.evidence })
  }
  return { preferences, practicedSkills: [...practiced.values()].slice(0, 10), habits, narrative }
}

export function publicSelf(service, role, scene, state) {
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
    changes:changes.filter(change=>change.evidence)
  }
}
