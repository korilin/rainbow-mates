"""Build the offline report from the implementation documents (requires Python-Markdown)."""
import base64
from pathlib import Path

import markdown

HERE = Path(__file__).resolve().parent
image = base64.b64encode((HERE / "rainbow-mates-memory-architecture.png").read_bytes()).decode()


def sections(filename, anchors):
    source = (HERE / filename).read_text()
    result = []
    parts = source.split("\n## ")[1:]
    if len(parts) != len(anchors):
        raise ValueError("Report navigation differs from document headings")
    for part, anchor in zip(parts, anchors):
        title, body = part.split("\n", 1)
        content = markdown.markdown(body, extensions=["tables", "fenced_code"])
        content = content.replace("<table>", '<div class="scroll-table"><table>').replace("</table>", "</table></div>")
        content = content.replace('href="./rainbow-mates-memory.md"', 'href="#write"')
        content = content.replace('href="./partner-brain-design.md"', 'href="#brain"')
        content = content.replace('href="../README.md">README', 'href="#startup">本地启动与备份')
        result.append(f'<section id="{anchor}"><h2>{title}</h2>{content}</section>')
    return "\n".join(result)


html = """<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>角色怎样做决定，又怎样改变 · Rainbow Mates</title>
<style>
:root{color-scheme:light;--ink:#1c302c;--muted:#4e645e;--paper:#faf9f4;--rule:#cfdbd2;--leaf:#195a48}
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:28px}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.8 "PingFang SC","Microsoft YaHei",system-ui,sans-serif}
a{color:var(--leaf);text-underline-offset:4px}header{border-bottom:1px solid var(--rule);padding:14px max(24px,calc((100% - 1300px)/2));background:#f2f4ed;font-weight:650;letter-spacing:.04em}
.layout{display:grid;grid-template-columns:180px minmax(0,1fr);gap:64px;max-width:1360px;margin:auto;padding:48px 30px 90px}
nav{position:sticky;top:30px;align-self:start;border-left:2px solid var(--rule);padding-left:18px}nav a{display:block;text-decoration:none;margin:7px 0;font-size:.92rem}nav a:hover{text-decoration:underline}
h1,h2,h3{line-height:1.23;text-wrap:balance}h1{font-size:clamp(38px,5vw,69px);font-family:"Songti SC","STSong",serif;letter-spacing:-.045em;margin:0 0 24px}h2{font-size:clamp(25px,3.3vw,36px);letter-spacing:-.04em;margin:0 0 24px}h3{font-size:21px}
.lead{max-width:780px;font-size:21px;color:var(--muted);line-height:1.75}.hero{padding:12px 0 35px}
section{border-top:1px solid var(--rule);padding:36px 0 18px}p,li{max-width:92ch}li+li{margin-top:10px}
button{border:1px solid #b8c9bd;background:#fff;color:var(--ink);font:inherit;font-weight:600;text-align:left;padding:9px 14px;cursor:pointer;border-radius:6px}
button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid #3c80b8;outline-offset:3px}button[aria-pressed=true]{color:white;background:var(--leaf);border-color:var(--leaf)}
.choices{display:flex;flex-wrap:wrap;gap:8px;margin:15px 0}.answer{padding:18px 24px 20px;border-left:4px solid #598468;background:#e8f1e8;min-height:155px}.answer h3{margin:0 0 10px}.answer p{margin:6px 0}.answer strong{font-weight:650}
figure{margin:16px 0}figure img{width:100%;height:auto;display:block;border:1px solid var(--rule);border-radius:6px}
.scroll-table{overflow:auto;max-width:100%;margin:18px 0}table{border-collapse:collapse;width:100%;min-width:620px;font-size:.93rem;line-height:1.65}th,td{padding:11px 14px;border-bottom:1px solid var(--rule);vertical-align:top;text-align:left}th{background:#e6eee5}tbody tr:nth-child(2n){background:#f2f4ec}
pre{overflow:auto;padding:18px;background:#e8eee6;border-radius:6px}code{font: .9em/1.7 ui-monospace,monospace;overflow-wrap:anywhere}
@media(max-width:850px){.layout{display:block;padding:18px 20px 52px}nav{position:static;display:flex;flex-wrap:wrap;gap:4px 15px;margin:0 0 30px;padding:0 0 12px;border:0;border-bottom:1px solid var(--rule)}nav a{margin:0}header{padding:12px 20px}.lead{font-size:18px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
@media print{nav,.choices,header{display:none}.layout{display:block;padding:0}.answer{min-height:0}figure,table{break-inside:avoid}}
</style>
<header>Rainbow Mates / Partner Server</header>
<div class="layout"><nav aria-label="方案目录">
<a href="#brain">个人大脑</a><a href="#choice">选择与成长</a><a href="#boundaries">表达边界</a><a href="#example">问一次试试</a><a href="#diagram">架构图</a><a href="#write">谁负责记</a><a href="#rows">A 与 B 的现场</a><a href="#disk">存储与时间</a><a href="#recall">查找与核证</a><a href="#protocol">渠道协议</a><a href="#action">决定与任务</a><a href="#verify">运行与验证</a></nav>
<main><div class="hero"><h1>角色怎样做决定，又怎样改变</h1><p class="lead">她在群里听到一件事，可以接话、倾听或继续自己的工作。一次决定产生一个预期，真实结果会改变她下次如何选择。</p></div>
<section id="brain"><h2>从亲历到下一次判断</h2><figure><img width="1520" height="1270" alt="根据当前受众生成具体选项，角色结合个人经验挑选要执行的选项；回执可修正预测并影响下次选择" src="data:image/png;base64,BRAIN_IMAGE"></figure></section>
BRAIN_SECTIONS
<section id="example"><h2>从这些对话里能知道什么？</h2>
<p>12 月 3 日，大肥鱼给 A、B 分别定了上线日。12 月 8 日，你又说这周五自己来复盘 A。选择一个问题，看角色会查到什么。也可以换个场景，看看有人插话、时间说得含糊或角色想另起话题时，她会怎么处理。</p>
<div class="choices" aria-label="选择问题"><button type="button" aria-pressed="true">功能 A 什么时候上线？</button><button type="button" aria-pressed="false">我这周五要做什么？</button><button type="button" aria-pressed="false">功能 A 已经上线了吗？</button><button type="button" aria-pressed="false">A、B 分别哪天上线？</button><button type="button" aria-pressed="false">大肥鱼说 A 时的原话是什么？</button><button type="button" aria-pressed="false">A 是这周五还是下个星期五上线？</button><button type="button" aria-pressed="false">上周的周五有哪些功能计划上线？</button><button type="button" aria-pressed="false">如果上句同时问了 A 和 B 呢？</button><button type="button" aria-pressed="false">中间有人插话，「三天后」指哪天？</button><button type="button" aria-pressed="false">如果排期只说「下周五下午」？</button><button type="button" aria-pressed="false">两问之间贴了很长的说明呢？</button><button type="button" aria-pressed="false">「后年」和「下个月」怎么记？</button><button type="button" aria-pressed="false">两个问题分别问了两个人呢？</button><button type="button" aria-pressed="false">只说「下周末」，能确定哪天？</button><button type="button" aria-pressed="false">龙娘正想回答时，小绿进群了呢？</button><button type="button" aria-pressed="false">人在上海，说的是「纽约时间明天」呢？</button><button type="button" aria-pressed="false">12 月听说「1 月上线」，能记到哪天？</button><button type="button" aria-pressed="false">龙娘能自己换个话题吗？</button><button type="button" aria-pressed="false">第一次见面，能答下周五几号吗？</button><button type="button" aria-pressed="false">没记成长期事件，也能引用原话吗？</button><button type="button" aria-pressed="false">有人插话，还能记住 A 的故障原因吗？</button></div>
<div class="answer" aria-live="polite"><h3 id="answer">按大肥鱼的计划，12 月 4 日上线。</h3><p id="proof">对象来自上一句「功能 A 怎么排期」，动作与日期来自大肥鱼回复的「计划周五上线」。</p><p id="excluded">如果点着 A 的消息问「它哪天上线」，引用会指明对象。B 的排期与 A 的复盘记录都不能回答这次提问。</p></div></section>
<section id="diagram"><h2>从消息到答案</h2><figure><img width="1520" height="1510" alt="服务端按发言时的成员保存原文，拆解事件，结合全文、向量和字段召回，逐对象核对日期、原话和实际结果" src="data:image/png;base64,FIGURE"></figure></section>
"""
html = html.replace("BRAIN_IMAGE",base64.b64encode((HERE / "partner-brain-architecture.png").read_bytes()).decode())
html = html.replace("BRAIN_SECTIONS",sections("partner-brain-design.md",
    ["self","cycle","acceptance","tables","choice","consequence","boundaries"]))
html = html.replace("FIGURE", image)
html += sections("rainbow-mates-memory.md", ["write","rows","disk","recall","verify"])
html += sections("partner-companion-design.md", ["protocol","action","state","files"])
readme = (HERE.parent / "README.md").read_text()
startup = readme.split("## 本地启动\n", 1)[1].split("### 打包 macOS 客户端", 1)[0]
backup = readme.split("### 加密备份与迁移\n", 1)[1].split("## 服务接口", 1)[0]
html += '<section id="startup"><h2>本地启动与备份</h2>' + markdown.markdown(
    startup + "\n### 加密备份与迁移\n" + backup, extensions=["fenced_code"]
) + "</section>"
html += """</main></div><script>
const answers = [
 ["按大肥鱼的计划，12 月 4 日上线。","对象来自上一句「功能 A 怎么排期」，动作与日期来自大肥鱼回复的「计划周五上线」。","如果点着 A 的消息问「它哪天上线」，引用会指明对象。B 的排期与 A 的复盘记录都不能回答这次提问。"],
 ["你计划在 12 月 11 日复盘功能 A。","12 月 8 日提问时，「这周五」指 12 月 11 日。「我」绑定你的发言身份。","大肥鱼在前一周说的「周五」已经过去。提到同一个 A 不足以符合这次的日期和执行者。"],
 ["大肥鱼给 A 排的是 12 月 4 日。现有证据还不能确认已经上线。","A 的计划可以说明当时怎样安排。要确认上线，需要实际结果及相应来源。","即使过了 12 月 4 日，日历也不能代替一条完成回执。"],
 ["按大肥鱼的排期，A 定在 12 月 4 日，B 定在 12 月 7 日。","原话也可以只有一句：「功能 A 和功能 B 分别在周五和下周一上线。」A 与周五配对，B 与下周一配对，两项都引用同一个「上线」。","若只找到 A 的日期，就回答 A 的排期，并说明 B 缺少记录。"],
 ["大肥鱼当时说「计划周五上线」。","他回复的上一条是「功能 A 怎么排期？」。这条上下文解释了他指什么；引号里保留他的措辞。","「12 月 4 日」是服务端根据发言日期算出的目标日。不把后来算出的日期写进引文。"],
 ["如果在 12 月 3 日问，A 排在这周五，即 12 月 4 日。","以提问时间计算，「这周五」是 12 月 4 日，「下个星期五」是 12 月 11 日。一条排期只需要落在一个备选日。","功能 B 在 12 月 7 日上线的计划既不符合对象，也没有命中给出的两天。"],
 ["按大肥鱼给出的排期，功能 A 计划于 12 月 4 日上线。","12 月 8 日说的「上周的周五」是 12 月 4 日。用这个具体日期筛过候选，再从原事件取功能名。","B 的目标日是周一。角色后来复述 A 的排期，清单仍只列一次。"],
 ["只凭「周五上线」，还不能确定指 A、B，还是两项都上线。","这次把上一句换成「A 和 B 怎么排期？」。上文确实提到 A 和 B，但没有把其中哪一项与周五连起来。","仍可以逐字引用大肥鱼的回复。要把日期落实到某个功能，需要进一步说明对象的原话。"],
 ["按大肥鱼的排期，功能 A 计划在 12 月 6 日上线。","12 月 3 日，你问大肥鱼 A 哪天上线。小绿说「我先静音」，大肥鱼才说「回你刚才的上线问题，三天后」。现场只有你的提问符合指代。","即使答句先送到服务器，迟到的原问题也能触发重看。当时说过的顺序由发言时间确定；若出现第二个同样合理的问题，对象就需要重新核实。"],
 ["12 月 11 日下午上线，具体几点还不知道。","如果原话改为「功能 A 计划下周五下午上线」，由 12 月 3 日的上海日历可确定下周五是 12 月 11 日。","「下午」是说话人给出的精度。日期检索使用的零时边界不能当成上线时间。"],
 ["两处都能问到。A 计划 12 月 4 日上线，B 计划 12 月 7 日上线。","如果开头指定「以下两问只看大肥鱼的排期」，A 和 B 都要按大肥鱼筛选。两问之间即使贴了很长的背景说明，这个条件仍然有效。","如果没有 B 的日期，仍可答出已核实的 A，并说明 B 的排期缺少证据。"],
 ["A 计划在 2028 年 12 月 4 日上线，B 计划在 2027 年 1 月 15 日上线。","把 2026 年 12 月 3 日的两句排期换成「功能 A 后年12月4日上线」和「功能 B 下个月的十五号上线」。","A 的年份从 2026 年向后数两年。B 先从 12 月跨到次年 1 月，再取 15 日。两句都保留完整原话和当时的时区。"],
 ["大肥鱼答的是 A。B 的日期还要看小绿有没有回答。","你先问大肥鱼 A 哪天上线，再问小绿 B 哪天上线。两句都通过群聊指定了发言对象，第二问还抄送大肥鱼。大肥鱼随后只说「周五上线」。","角色能从自己的收件记录看出谁被问到哪件事。大肥鱼公布的周五只落实到 A，小绿可以接着回答她的 B。"],
 ["功能 E 排在 12 月 12 日到 13 日之间。","大肥鱼在上海 12 月 3 日说「功能 E 计划下周末上线」。下周六是 12 日，下周日是 13 日。","问周末有哪些排期，可以找到 E。追问具体选了哪一天，仍需要大肥鱼再说明。"],
 ["龙娘仍可以回答你，小绿也能听见这条新发言。","你在公开群向龙娘提问。她思考期间小绿加入了，服务按现在在场的人重新核对可以说出的证据。","小绿无法领取加入前的原话。大肥鱼曾公开讲过的排期可以在新回答中说明，只在私聊里提过的细节仍受原披露范围约束。"],
 ["纽约 12 月 4 日上午 10:00，上海同日 23:00。","上海 12 月 4 日早上 9 点，纽约还是 12 月 3 日晚上 8 点。大肥鱼说「纽约时间明天上午十点」，从纽约的日历翻到明天。","角色保留原话、发言地和目标时区。无论之后从哪里提问，换算出的都是同一时刻。"],
 ["A 计划在 2027 年 1 月上线，具体哪一天还不知道。","大肥鱼在 2026 年 12 月 3 日说「功能 A 计划在 1 月上线」。这是往后排，下一次 1 月在 2027 年。","1 月 1 日和 2 月 1 日是检索整月用的边界。把其中一天说成大肥鱼定好的上线日，会超出原话。"],
 ["能。群里最后在谈上线，龙娘也可以自己开口聊音乐。","群里有过发言，服务知道龙娘在哪个群、能和谁交流。她选择另起话题时，发出的消息没有引用卡片。","如果她想接着大肥鱼的排期讨论，可以选择听众看得到的原话。回忆时能查到她实际引用了谁。"],
 ["能。2026 年 12 月 3 日在上海问，下周五是 12 月 11 日。","即使龙娘之前从未听过你的排期，也能用这次消息的时刻和时区翻日历。","如果接着问那天要做什么，她才需要查谁曾经约过什么事。日期和约定分别回答。"],
 ["能。你引用的是大肥鱼问的「功能 A 怎么排期？」。","你和龙娘都在原群，当前听众也能看到那条消息。服务沿着你选中的消息取发言人和原文。","这句问话足以证明他问过排期。若想知道上线日，还要找到他后来的安排。"],
 ["按大肥鱼当时的说法，功能 A 的故障原因是证书过期。","你的问句给出了功能 A，中间有人说去倒水，大肥鱼随后接回故障原因的问题。他的答句给出了证书过期。","记忆保留两处原话和各自的发言人。缺少修复结果时，不能再推出故障已经修好。"]
];
const buttons = [...document.querySelectorAll(".choices button")];
buttons.forEach((button,index)=>button.addEventListener("click",()=>{
 buttons.forEach((item,i)=>item.setAttribute("aria-pressed",String(i===index)));
 ["answer","proof","excluded"].forEach((id,i)=>{document.getElementById(id).textContent=answers[index][i]});
}));
</script></html>"""
(HERE / "partner-companion-report.html").write_text(html,encoding="utf-8")
