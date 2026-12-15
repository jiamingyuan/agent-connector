# agent-connector 项目入口

当前状态（2026-12-04）：V1.7 2026-12-04 推送（`c8d7dd4`，标签 `V1.7`）并上线（第二个实例和主服务）； 内容见 [V1.7](V1.7/iteration.md)：Antigravity CLI Agent 模块（外部贡献者的 PR #1；模块名 `antigravity`，旧名 `agy` 仍有效）、模型和推理深度跟着会话走、租户云空间上限配置、超过 30 MB 的文件发下载链接（公网地址未配置，未启用）、`/sessions` 全部列出、Antigravity 会话目录识别。主服务 2026-12-04 19:01（日本时间）在空闲后重启上线，3 秒就绪。2026-12-05：Antigravity 卡片显示额度、同时选模型和推理深度不再冲突（V1.7 第 8、9 项），已推送（`4835ef2`，标签未移动）并在第二个实例上线。2026-12-07、12-09：修复“一个视频发不出去，之后每条回答都跟一条发送失败”（V1.7 第 10 项）和“引用回复时 Agent 看不到被引用的消息”（第 11 项），2026-12-09 推送（`a4a5814`，标签未移动）并上线（两个实例），12-13 起引用回复真实可用。2026-12-14：一条消息多于 4 张图片时，多出的存为文件交给 Agent，不再拒收（V1.7 第 12 项），已推送（`1a1518f`，标签未移动）并上线（两个实例）。2026-12-15：“需要用量额度”的模型（本机 Claude Code 默认的 Fable 5.2）不再报成订阅额度用完、卡片上过了重置时间的额度显示为已重置（V1.7 第 13 项），已开发并测试；同日 Agent 发的图片直接显示在回答里（第 14 项）已开发并测试；两项都尚未提交和推送。机器人的默认模型（`claudeModel`）待用户决定。飞书机器人 Sophia 和 Cora 以 Claude Code 在本机长期运行（同一个服务）；2026-12-03 起另有一个 Antigravity CLI 的实例（独立的代码目录、服务和飞书机器人，只授权用户本人）。运行环境见[架构](architecture.md)。每个功能在每个模块上是否开发、是否在真实环境测过，以 README 的“功能与模块”表为准。已知问题（2026-11-14 查明）：本机服务以 root 运行，Claude Code 在 root 下拒绝 `bypassPermissions`，一启动就退出，所以 `/mode bypass` 之后每条消息都失败；桥接程序丢弃了 Agent 的错误输出，回复里看不到这个原因，失败提示里的 `runtime/bridge.log` 也早已不再写入。用户：“暂时先不用修复”。

下一步：在真实飞书里走一遍 `/test all`、`/temp`、`/keep`、`/dir`、`/new 目录`（聊天里的流程只有模拟测试）；Codex 模块待用真实 Codex 逐项确认；Windows 适配待在真实 Windows 机器上试（真实 `lark-cli`、Claude Code、登录自启）；访问范围的限制（目录、权限模式名单、模型名单）待第一次实际配置时确认；群聊 @ 已在本机开启，待群里第一条消息确认；超过 30 MB 的文件：下载链接（`fileLinks`）待配置公网地址，用户问过能否不经 Cloudflare（直接开端口、阿里云 OSS、拆分文件等，未决定）；云空间单文件上限是租户设置，正好 20 MiB，本机已配置 `driveMaxMB: 20`。待用户答复：是否在仓库根目录的 `CLAUDE.md` 里加一句“处理任务前先读 pjkp/index.md”，以及是否为 Codex 建 `AGENTS.md`（已问多次；2026-11-12 用户让建的 `CLAUDE.md` 只放规则）；V1.4 记录里还有几项未决定的候选。

- [规则](../CLAUDE.md)（在 CLAUDE.md，不进 Git）：新功能同时覆盖所有已有模块并测试；README 的“功能与模块”表记录每个功能在每个模块上的状态。
- [项目简介](project-brief.md)：定位、功能及所属版本、术语。
- [架构](architecture.md)：本机运行环境与运维注意。
- [README](../README.md)、[core/README.md](../core/README.md)：指令、结构、接口、配置、部署与新模块接入的权威说明。

## 版本

- [V1.7](V1.7/iteration.md)：Antigravity CLI Agent 模块（PR #1，`agy` 改名 `antigravity`）；模型和推理深度跟着会话走；租户云空间上限配置；超过 30 MB 的文件发下载链接（待配置公网地址）；`/sessions` 全部列出；Antigravity 会话目录识别。
- [V1.6](V1.6/iteration.md)：发给其他会话 `/to`，回答和后续对话在话题里；`/to` 的喇叭表情；`/model` 写了不存在的模型时提示并不切换；话题空闲 10 分钟后释放会话。
- [V1.5](V1.5/iteration.md)：`/delete` 一次删除多个会话；Windows 适配；补全 Codex 模块；接入测试 `/test`；项目规则与 README 的功能模块表；临时会话 `/temp`、`/keep`；指定会话目录 `/dir`、`/new 目录`、`/temp 目录`；仓库根目录的 `CLAUDE.md`；切换模型后卡片立即显示新模型。
- [V1.4](V1.4/iteration.md)：多个机器人共用一个 Agent、一个会话同一时间只属于一个机器人、按机器人限定会话 / 权限模式 / 模型范围、同一会话上的任务排队。
- [V1.3](V1.3/iteration.md)：会话不分主次（取消默认会话与 `/exit`）；飞书卡片回复（模式、模型、context、额度、本轮 token）；撤回消息即中断；`/model`、`/effort`。
- [V1.2](V1.2/iteration.md)：多系统服务与 `doctor`、多用户、MIT、回复首行显示权限模式、改名 agent-connector；收发文件；单一会话列表、新会话放在 Claude Code 默认位置并可在终端 `/resume` 找到、自动起名、`/delete`；大文件经云空间发链接（受租户上限约束）、默认会话按名字称呼。
- [V1.1](V1.1/iteration.md)：`/compact`、`/rename`，飞书图片适配 `lark-cli` 1.0.98，失败时说明真实原因。
- [V1.0](V1.0/iteration.md)：可选会话、`auto` 默认与 `/mode`、`/usage`、拆分渠道与 Agent 模块、接入指南与模板。
