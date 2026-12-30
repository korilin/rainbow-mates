# Rainbow Mates 执行设备

设备主动连接 Partner Server。聊天界面可以关闭，执行设备需要保持开机、登录和联网。macOS 使用用户 LaunchAgent，Linux 使用 systemd 用户服务。Agent 不监听网络端口，设备状态页仅绑定本机回环地址。

## 首次注册

在需要提供服务的设备上用普通用户运行，浏览器会打开 GitHub 登录页。要求 Node.js 22.13 以上，在项目根目录执行以下命令。

```sh
npm ci --prefix partner-server
node device-agent/cli.mjs login https://partner.korilin.com 'Mac Studio'
node device-agent/cli.mjs install
node device-agent/cli.mjs status
```

登录时由系统浏览器回调本机随机端口，完成后立即停止监听。不要把密钥、登录令牌或带令牌的链接写入命令行。设备凭证以明文保存在用户私有目录下的 credential.json（0600），仅依赖操作系统文件权限。同一用户下的进程可以读取，勿上传或分享该文件。安装程序将执行模块和依赖复制到数据目录的 app 文件夹，不依赖源码目录持续挂载。更新代码后重新运行 install，之前手动启动的状态页会停止。

- macOS 数据目录为 `~/Library/Application Support/Rainbow Mates Agent/`。
- Linux 数据目录为 `~/.local/share/rainbow-mates-agent/`。
- `config.json` 只保存登记信息、授权和资源映射，应由当前用户独占，权限 0600。更改后执行 `node device-agent/cli.mjs restart` 生效。
- `state.json` 保存连接状态，`execution-<deviceId>.sqlite` 保存操作去重和待确认回执。不要将这些文件同步到其他设备。
- `node device-agent/cli.mjs uninstall` 卸载本机用户服务，保留数据。要永久撤销访问，在已登录客户端点击「撤销」。重新登录时先撤销旧设备，再运行 login 命令并在末尾加入 `--replace`，重新确认各项授权并执行 install。

## 验证跨设备服务

在 A 的设备列表里找到 B 的「设备状态页」，查看状态，启动后再次查询并查看日志。B 可用 `curl http://127.0.0.1:47825/health` 对比。该页仅返回当前时间、系统运行时长和物理内存信息。端口冲突时更改 B 的 statusPort 后重新安装。Agent 只可操作本机登记的服务，不接收任意命令、启动参数或网络目标。

## 本地授权

默认仅用户可以启动状态页和读取日志。角色只能查状态。若授权某个角色，将该角色的 ID 加入 statusOperators，保留 user 以允许本人操作。以下字段可在现有配置中编辑，保留其他身份字段。

```json
{
  "statusOperators": ["user", "deepseek"],
  "services": [
    {
      "id": "preview",
      "name": "预览站",
      "label": "com.example.preview",
      "operators": ["user", "deepseek"],
      "readers": ["user", "deepseek", "codex"],
      "health": "http://127.0.0.1:5173/health"
    }
  ],
  "workspaces": [
    {
      "id": "rainbow-mates",
      "name": "Rainbow Mates",
      "path": "/Volumes/SSD500/agentspace/rainbow-mates",
      "roles": ["codex"],
      "writeAccess": false
    }
  ]
}
```

服务需事先以本机当前用户注册。macOS 的 label 填已加载的 LaunchAgent 标签，Linux 填 systemd 用户单元名（含 .service 后缀）。operators 可启动和读取已配置日志，readers 控制查状态，缺省时已获云端任务授权的角色均可查状态。health 可选，必须使用回环 HTTP 地址，省略时只能判断进程运行状态。仅在日志可安全共享时才添加 log 字段，使用当前用户拥有的普通文件绝对路径。日志仅取末尾部分并过滤常见凭证和路径，过滤无法识别所有敏感内容。

工作区 path 必须为真实目录绝对路径，不接受符号链接、主目录和 Agent 数据目录。roles 可限定角色 ID，写入需本地 writeAccess 与云端任务授权同时允许。

## 选择是否提供计算

默认不开启模型推理。要为记忆检索提供本地向量，先在项目根目录执行 `npm run setup:partner-model`，再执行 `node device-agent/cli.mjs enable encoder`。要提供任务推理，先在本机安装并登录对应 CLI，再执行 `node device-agent/cli.mjs enable codex` 或 `node device-agent/cli.mjs enable deepseek`。启用后云端可在任务授权范围内使用本机的已登录账户，可能产生费用。更改后执行 restart；首次登录尚未安装时执行 install。关闭能力使用 `node device-agent/cli.mjs disable encoder codex deepseek` 并重启。

任务接收方使用本机路径和凭证，服务端保留所有角色记忆。掉线重连会重发尚未确认的服务结果。进程在外部操作中断时结果标为未知，应先查实际状态，禁止直接重复同一操作。
