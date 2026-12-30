// An open property is named by the question itself. Its label is never an
// answer, and a time, an execution result or a requested quotation has its
// own evidence contract.
const name = '[\\p{L}\\p{N}_（）()· -]'
const property = '[\\p{L}\\p{N}_·-]{1,32}'
const selection = '(?:采用|选用|选定|使用|选择|敲定|确定|用)'
const subject = '(?<subject>' + name + '{1,100}?)'
const label = '(?<label>' + property + ')'
const what = '(?:什么(?:样的)?|啥|哪(?:一)?(?:个|种|款|套|项|处|里|儿)|何处)'
const end = '(?:呢|呀|啊|来着)?[？?。！!]*$'
const nounQuestion = new RegExp(subject + '\\s*(?:' + selection + ')?的\\s*' + label +
  '\\s*(?:(?:具体|究竟|到底)\\s*)?(?:是|为|在|定为)\\s*' + what + end, 'u')
const choiceQuestion = new RegExp(subject + '\\s*' + selection + '(?:的?是|了)?\\s*' + what + '\\s*' + label + end, 'u')
const framing = /^(?:(?:请问|请教(?:一下)?|想问(?:一下)?|我想知道|请告诉我|你(?:知道|记得)(?:吗)?|关于)\s*)+/u
const reserved = /^(?:[\s\S]*?(?:日期|时间|时刻|状态|结果|回执|负责人|发言人|原话|原文|原句|全文|说法|发言内容|消息内容)|计划|排期|日程|建议|看法|想法|心情|感受|名字|姓名)$/u

export function relationQuestion(text, vocabulary = []) {
  const clause = text.trim().split(/[，,。；;！!？?：:\n]/u).filter(Boolean).at(-1)?.trim()
  if (!clause) return null
  const match = nounQuestion.exec(clause) ?? choiceQuestion.exec(clause)
  if (!match) return null
  let object = match.groups.subject.trim().replace(framing,'')
  const relation = match.groups.label
  // A named subject can follow a source condition. Leave that condition for
  // the query planner to verify independently. Match the full subject name.
  const known = vocabulary.filter(item=>item.slot==='object' && item.raw_value && object.endsWith(item.raw_value))
    .sort((a,b)=>b.raw_value.length-a.raw_value.length)[0]
  if (known && /(?:说的|提到的|回答的|指出的|关于|当时|之前|昨天|刚才|(?:里|中)(?:的)?)$/u.test(object.slice(0,-known.raw_value.length)))
    object = known.raw_value
  if (!object || /(?:说|提到|讲|报道|通知|公布|回答|答复)过?$/u.test(object) || /^(?:我|你|您|他|她|大家|本人|[这那]个|它)$/u.test(object) ||
      /谁|哪|什么|怎么|如何|是否|是不是|还是|(?:说|提到|认为)的/u.test(object) ||
      /的|是否|是不是|有没有|怎么|如何|哪|什么/u.test(relation) || reserved.test(relation)) return null
  return {object,relation}
}

export function removeRelationSyntax(text) {
  return text.replace(new RegExp(selection + '(?:的?是|了|的)?(?=\\s*(?:哪|什|啥|的|是|为|$))','gu'),' ')
    .replace(/(?:具体|究竟|到底)(?=\s*(?:是|为|在))|哪(?:一)?(?:种|款|套|处)|何处|来着|啥/gu,' ')
}

const questionRole = /(?:这个问题|这件事)?(?:当时)?(?:是)?(?:由谁(?:回答|答复|回应)(?:的)?|谁(?:回答|答复|回应|给出)(?:的)?|问(?:的)?谁(?:的)?|(?:向|对)谁(?:问|提问|询问|发问)(?:的)?|谁(?:问|提问)(?:的)?)[？?。]*$/u
export function askedRelation(text, vocabulary = []) {
  const role = questionRole.exec(text)
  if (!role) {
    const property = relationQuestion(text,vocabulary)
    return property && {...property,field:'relation_value'}
  }
  const subject = text.slice(0,role.index).trim().replace(/[，,：:]$/u,'')
  const property = relationQuestion(subject + '是什么？',vocabulary)
  if (!property) return null
  return {...property,field:/回答|答复|回应|给出/u.test(role[0]) ? 'relation_respondent' :
    /问(?:的)?谁|(?:向|对)谁/u.test(role[0]) ? 'relation_addressee' : 'relation_asker',rolePhrase:role[0]}
}
