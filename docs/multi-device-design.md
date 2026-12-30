# Rainbow Mates 多端同步与设备执行设计

已部署至 https://partner.korilin.com 。Mac Studio 和 MacBook Pro 都运行桌面端与执行设备。当前只给 Mac Studio 开放编码和推理能力，两台机器都允许用户、大肥鱼和小龙娘操作已登记的设备状态页。角色推理已启用，按 UTC 统计调用次数，不设次数上限。可在「我的设备」中暂停新调用。下文中的手机、桌宠、跨节点任务迁移和性能目标属于后续设计范围。

## 1. 放在哪里

| 位置 | 常驻内容 | 不可用时 |
|---|---|---|
| korilin.com | 一个改造后的 Partner Server 进程。会话目录、消息、任务、角色状态、记忆、推理统计、设备注册和调度共用一个服务端 | 客户端保留本地历史和待发箱。禁止脱离中心新发远程指令 |
| Mac Studio | 常驻 Device Agent，可提供 BGE-M3、Codex、DSH、已授权的工作区与服务 | 其他经授权且环境匹配的设备可接新推理。没有推理节点时仅收消息，任务显示等待 |
| MacBook 等 | Rainbow Mates 客户端。用户可独立开启 Device Agent，选择提供哪些能力 | 退出聊天客户端不影响常驻 Agent，设备睡眠则离线 |
| 手机、桌宠、浏览器 | 共用用户身份和会话目录，持有独立设备凭证 | 重连后补拉，移动端不承担常驻任务 |

云端是唯一能修改角色状态的进程。每次角色观察、决定是否回应、更新关系和记忆，仍走现有 Partner Server。执行节点只返回推理输出、向量或操作结果。无需同步几份可写的角色数据库，也无需把聊天界面当作任务中转站。可信边界包含云主机和用户授权处理上下文的推理节点，云端能看到明文数据。

### 容量依据

2026-12-30 18:41 左右，北京时间。CentOS Stream 9、x86_64、2 vCPU、1608 MiB 内存、1024 MiB Swap、根盘约 40 GiB。抽查可用内存约 903–927 MiB，磁盘剩余约 17.8 GiB。server-monitor 最近 1440 个分钟采样 CPU 平均 1.45%、P95 1.60%、最高 12.19%，已用内存最高 747 MiB。sar 近一周 1001 个十分钟样本最低可用内存约 865 MiB，Swap 使用均为零。采样不代表瞬时极值。未测公网带宽上限。

本机 32 GiB Mac 上，空数据、禁推理、无编码模型的 Partner Server RSS 约 79 MiB。现有 ONNX 编码子进程用两组本地中文样本测得 RSS 峰值约 1572 MiB。平台不同，不能直接推算 Linux 峰值。云端进程禁止拉起 ONNX 或 CLI，按下述资源指标在目标机验收。

## 2. 用户、会话和设备分开

云端以 GitHub 数字 ID 识别账号，更改登录名不影响已有数据。首次配置时以 GITHUB_OWNER_ID 绑定原有数据目录，绑定值保存在 social.sqlite，配置不一致时拒绝启动。其他用户在 accounts/<GitHub 数字 ID>/ 下各自拥有 partner.json、social.sqlite、experience.sqlite 和 attachments/。每个账号独立运行会话目录、角色、设备调度和用量统计。新用户需要连接自己的推理节点。现有 SSH 备份只导出部署所有者的数据，不包含其他账号。

HTTP 与 WebSocket 都根据服务端签发的凭据选择账号，客户端传入的账号字段不能决定访问范围。设备和渠道凭据先校验路由签名，再由所属账号校验授权。管理页请求须带有与 Cookie 对应的会话证明，避免旧标签页在切换登录后操作另一个账号。网页小窗的渠道权限随网页登录失效。无请求、连接或任务的账号空闲五分钟后释放内存，下次访问重新加载。内存紧张时可提前释放，接近系统上限时暂缓加载新空间。

- 服务端为本人创建 accountId。Rainbow Mates 的 clientId 由服务端根据产品和账号生成。spaceId 是会话 UUID，deviceId 只用于凭证、执行节点和本地游标。桌宠可进入授权的同一会话，也可以有独立空间。角色记忆仍归 roleId。
- 服务端保存会话名称、成员、提示模板版本、分组和默认工作区。客户端提交模板，服务端按权限校验后生成 channel_version，设备重连只订阅。修改用 expectedRevision，过期返回 409 和当前版本。删除保留墓碑，旧设备不能重建已删除会话。移除成员停止其未来投递，不删除角色自己的历史经历。
- 账号、设备和角色分开鉴权。由 GitHub 验证用户身份，服务端按账号数字 ID 授权，每台设备单独签发令牌。桌面端把令牌写入 rainbow.sqlite 的 device_login 表，Agent 写入 credential.json，两者均为 0600 明文文件，同用户进程可读，可单台撤销并断开连接。普通客户端拿不到 PARTNER_API_KEY、其他设备的凭证或 CLI 登录信息。
- 保留原始发送时间、发送时区、服务端接收时间和会话版本。断线重发沿用 shared/channel-delivery.mjs 的记录语义，服务端核对作者、版本、引用和当前权限。上周说的“周五”不能因下周重连改成另一天。历史补录不能触发新设备操作。

### 存储与接口

复用 social.sqlite 的 channel、channel_version、channel_message、channel_receipt、channel_output、channel_task、task_attempt。正式记忆留在 experience.sqlite，角色配置继续由服务端持有。新增以下逻辑表，ID 全局唯一，时间统一存 UTC 毫秒。

| 表 | 关键列与约束 |
|---|---|
| device | id、account_id、public_key、permissions、revoked_at、last_seen。在线状态以当前连接和心跳为准 |
| space_meta / account_event | space_id、channel_id、revision、deleted_at、元数据。目录、已读、设备状态变化按 account_id 和 seq 增量拉取 |
| read_position | 主键 account_id + channel_id，保存服务端消息对应的 output_seq，只增不减 |
| resource | device_id + resource_id 唯一，kind、label、capabilities、policy_revision。绝对路径和启动参数只存目标设备 |
| execution | id、task_id、attempt_id、step_id、role_id、device_id、resource_id、action、args_hash、expires_at、state、result。逻辑步骤唯一，重传不得换 ID |
| execution_event | execution_id + event_seq 唯一，记录授权、派发、执行与检查结果。敏感日志不写聊天库 |
| inference_job | id、role_id、source_id、purpose、worker_id、lease_version、deadline、state、结果引用。一次推理一个 id，重复回包只采纳一次 |

新增 /v3 接口，在同一个 Partner Server 进程内调用 Channels，沿用原有渠道权限过滤。避免在云端另建一套聊天记录。

1. GET /v3/sync?after=… 返回账号目录增量和下个游标。新设备从同一事务生成的目录快照及水位开始，再逐会话获取授权历史。列表分页，过旧游标返回重新取快照标志。
2. POST /v3/spaces/{id}/messages 使用客户端生成的 messageId。先写本地 SQLite 待发箱，再提交。服务端从凭证解析作者，调用现有 Channels.record 事务。相同 ID 和内容返回原回执，内容不同返回 409。只有持久化成功才清待发箱。
3. GET /v3/spaces/{id}/outputs?after=… 复用 Channels.read。WebSocket 负责唤醒补拉，掉线按同一游标恢复。原 channel_output.seq 跨渠道递增，存在跳号，不可要求连续。先按用户过滤再分页。任务进度、角色回复及用户原消息均通过该流合并，乐观消息按 ID 替换。
4. 客户端将投影结果和每个渠道的游标放入同一 SQLite 事务。已读上报服务端消息序号，不使用现有本地 messageSeq。A 看完，B 的未读随之更新。草稿、窗口布局、缓存、设备设置不共享。移动端后台恢复走补拉。
5. 角色收到消息只由 channel_receipt 驱动，所有设备读历史均无角色副作用。群内每位角色各有一条观察记录，发送角色跳过自己，@ 不决定执行权限。任务活动仅推摘要，长日志按权限按需取，附件独立按内容 ID 下载，禁止把本机路径当共享文件。

## 3. 从 A 让大肥鱼操作 B

B 安装独立于 Electron 的用户级 Agent，macOS 使用 LaunchAgent，Linux 使用 systemd 用户服务。B 主动连 /v3/agent 的 WSS。心跳 20 秒，60 秒失联标记离线。重连上报能力和未确认结果。不开放 B 的入站端口。无登录会话时不能承诺启动图形应用。

例如用户在 B 登记一个名为“预览站”的服务，设备本地保存服务管理器标识、启动方式、健康检查地址和允许读取的日志范围。云端只看到 B、preview、允许的动作。中心 Partner Server 自身的恢复需由 systemd 保障，不能依赖已停机的角色唤醒自己。

1. A 发送“让大肥鱼把 B 的预览站打开”。服务端持久化消息和角色收件记录。大肥鱼调用 device.list 和 service.list。存在同名设备或服务时先澄清，记忆只能提供候选。
2. 服务端给本轮任务发临时 MCP 权限，只暴露 device.list、service.list、service.status、service.ensure_running、service.logs。由服务端绑定用户、角色、任务和目标，模型不能自行填写授权身份。普通群成员、网页、日志和角色转述均不能赋予执行权限。
3. 控制请求包含 executionId、taskId、attemptId、stepId、deviceId、resourceId、action、expiresAt。云端和 B 分别核对用户、角色、资源、动作、有效期与批准记录。B 只按本地注册表调用固定操作，不接受模型提供的 shell、任意 URL 或提权参数。只读和已授权服务启动可自动执行，重启、停止等需单次确认，确认界面展示目标和动作。
4. B 在本地 SQLite 以 executionId 落盘，按资源串行，先查现状，已健康则直接返回。否则启动受管服务并在限定时间内轮询健康检查。进程已启动但健康检查未通过要明确区分。仅回传退出状态、观察时间和脱敏错误摘要。
5. 结果写入 execution_event 和现有任务活动流，投递给正在等待的角色，按 messageId 或 executionId 去重。所有终端看到同一条结果。记忆提取器从任务结果提取经历，区分请求、尝试与实际成功。下次查询仍向 B 读取实时状态。

操作状态为 requested → awaiting_approval → dispatched → running → succeeded / failed。也允许 denied、expired、cancelled 和 unknown。默认离线不积压启动指令，用户显式选择“上线后执行”才设置截止时间。在派发前和执行前都检查时效和撤销。若机器在副作用后断线，先查询本地执行记录和服务实际状态；无法确认则显示未知，不能盲重试或切到另一设备。取消已开始的操作不等于撤销已产生的结果。

## 4. 如何把计算移出云主机

- partner-server/service.mjs 已支持注入 locate、readCatalog、readSkills、run、createMemory。将本地二进制发现与目录校验抽成运行节点接口，服务端根据授权节点的能力清单选择。聊天推理节点与操作目标可以不同。把 cwd 换成 deviceId + workspaceId，由目标端解析真实路径并再次检查目录边界、符号链接、写权限和附件。
- partner-server/inference.mjs 统一管理暂停、停用和调用记录。没有可用执行节点时进入 waiting_worker，节点上线再唤醒，等待期间不计次数。领取推理任务时同一事务记录调用和生成 lease_version。修改 channels.mjs 的收件选择逻辑，等待节点不占用 30 秒处理租约。超时旧节点的结果不可覆盖新结果。已开始但结果未知的付费调用不得自动换机重跑。
- Codex 和 DSH 凭证只在授权设备本地。原生线程按 provider + deviceId + workspaceId + taskId 绑定。设备缺席时挂起该任务，明确迁移时按云端检查点建立新线程，先核对文件和未决动作。不能把 nativeId 当作跨设备会话。
- 现有 memory/mcp.mjs 发的是本机工具地址。远端 Agent 需启动仅绑定回环的 MCP 桥，按 jobId 通过已认证 WSS 回调云端。云端用原调用的角色与权限执行记忆检索、来源读取及设备工具，任务结束立即撤销。Codex 与 DSH 都接同一工具协议。纯聊天推理节点不得获得本机任意命令权限。
- memory/service.mjs 已允许注入 encoder。云端改用 RemoteEncoder，按同一模型版本、切片协议和 1024 维规格验证返回值。设备离线时结构化查询和全文检索继续，向量待补，不反复启动失败的本地进程。当前 retrieval-worker.mjs 会遍历候选向量，限制并发并记录耗时，数据变大后用真实查询评测再决定是否更换索引。
- 所有推理设备离线时，云端仍可同步、排队和展示状态，无法产生新的模型回复。若要求全天对话，可另行启用服务端直连模型 API 的受限运行时，需单独设置费用上限、上下文授权和超时。默认禁用，不因设备离线自动调用付费 API。

## 5. 部署与验收

使用现有 Nginx 443，使用 partner.korilin.com，转发到回环监听的 Node 服务。网页管理操作要求登录，备份接口只允许从服务器本机调用。专用非 root 用户，数据目录权限 0700，不挂载 Docker socket。WSS 转发配置 Upgrade/Connection，代理超时高于心跳。服务端不安装 ONNX 权重或 CLI，拆分设备端依赖。单进程 SQLite WAL，数据库只放本地磁盘，限制长事务并监测 WAL 大小。

### 运行和恢复

在已准备好 Node、rainbow 系统用户、TLS 与 /etc/rainbow/partner.env 的主机上，用 `bash deploy/publish.sh` 发布。GitHub 的 Developer settings → OAuth Apps 中将主页设为 https://partner.korilin.com/ ，回调设为 https://partner.korilin.com/auth/github/callback 。无需启用 Device Flow。执行 `node deploy/configure-oauth.mjs` 打开单次本机配置页。工具使用 gh 当前登录的 korilin 数字 ID 绑定原有数据目录，配置通过 SSH 写入 /etc/rainbow/github.env，权限 0600。不要把应用密钥存进仓库。

- 管理网页与同伴小窗共用 Secure、HttpOnly、SameSite=Lax Cookie。浏览器会话保存在服务端内存中，七天过期，服务重启或退出登录会失效。
- 桌面端和执行端启动本机回环监听并在浏览器发起 GitHub 授权。服务端以 state、浏览器 Cookie、PKCE 验证十分钟内的回调，调用 GitHub /user 核对数字 ID。GitHub 访问令牌只用于本次身份检查。设备从本机回调取得一分钟有效的单次票据，凭本地随机校验值兑换独立设备凭证。在「我的设备」可撤销其他设备。登录操作需在发起登录的设备上使用浏览器。
- 旧配对入口已删除。已签发的设备登录保持有效，直至退出或被撤销。PARTNER_API_KEY 仅用于服务器内部鉴权与 SSH 备份，不在任何用户页面填写。

两台 Mac 各自保留 ~/Library/Application Support/Rainbow Mates/rainbow.sqlite 与 Rainbow Mates Agent/credential.json。禁止把数据库、WAL 或凭证文件放入同步盘。旧钥匙串条目不会被读取、迁移或删除。备份端首次执行 node deploy/backup-mac.mjs init，在 ~/.config/rainbow-mates/backup.key 生成独立随机密钥。密钥需另行妥善保管，丢失后无法恢复对应快照。再次备份运行 node deploy/backup-mac.mjs，经 SSH 导出流式加密快照到 ~/Library/Application Support/Rainbow Mates Backups，并在临时目录恢复校验。用 node deploy/backup-mac.mjs restore 文件路径 恢复到新目录，核对内容后再切换服务目录。恢复后重新登录设备。

### 验收

暂停角色推理后，两端分别在浏览器完成 GitHub 授权，命令为 node test-support/verify-device-sync.mjs A或B 同一批次号 服务地址 对端设备名 device-status。脚本在真实云端执行服务状态查询和启动、重复发送、已读、引用回复及删除同步，最后撤销测试客户端。模型调用通过本地协议测试覆盖。24 小时稳定性和延迟分位数尚未实测。
