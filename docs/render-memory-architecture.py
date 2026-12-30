"""Render the checked-in technical figure. Use RAINBOW_CJK_FONT for a local Chinese font."""
import os
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
W, H = 1520, 1510
SCALE = 2
canvas = Image.new("RGB", (W * SCALE, H * SCALE), "#F7F6F0")
draw = ImageDraw.Draw(canvas)
ink, muted, teal, purple = "#1E3231", "#4E6261", "#18574F", "#514876"
font_cache = {}


def font(size, bold):
    if (size, bold) not in font_cache:
        configured = os.environ.get("RAINBOW_CJK_FONT")
        candidates = [configured, "/System/Library/Fonts/STHeiti " + ("Medium" if bold else "Light") + ".ttc",
                      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"]
        path = next(Path(f) for f in candidates if f and Path(f).is_file())
        font_cache[size, bold] = ImageFont.truetype(str(path), size * SCALE)
    return font_cache[size, bold]


def label(x, y, s, size=23, color=ink, bold=False):
    draw.text((x * SCALE, y * SCALE), s, font=font(size, bold), fill=color, anchor="lt")


def rect(x, y, width, height, bg, edge=None, radius=14):
    draw.rounded_rectangle(tuple(value * SCALE for value in (x, y, x + width, y + height)),
                           radius * SCALE, fill=bg, outline=edge, width=2 * SCALE)


def connector(x, y):
    draw.line((x*SCALE, y*SCALE, (x+34)*SCALE, y*SCALE), fill=teal, width=3*SCALE)
    draw.polygon([((x+34)*SCALE,y*SCALE),((x+22)*SCALE,(y-7)*SCALE),
                  ((x+22)*SCALE,(y+7)*SCALE)],fill=teal)


def card(x, y, width, heading, lines, bg):
    rect(x, y, width, 160, bg)
    label(x+20,y+22,heading,28,teal,True)
    for i,line in enumerate(lines):
        label(x+20,y+72+i*34,line,21)


def table(y, headers, rows, widths, row_height):
    x0=54
    rect(x0,y,sum(widths),48,"#DEEAE3",radius=3)
    for i,h in enumerate(headers):
        label(x0+sum(widths[:i])+14,y+13,h,21,teal,True)
    for n,row in enumerate(rows):
        top=y+48+n*row_height
        rect(x0,top,sum(widths),row_height,"#FFFFFF" if n%2==0 else "#EDF2ED",radius=0)
        for i,item in enumerate(row):
            for j,line in enumerate(item.split("\n")):
                x=x0+sum(widths[:i])+14
                f=font(21,False)
                if draw.textlength(line,font=f)>(widths[i]-24)*SCALE:
                    raise ValueError(f"Text exceeds column: {line}")
                label(x,top+14+27*j,line,21)


label(54,39,"角色怎样记住「周五上线」",48,ink,True)
label(56,107,"群聊里听见一句话，换到桌宠还能从自己的经历中找回答案。",24,muted)
label(54,176,"收件与提炼",31,teal,True)
xs=[54,418,782,1146]
cards=[
    ("Rainbow Mates / 桌宠",["记录发言当刻的成员与时区","留存作者证明与原文再投递"]),
    ("Partner Server 收件",["保存事件与实际收件角色","按原发时刻重看迟到的前文"]),
    ("角色的整理模型",["一次提取事件和问答归属","从上下文补出省略的对象"]),
    ("服务端校验并发布",["核对原文、事件与具体日期","记忆与原文进度一起提交"])]
for n,(heading,lines) in enumerate(cards):
    card(xs[n],229,320,heading,lines,"#E4EEE6" if n<2 else "#E8E6F0")
    if n<3: connector(xs[n]+324,309)

label(56,402,"执行器发来的任务进度直接写入执行角色的个人记忆，保留状态与原文。",20,muted)

label(54,440,"一项事件如何落库",31,teal,True)
label(56,490,"12 月 3 日，大肥鱼回复「功能 A 怎么排期？」说「计划周五上线」。",24,muted)
table(538,["同一条记忆 · 同一版本","值","证据与解释"],[
    ("对象 / 动作","功能 A / 上线","对象引自上一句，动作引自本句。"),
    ("发言者 / 发言场合","大肥鱼 / 群 A","来自收件信封。执行人、活动地点仍未知。"),
    ("性质 / 目标日","计划 / 2026-12-04","按发言当天算「周五」，跨过插话核对对象。"),
    ("发言日 / 日期精度","2026-12-03 / 一天","目标时间存当地零时到次日零时的半开区间。"),
],[340,370,700],52)

label(54,852,"联合查找与答案核对",31,teal,True)
label(56,904,"先限定角色及明确日期，再合并向量、全文、字段和精确值候选，按线索与证据排序。",23,muted)
table(950,["问法","什么让候选成立","能回答什么"],[
    ("功能 A 什么时候上线？","A1 同时符合 A、上线，有目标日。\nB1 指 B，A2 是复盘。","大肥鱼计划 12 月 4 日上线。"),
    ("我这周五做什么？\n（12 月 8 日提问）","执行者匹配提问者；目标日须\n与 12 月 11 日相交。","12 月 11 日复盘功能 A。"),
    ("功能 A 已经上线了吗？","A1 可证实原排期。实际结果缺回执。","原定 12 月 4 日；实际结果仍待核实。"),
    ("A、B 分别哪天上线？","若同句说「分别」，对象与日期按序核对。","A 计划 12 月 4 日，B 计划 12 月 7 日。"),
    ("大肥鱼说 A 时的原话？","定位 A1 对应版本的发言人和原句。","大肥鱼说「计划周五上线」。"),
],[420,507,483],79)
label(56,1416,"如果上文同时问 A、B，只答「周五上线」，日期有证据，具体指哪一项仍待确认。",22,teal)
label(56,1465,"个人记忆归属  服务实例 × 角色",21,purple,True)
label(645,1465,"问几号可直接算日历。问排期要查角色经历。",21,muted)
canvas.resize((W,H),Image.Resampling.LANCZOS).save(ROOT / "rainbow-mates-memory-architecture.png",optimize=True)

# Companion decision and development, using the same evidence-table notation.
W,H=1520,1270
canvas=Image.new("RGB",(W*SCALE,H*SCALE),"#F7F6F0")
draw=ImageDraw.Draw(canvas)
label(54,39,"一个角色如何做决定，又如何改变",47,ink,True)
label(56,109,"一次行动留下预期。下一次判断时，角色已经知道这个预期后来发生了什么。",24,muted)
label(54,171,"从经历到选择",31,teal,True)
brain_cards=[
    ("获得观察",["群消息、实际任务或工具结果","可按承诺或已开启的时钟唤醒"]),
    ("公开行动备选",["选择听众、引用或另起话题","也可提出具体的工作选项"]),
    ("私下评价并选择",["结合经历，按意愿排列行动","执行首项获准行动或沉默"]),
    ("行动与回执",["开工、公开交付分别记账","同类能力按实际结果更新"]),
]
for n,(heading,lines) in enumerate(brain_cards):
    card(xs[n],222,320,heading,lines,"#E4EEE6" if n<2 else "#E8E6F0")
    if n<3: connector(xs[n]+324,302)
label(56,395,"龙娘思考期间小绿加入了群。服务按新受众重看可说的内容，仍由龙娘决定是否开口或做事。",20,muted)
label(54,433,"她学到的是自己的哪段经历",31,teal,True)
table(494,["发生的事","变化如何落库","下次怎样用"],[
    ("提出可检验的预期","brain_choice 保存选择、备选、理由与预期。","同一事件只提交一次。"),
    ("获得行动结果","按工作版本关联原选择、行动者和结果。","提醒送达与本次履约在同一事务结算。"),
    ("发现预期错了","同一决定的终态可修正局部工具结果。","能力判断与行动倾向可以下调。"),
    ("长期反思自己","自我判断保存独立支持与反例，证据可撤销。","关注点与后天偏好会改变决策。"),
],[330,550,530],62)
label(54,845,"两个相同的起点，两种成功预期",31,teal,True)
label(56,899,"因果回归固定新任务、可选行动与初始角色，只改变此前独立经历的成败。",23,muted)
rect(54,958,683,162,"#E0EDE4")
label(80,987,"五次工作得到成功回执",26,teal,True)
label(80,1049,"成功预期上升，仍由本人决定是否接手。",24)
rect(767,958,697,162,"#E8E6F1")
label(793,987,"五次工作得到失败回执",26,purple,True)
label(793,1049,"能力判断下调，仍由本人决定是否接手。",24)
label(56,1176,"持续的身份属于角色。外部表达只取得此场合可披露的证据，私人经历仍能影响她选择什么。",22,muted)
canvas.resize((W,H),Image.Resampling.LANCZOS).save(ROOT / "partner-brain-architecture.png",optimize=True)
