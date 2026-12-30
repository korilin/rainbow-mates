# Rainbow Mates

Rainbow Mates 是桌面会话客户端，负责私聊、群聊、分组、消息和任务。`partner-server/` 是可单独启动的角色服务，负责角色身份、观察、情绪、关系、持续记忆、主动行为和 Codex / DeepSeek Harness（DSH）执行。两个项目在同一仓库维护，通过 HTTP 投递消息，并通过 WebSocket 接收回复和任务进度。

## 多端使用

云端开放 GitHub 登录。首次登录自动创建个人空间，同一账号的设备共享会话。不同账号的角色、记忆、附件、推理用量及设备权限彼此独立。新用户需自行连接执行设备并配置模型。

当前部署地址为 https://partner.korilin.com 。打开「我的设备」查看在线设备，在目标设备的「设备状态页」点击「启动并检查」。桌面设置、角色管理网页和同伴小窗均使用 GitHub 登录。添加执行设备时运行 `node device-agent/cli.mjs login https://partner.korilin.com 设备名`，在浏览器完成 GitHub 授权。详见[多端部署与恢复](docs/multi-device-design.md)和[设备授权](device-agent/README.md)。

桌面和执行端的登录令牌只保存在各自的 0600 明文文件中，同一用户下的进程可以读取。备份密钥单独保管。运行时不使用 macOS 钥匙串。下方 macOS 签名说明只适用于构建。

## 本地启动

需要 Node.js 22.13 或更新版本。在 **运行服务的机器** 上安装并登录所需的 Codex 或 DSH。服务默认监听 `127.0.0.1:47821`，使用独立的数据目录。 如果已经试运行过开发中的数据库格式，首次启动正式版本时将 `PARTNER_DATA_DIR` 指向一个新的空目录。后续重启和备份均沿用这份正式数据。

```sh
npm ci --prefix partner-server
npm run setup:partner-model
PARTNER_API_KEY="$RAINBOW_PARTNER_KEY" RAINBOW_CLOUD=1 npm run start:partner
```

将 `RAINBOW_PARTNER_KEY` 设为你生成的随机密钥。`setup:partner-model` 下载并核对固定版本的记忆模型，首次完整下载约 592 MB。也可以用 `PARTNER_MODEL_DIRECTORY` 指向已准备好的模型目录。缺少向量模型时仍可管理角色和执行会话。消息与角色状态存入 social.sqlite，正式记忆存入 experience.sqlite。结构字段和全文检索可独立使用，编码器恢复后补建向量。

1. 启动前配置 GitHub OAuth App 的 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_OWNER_ID`（账号数字 ID）与 `RAINBOW_ORIGIN`（HTTPS 根地址，不带末尾斜线）。回调地址为 `RAINBOW_ORIGIN/auth/github/callback`。管理密钥只用于本地运维。部署细节见[登录与设备授权](docs/multi-device-design.md#运行和恢复)。
2. 在另一个终端执行 `npm ci` 和 `npm start`，或打开已打包的 Rainbow Mates。进入「设置 → Partner Server」，填写服务地址并点击「使用 GitHub 登录」。在角色管理网页用同一账号登录，配置模型。云端模式需要单独注册执行设备。
3. 打开私聊或群聊进行对话。修改服务端角色后，可在桌面「角色」页立即刷新。

### 推理开销与暂停

服务启动后，例行思考默认关闭。可以在角色档案单独开启。到期承诺仍能唤醒角色，前提是允许主动行动且处于非安静时段。聊天、记忆提取、空闲整理、到期行动和任务都可能调用已登录的模型。单次聊天通常包含公开拟稿和私下选择，还可能有问题解释或证据核对。

每次调用原生运行时前，服务在 social.sqlite 的 inference_log 预扣一次。失败、取消和重启不退还。默认按 UTC 统计，全服务每天 96 次、每月 960 次，单角色每天 60 次，后台每天合计 36 次，其中自主唤醒每天最多 6 次。同一角色处理同一前台事件累计最多 12 次。同一话题下角色发言引发的推理每天合计最多 24 次。单次提示限 256000 字节。这些数字限制的是运行时启动次数。一次原生会话内部仍可多轮请求，无法据此保证具体金额或 token 上限。

可在启动进程前通过环境变量 `RAINBOW_INFERENCE_LIMITS` 覆盖单项，例如 `'{"day":20,"month":100,"background":5,"wake":0}'`。完整键名见 `GET /v1/state` 的 `inference.limits`。设置 `day` 为 0 可以禁止新的推理调用。管理页显示当日和当月用量。接口另按角色、运行时和用途分组。

遇到认证、余额或权限错误会持久停用相应运行时。修复账户后在管理页解除停用。记忆整理连续两次失败或用尽额度后保留来源并暂停，需要单独点击「继续整理记忆」。对应管理接口为 `POST /v1/inference/resume`（传 provider，例如 deepseek）与 `POST /v1/memory/resume`（传 roleId）。解除暂停不重置已用额度，也不会自动发送已终止的旧答复。

### 工作区与远程连接

- 如需让角色访问指定工作区，在服务端设置 `PARTNER_WORKSPACE_ROOT`。会话路径需同时存在于客户端和服务端，并位于该根目录下。未配置根目录时，服务使用自己的默认工作目录。
- 开启写操作需要服务端显式设置 `PARTNER_ALLOW_WRITE=1`，同时允许该会话写入。客户端侧文件预览与引用仍读取客户端文件，跨机器时双方的路径及文件不自动同步。
- 用 `PARTNER_HOST`、`PARTNER_PORT` 调整监听，用 `PARTNER_DATA_DIR` 调整角色和记忆的保存位置。跨机器连接时，将服务放在 HTTPS 反向代理后，并使用 HTTPS 根地址配置客户端。API key 同时拥有角色管理和执行权限，仅供管理员使用。

### 打包 macOS 客户端

```sh
npm ci
npm run package:mac
```

Rainbow Mates 使用项目独立的自签名证书 `Rainbow Mates Local Signing`。打包会固定应用标识、证书指纹和旧版签名要求，并校验主应用、Electron Helper 和框架。验签失败时保留原来的应用包。角色服务另行启动。

- 本机默认钥匙串已有对应证书和私钥时，打包无需备份文件。可用 `npm run setup:mac` 检查签名身份。
- 新电脑请从维护者处安全取得原始加密备份，放到 `build/signing/identity.p12`，执行 `npm run setup:mac`。脚本先校验备份摘要，再由 macOS 弹窗收取密码。请分开保管密码和备份。仓库仅应跟踪 `certificate.pem` 和 `identity.json`，不要提交私钥。
- 单独验签可执行 `node scripts/verify-signing.mjs "/Applications/Rainbow Mates.app"`。脚本不修改系统信任设置。自签名可保持应用身份一致，不能代替 Apple Developer ID 签名和公证，下载的包可能被 Gatekeeper 拦截。

#### GitHub Actions 手动打包

在仓库 Actions Secrets 配置 `RAINBOW_CERTIFICATE_BASE64`（上述原始 p12 的 Base64）和 `RAINBOW_P12_PASSWORD`（备份密码）。在 main 分支手动运行 Signed Rainbow Mates macOS build。工作流向临时钥匙串导入身份，打包后清理并还原搜索列表，解压复验成功后保存 arm64 ZIP 七天。缺少密钥或证书不符会中止。工作流仅生成测试构件，不发布版本或回写版本记录，重复运行可能产生相同版本号。

## 版本号

应用显示 `大版本.业务版本.小版本.包版本`，例如 `0.1.0.007`。前三段来自 `package.json` 的 `version`，在明确要求升级时修改。大版本仅用于重大重构或业务变动。业务版本用于功能发布，小版本用于该版本内的修复和小功能。

每组前三段的首包使用 `000`，此后每次打包自动加一，直到 `999`。到上限后需要指定新的发布版本。项目中的 `build/versions.json` 保存可迁移的版本记录，本机同时保存在 `~/Library/Application Support/Rainbow Mates Build/versions.json`。打包取两份记录的较大值并在成功后更新。发布版本时一并提交 `build/versions.json`，其他电脑拉取后继续编号。多台电脑发布需按先后同步该记录。使用 `npm start` 启动源码会显示「开发」，并沿用已配置的前三段。

## 使用

- 右上角「设置」可切换浅色和深色主题，选择后立即生效并保存在本机。
- 「设置 → 个人资料」可以更改你的显示名和头像，聊天记录与消息引用会使用当前显示名。
- 「角色」页可查看资料、发起私聊或打开服务端管理网页。成员卡和回复会显示角色的模型及推理强度。
- 从角色库选择要加入会话的成员，并可为会话指定本地工作目录。点击消息上的回复按钮可在当前聊天引用该消息。
- 点击会话标题下方的成员头像可切换聊天左侧的成员列表，右上角的按钮独立展开右侧内容。拖动聊天与右侧内容之间的分隔线可以调整宽度。右键会话打开「会话设置」，可以修改名称、详情、工作目录、成员和写权限。会话详情在首次打开或有变更时提供给成员。
- 「私聊」和「默认分组」固定在顶部。点分组旁的加号在该组新建会话。可拖动自建分组排序，也可跨组移动群聊。组内按最近活跃时间排序，回复线程随所属会话移动。
- 右键会话或回复线程，可重命名、复制会话 ID、导出 JSON 或删除。导出包含消息、成员、任务和下属回复线程。删除会话时，其消息和下属回复线程会一并从桌面移除。服务端同时结束这些渠道的后续发言、任务与提醒。角色已经形成的个人记忆保留。
- 公开发言会进入当时在场各成员的观察记录。用 `@成员全名` 表示直接询问或抄送。每个成员独立决定开口、安静听、更新自己的任务或记下这件事。输入 `@` 可插入成员、其他会话、文件和目录引用，群聊也支持右键头像插入提及。
- 点击成员卡，或点角色回复下方的「查看任务线程」，可查看该成员的任务指令、补充要求、工具进度和执行结果。网页、文件改动和回复附件按打开的内容分别显示在标签页。
- 右侧首个标签页固定为工作目录。文件可以打开预览，文件和目录都可以右键引用、拖入聊天，或从 Finder 拖入和粘贴。引用卡片显示在输入框上方，图片会显示缩略图。
- 成员卡显示未连接、回复中、任务中或空闲。成员在独立的任务线程开展工作，执行期间仍能接话。同一项目的写操作依次执行。任务卡显示负责人和状态，点「追问」可补充要求。成员会从聊天把任务改动转给任务线程。
- 成员可以向另一位成员提问、回应整个群或只陈述自己的看法。公开的角色发言和任务结果也会被同伴看到；每位收件角色会独立判断是否有必要再接话。
- 角色执行默认只读。写操作需同时满足客户端会话设置和服务端配置。

桌面使用 `workspace-channel.json` 保存会话视图、分组、待发消息和输出游标。服务端保存实际任务、收件队列、正式记忆、个性发展与角色配置。本版启用新的桌面和服务数据库文件。旧文件保留在原位置，旧版会话和按受众拆分的记忆没有自动导入。

## 角色生活与独立小窗

管理网页可以编辑角色原则、兴趣、目标、情绪基线、主动开关和安静时段。网页小窗与桌面群聊均可访问同一角色的记忆。每个角色保留实际看到的消息。其他成员离群后，该角色仍可在自己的经历中查找；新成员只会逐步形成自己收到的观察。服务端处理到期行动并将公开结果放入渠道队列，客户端重连后继续读取。

### 加密备份与迁移

设置服务地址 `PARTNER_URL`、`PARTNER_API_KEY` 和长度至少 12 个字符的 `PARTNER_BACKUP_PASSWORD`。备份命令连接正在运行的服务，创建角色资料、实例 ID、心智和记忆数据库的一致性快照，以 scrypt 派生密钥和 AES-256-GCM 加密。恢复命令在所选父目录创建一个新的数据目录，输出其路径；在目标机上将 `PARTNER_DATA_DIR` 指向它，再启动服务。模型文件通过 `setup:partner-model` 单独准备，原生模型会话在目标机重建。聊天客户端自己的历史可通过应用导出。

```sh
node partner-server/backup.mjs save ./rainbow-partner.backup
node partner-server/backup.mjs restore ./rainbow-partner.backup .
```

## 服务接口

角色、模型、备份与设置使用管理员 `/v1` 接口。桌面端使用 GitHub 登录后签发的设备令牌向 `POST /v2/channels` 绑定渠道，随后以渠道凭据向 `POST /v2/messages` 发送原文，并通过 `/v2/connect` WebSocket 或 `GET /v2/outputs?after=…` 接收结果。即时发言在服务接收时确定时刻与成员。需要沿用客户端原发时间的消息，由受信集成用 `POST /v2/channel-deliveries` 递交发言时留存的渠道版本和作者证明，作者离群后仍可按发言时的成员名单完成投递。模型凭据保留在执行设备。云端保存任务与角色记忆。协议示例、记忆表结构与功能 A/B 的查找过程见[技术方案](./docs/partner-companion-design.md)、[记忆文档](./docs/rainbow-mates-memory.md)和[交互说明页](./docs/partner-companion-report.html)。

```sh
npm test
npm run build
```

协作功能参考了 [Raft](https://raft.build/zh-cn/) 的成员和回复线程设计。界面和实现为 Rainbow Mates 独立制作。

角色素材来源及使用说明见 [素材署名](./public/art/NOTICE.md)。

角色大脑使用个人经历评价候选行动并核对实际结果，独处也能反思。模块、状态表、能力预测及反证机制见[角色大脑设计](./docs/partner-brain-design.md)。以下联调命令会实际消耗模型额度，离线验证只需运行 npm test。联调使用本机已登录的原生运行时和隔离数据目录。它们在群里投递 A、B 的排期，改用桌宠分别核对两项日期、大肥鱼的原话、实际结果和角色兴趣，再验证一次独处时的自主决定。模型名和推理强度可替换为本机已配置的选项。

```sh
node scripts/verify-partner-brain.mjs codex gpt-6.2-sol low
node scripts/verify-partner-brain.mjs deepseek deepseek-flash off
```
