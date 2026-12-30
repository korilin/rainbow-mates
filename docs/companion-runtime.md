# Rainbow Mates 第 4 版角色运行说明

本页以仓库实现为准。[设计稿](./companion-refactor.html)中的表名、接口示例、容量目标与测试门槛属于设计阶段。部署时使用新数据目录，不要将旧服务指向新库或将新服务指向旧库。

## 入口和职责

|阶段|代码入口|模型决定|程序保证|
|---|---|---|---|
|接收|`channels.mjs`、`service.mjs#recordObservation`|无|渠道按实际成员逐角色分发，自己发出的消息只记入观察。观察、角色原文与执行结果归因同事务提交|
|写入|`memory/service.mjs#process`、`memory/protocol.mjs`|结合已见引用链和前文拆事件、标注时间语义、引文与字段，决定暂留、跳过、修订或巩固|`memory/event.mjs` 核对字段来源和 UTF-16 范围，`memory/time.mjs` 用 Temporal 处理日期、时区、精度和重复规则|
|理解和回忆|`companion/deliberation.mjs#recall`|按话题、指代和当前关注点提出检索意图，区分线索和硬约束|校验限制引文，等待之前未整理的经历，调用混合检索，按实际见过的来源分区|
|审证和决定|`companion/deliberation.mjs#run`、`memory/query-evidence.mjs`|判断证据能回答什么、他人意图、事件对自己的意义、是否开口或做事|引用和版本必须存在，执行结果需独立凭据，禁止默认改发给其他人|
|感受和成长|`companion/appraisal.mjs`、`brain.mjs`、`social.mjs`|有依据地评价感受、需求与反馈，提出假设、目标和偏好变化|衰减、限幅、按原因去重、撤销旧贡献、保留反例，锁定身份内核|
|表达与执行|`companion/expression.mjs`、`channels.mjs`、`fleet.mjs`|按公开资料写回复和任务内容，另一会话复核语义|不提供私有会话或工具，限制目标、版本、受众、工作区、设备权限和实际回执|
|主动行为|`companion/life.mjs`、`reminder.mjs`|选择接受、澄清、拒绝或另行考虑|只有原话有据、时间明确且被接受的提醒进入履约。检查场合和实际送达，按民用日期计算下一次|

## 一条消息如何处理

```text
通道受理 → 每个收件角色独立观察
             ├─ 原文入库 → 后台分段提取 → 结构字段、全文、向量
             └─ 私有理解 → 检索 → 审证、评价和意图
                                      ├─ 只听、反思、延后
                                      └─ 公开表达 → 核验 → 发言或工作，允许同时进行
                                              ↓
                            状态与动作提交 → 实际反馈再进入观察
```

客户端仅提供认证消息、原文和渠道约定。`@`、引用和抄送是线索。群内点名某人仍然是群内公开发言。以前在场的人退群后仍能回忆，新成员没有以前的观察。公开表达须核验每一个必要来源的披露范围。

开启记忆时，普通沉默回合通常有理解、决策两次前台调用。发言或任务还会调用公开表达和核验。独立记忆提取按角色、来源与分段另计，空闲整理、重试和任务也另计。角色未配置模型或模型停用时，原文与待处理状态保留。已受约且场合仍有效的提醒不依赖新一轮推理。调用记录在 `inference_log` 查看。

## 排期示例

12 月 3 日群 A 先谈「功能 A 怎么排期」，大肥鱼接着说「计划周五上线」。另一条是「功能 B 计划下周一上线」。若上下文足以定位对象，模型从前一条提取功能 A，保存对应引文。事件来源仍为大肥鱼的原话，执行者未知。时间表达式 `{op:"weekday",isoDay:5,weekOffset:0}` 锚定 2026 年 12 月 3 日和 Asia/Shanghai，落到当地 12 月 4 日的整日区间。B 的目标为 12 月 7 日。未明确对象时可以 hold，不能凭另一个角色的消息补全。

查询「功能 A 什么时候上线」时，功能 A 和上线分别作为软线索。向量、FTS5 分词与字对、结构字段、引用并集召回，按倒数排名融合、概念覆盖率、记忆强度排序。日期是待回答的字段。B 可入选，无法用来填写 A 的日期。12 月 8 日问「这周五有什么安排」时，明确的目标时间区间变成 12 月 11 日。计划日期不证明工作已完成。对于有引用的历史版本，按当时已知时间查询，提交前重新核对版本。

## 数据与诊断

每账号一个 `social.sqlite`。`event / observation / source` 保存事件、实际收件关系与该角色的提取输入。`memory / memory_revision / version_source / memory_slot / slot_evidence / memory_time` 保存情节、历史版本和字段证据。`fields / memory_fts / vectors` 用于检索。`decision / brain_choice / turn_result` 对应一次决定及其结果。`mind_impact` 保存情绪变化的原因、参数、前后值和被覆盖关系。`social_evidence` 保存针对具体人的可撤销判断。`action / life_wake` 跟踪约定，`brain_feedback / brain_resolved_prediction` 记录预期和真实反馈。

以下是本地副本上的只读诊断示例。绑定角色 ID 和观察事件 ID，不使用客户端显示名。

```sql
SELECT role, event_id, kind, json_extract(body,'$.retrieval') AS retrieval
FROM brain_choice WHERE role = :role AND event_id = :event;
SELECT source_id, cause, superseded_by, snapshot
FROM mind_impact WHERE role = :role ORDER BY seq DESC LIMIT 10;
SELECT attempts, retry_at, error FROM owner_state WHERE json_extract(owner,'$[0]') = :role;
```

记忆强度按 30 或 120 天半衰期下降，已使用的有效记忆按回合去重增强。弱记忆仍可检索。七天清理只作用于已处理且无证据依赖的提取原文，不能视作删除渠道消息或整份个人历史。后台整理按空闲和日期触发。模型没有直接删除个人记忆的指令。

## 切换和验证

1. 停服，先核对未结任务和待发动作，离线保留原目录。新库 `user_version=4`，备份头 `RAINBOW04`。旧格式直接拒绝，不做迁移或兼容读取。
2. 在仓库运行 `npm ci --prefix partner-server`。设置新的空 `PARTNER_DATA_DIR`，使用现有登录和运行环境配置启动。新库中的角色资料、会话和设备绑定需要重新设置。回退时停新服务，用原代码与原目录成套恢复。
3. 运行 `npm test`。`test/channel-memory.test.mjs` 覆盖 A/B、跨端、退群和新成员。`test/companion-expression.test.mjs` 覆盖沉默、隐私与核验。`test/brain-state.test.mjs` 覆盖情绪与结果撤回。`test/channel-composed-decisions.test.mjs` 覆盖并行发言、修订任务和重启。
4. 确认本地已绑定的推理环境和额度后，可以使用 `scripts/verify-partner-brain.mjs` 进行真实模型联调。离线测试中的语言判断使用受控输出，不足以证明模型对未知表达的理解质量。

## 与设计稿的差别

保留现有通道队列、按角色串行处理和任务版本协议。记忆提取与当前聊天理解是两个独立作业，收件时事务保证原文持久化，抽取随后完成。结构化事件和已选择的动作在各自事务中生效。未引入跨消息合批、通用行动依赖图、整套派生数据删除重算或新的管理端重放工作台。关系、叙事和成长在决定及后续反馈中更新，没有单独每 20 条运行一次的自主反思任务。公开语义核验有误判可能，程序独立约束权限、版本、来源和实际结果。
