# agent-connector

把聊天平台上的消息交给本机的编码 Agent 处理，再以机器人身份回复。当前支持的消息渠道是飞书（通过官方 `lark-cli`），Agent 是 Claude Code、Codex 或 Antigravity；渠道和 Agent 都是可替换的模块，可以按[接口](#架构与接口)扩展到 Slack、微信等。

- 只处理配置中指定用户（owner，可配置多人）的消息：默认只收私聊，可选择允许他们在群聊中真实 @机器人。
- 每个聊天有独立的 Agent 会话，通过会话 ID 续接上下文；私聊、各个群互不读取。同一聊天的消息串行执行，按消息 ID 去重；几个聊天进了同一个会话时，这个会话上的任务也一个个执行，后来的等前一个结束；没发出去的回复存在本地，自动重试。
- 撤回一条消息，机器人就停止处理它：正在执行的任务被中断，还在排队的不再执行，也不再回复；已经做完的操作不会撤销，同一聊天里的其他消息照常处理。飞书上最多约 5 秒后生效。
- 开始处理时在原消息上加一个敬礼表情。Claude Code 支持图片和图文消息（JPEG/PNG/GIF/WebP，一条最多 50 张：前 4 张、单张 5 MiB 且合计 6 MiB 以内的直接附上，其余的存为文件交给 Agent，需要时它自己打开），支持飞书 Markdown 富文本回复；Codex 同样接收图片（见 [Codex](#codex)）。
- 可以发文件（PDF、文本、表格、文档等，单个最多 100 MiB），Agent 也能把改好或生成的文件发回来，见[文件](#文件)；语音、视频消息暂不支持。

## 指令

私聊里直接发送；群聊里先用飞书 @选择器选中机器人，再发指令。

| 指令 | 作用 | 处理时机 | 适用范围 |
| --- | --- | --- | --- |
| `/help` | 列出当前可用的指令 | 排队 | 全部 |
| `/status` | 机器人、Agent、连接状态、当前任务、权限模式、当前会话与会话 ID、工作区 | 立即 | 全部 |
| `/stop` | 停止当前任务，并清空这个聊天里排队的消息；已执行的操作不会撤销，会话上下文保留 | 立即 | 全部 |
| `/new [目录]` | 开启新会话：在 `sessionDir`（默认是主目录，与终端里的 Claude Code 会话同处）新建，不再放进本项目的 `workspace/`；如果在其他会话里，先退出。写了目录（如 `/new /srv/project`、`/new ~/project`）就只让这一个会话开在那个目录里，不改变这个聊天用 `/dir` 设置的目录 | 排队 | 全部 |
| `/dir [目录]` | 查看或设置这个聊天的新会话在哪个目录里开始；设置后立即开新会话，之后的 `/new`、`/temp` 也在这个目录里。`/dir default` 恢复默认。群聊里也能用：群不能 `/switch`，用它把一个群固定到一个项目目录 | 排队 | Claude Code、Codex、Antigravity |
| `/temp [目录]` | 开一个临时会话：用法和 `/new` 一样（也可以带目录），但离开它时（`/new`、`/temp`、`/switch`）会自动删除，会话记录移到 `runtime/trash/`。回复首行显示“临时会话” | 排队 | Claude Code、Codex、Antigravity |
| `/keep` | 把当前的临时会话保留为常规会话：之后离开不再删除，并像新会话一样自动起名 | 排队 | 全部 |
| `/mode [模式名]` | 不带参数时查看当前权限模式和全部选项，带参数时切换（见[权限模式](#权限模式)） | 排队 | Claude Code、Codex、Antigravity |
| `/model [名称]` | 不带参数时查看当前会话使用的模型和可选项，带参数时切换；`/model default` 恢复默认。Claude Code 可写别名（`fable`、`opus`、`sonnet`、`haiku`）或完整模型名。写完整模型名时先试一次（一次很小的模型调用，几秒），模型不存在或账号不能用就回复“不存在”并保持原来的模型；别名不试。从下一条消息开始生效。**跟着会话走**：只改当前会话，换到别的会话时用那个会话自己的设置，新会话从默认开始，同一会话在别的聊天里也用这个设置；重启后保留 | 排队 | Claude Code、Codex、Antigravity |
| `/effort [级别]` | 查看或切换推理深度（Claude Code / Antigravity：`low`、`medium`、`high`、`xhigh`、`max`）；`/effort default` 恢复默认。和 `/model` 一样跟着会话走 | 排队 | Claude Code、Codex、Antigravity |
| `/rename [名称]` | 重命名当前会话；不写名称时根据对话内容自动生成。改名后，回复首行的会话名、`/sessions` 列表和终端的会话列表都会用新名字。调用 Claude Code 自带的 `/rename` | 排队 | Claude Code、Codex、Antigravity |
| `/compact [要点]` | 压缩当前会话的上下文，回复压缩前后的 token 数；会话 ID 不变，之后的消息基于压缩后的摘要继续。可附上摘要里要保留的重点，如 `/compact 保留 newdash 的设计决定`。调用 Agent 自带的 `/compact` | 排队 | Claude Code、Antigravity |
| `/usage` | 查询订阅用量：当前会话窗口和本周的用量百分比与重置时间。调用本机 CLI 自带的 `/usage`，不消耗模型调用，也不保存会话 | 立即 | Claude Code、Codex、Antigravity |
| `/sessions [all \| 关键词]` | 列出本机可切换的会话（见[切换会话](#切换会话)） | 立即 | Claude Code、Codex、Antigravity，仅私聊 |
| `/switch 编号` | 切换到列表中的任一会话，先收到前情梗概；也可写会话 ID 开头几位或完整会话名 | 排队 | Claude Code、Codex、Antigravity，仅私聊 |
| `/to 会话 正文` | 把正文发给另一个会话，不切换这个聊天的当前会话（见[发给其他会话](#发给其他会话to)）。会话的写法和 `/switch` 一样 | 排队（在话题里） | Claude Code、Codex、Antigravity，仅私聊 |
| `/delete 编号` | 删除列表中的会话（终端开的也可以）：先回复会话信息，10 分钟内发 `/delete 编号 确认` 才删除。可一次写多个编号和范围，如 `/delete 1 3 5-7`：不能删的会列出原因并跳过，确认时发同一条命令加“确认”，只有和刚才列出的会话完全一致才删除。会话记录和同名文件夹移到 `runtime/trash/`（附 `restore.json` 说明移回哪里），之后 `/sessions` 和终端的 `/resume` 都不再显示。不能删当前所在的会话、终端里开着的会话和正在执行任务的会话；用过它的聊天下一条消息开新会话 | 排队 | Claude Code、Codex、Antigravity，仅私聊 |
| `/test [all \| agent \| channel \| 项目名]` | 接入测试：用真实的 Agent 和渠道逐项检查功能是否可用（见[接入测试](#接入测试)）；不带参数时列出测试项 | 排队 | 全部，仅私聊 |

- **立即**：马上回复，不等正在运行的任务。**排队**：和普通消息按发送顺序执行，排在它前面的消息不受影响。
- `/compact` 用于会话变长或切换话题前主动压缩，也可以指定摘要里要保留的重点。
- Claude 返回错误时（例如订阅额度用完），回复里会给出原因；额度用完时会提示用 `/usage` 查看重置时间。模型需要另外开通的用量额度（usage credits，例如 2026-12 起的 Fable 5.2）时，会说明订阅自带的额度用不上它，并提示用 `/model` 换个模型。
- 不以这些指令开头的文字、图片都会交给 Agent。一条消息不超过 40,000 字；同时排队超过 20 条时会请你稍后再发。
- 当前 Agent 不支持的指令（例如 Codex 下的 `/compact`）会回复说明，不会转给 Agent。

## 文件

私聊里直接发文件即可，单个默认最多 100 MiB（`config.json` 的 `maxFileBytes` 可改，飞书实测可下载 88 MB 的文件）。机器人先回复“已收到文件……”，文件存到本机工作区的 `attachments/`。接着发一条消息说明要怎么处理，文件会随这条消息一起交给 Agent，由它用自己的工具读取。

- 文字和文件放在同一条消息里发（飞书富文本消息的附件）时，文件直接随这条消息交给 Agent，不需要再单独说明。
- 可以连发几个文件再一起说明，最多保留 10 个；`/status` 会显示待处理的文件数。
- 交付的那一轮失败（例如订阅额度用完）时，文件会保留到下一条消息。
- 进入其他会话（`/switch`）后也能用：Claude Code 会被授予读取附件目录的权限（`--add-dir`）。
- 文件夹请先压缩成 zip；语音消息、视频消息（不是以文件形式发送的）暂不支持。

### 发回文件

需要给你文件时（例如改好的幻灯片、生成的报告），Agent 把文件存到本轮专用的发件目录，回答发出后桥接程序再把文件逐个回复给你。每轮开始时提示里会写明这个目录，不用你指定。

- 30 MB 以内（飞书聊天的上传上限）作为文件发出；超过 30 MB、不超过 1 GiB 的上传到机器人的飞书云空间，给提问的用户开通可管理权限，再在聊天里发链接。云空间还受租户的单文件上传上限约束：本机所用的租户 2026-11-26 实测正好 20 MiB（20,971,520 字节，机器人和用户身份相同，多 1 字节即报错 1061043），比聊天的 30 MB 还小，所以云空间这条路在这个租户上用不上。这种情况在配置里写 `driveMaxMB`（见下表），不超过 30 时不再尝试云空间。
- **下载链接（`fileLinks`）**：云空间用不上或拒收时，机器人自己提供下载：把文件放在本机 `runtime/links/`，在一个只对内的地址上（例如 Docker 网络的网关 `172.18.0.1:8799`）提供下载，再由反向代理（例如 Cloudflare Tunnel 加一个公网域名）放到公网，聊天里发一个不可猜的链接，默认 7 天后失效，失效后文件自动删除。只有 Agent 放进发件目录、超过 30 MB 的文件会这样发出；拿到链接的人都能下载，像云盘的分享链接一样。配置见下表的 `fileLinks`，`/test link` 会经公网地址实际取回一次。
- 两者都没有时，超过 30 MB 的文件直接说明发不出去，并在每轮的发件说明里告诉 Agent 每个文件最多 30 MB、超过的先压缩（例如压缩 PPT、Word 里的图片）或拆分。空文件不发；每次回答最多发 5 个，多出的、超限的会在回复里说明，并留在本机工作区的 `outbox/`。
- 上传云空间需要在飞书开发者后台为应用开通权限 `drive:file:upload`、`drive:drive.metadata:readonly` 和 `docs:permission.member:create`；没开通时机器人会回复缺少的权限，文件留在本机。
- 只发普通文件，不发文件夹和链接；发送失败会和文字回复一样重试（每 30 秒），发出后本机副本即删除。飞书明确拒收的文件（如 230055：上传的文件类型和消息类型不符）只说明一次，文件留在本机，不再重试。
- **图片显示在回答里**：回复是卡片或富文本时，发件目录里的图片（PNG、JPEG、GIF、WebP，每张 10 MB 以内，最多 9 张）不作为附件发，而是上传后直接显示在回答里：Agent 在回答里写了 `![说明](文件名)` 的显示在那个位置，其余的放在回答末尾；飞书不收的图片略过，不耽误回答。其他文件照常作为附件发出。
- `.mp4`、`.opus` 先按普通文件上传再按 key 发出：`lark-cli` 的 `--file` 会把它们当视频、语音上传，飞书随后拒绝把它们作为文件消息发送（2026-12-07 实测，lark-cli 1.0.99）。
- 一条消息的回复卡住（例如文件一直发不出去）时，只影响这条消息：它自己的“消息发送失败”提示照常发出，之后其他消息的回答不再被算作发送失败。
- 只在这一轮成功完成后才发送；进入其他会话（`/switch`）后同样可用。

### 引用回复

在飞书里“回复”某条消息时，机器人会把被引用的那条一起交给 Agent，所以可以直接说“把这个改成 16:9”。被引用的文字原样附上（机器人的卡片回答只取正文），图片随这条消息附上，文件下载到本机并告诉 Agent 路径；被引用的消息取不到（例如已撤回）时会说明，照常回答。话题里的消息不算引用。

### 能读取哪些文件

各类文件能否读取（2026-11-06 用 Claude Code 2.1.318 实测，标注“未实测”的除外）：

| 文件 | 能否读取 | 说明 |
| --- | --- | --- |
| 纯文本类：txt、md、csv、json、日志、源代码等 | 可以 | Read 工具直接读取，任何权限模式都可以 |
| PDF | 可以 | Read 工具直接读取文字和页面 |
| 图片文件：PNG、JPEG、GIF、WebP | 可以 | Read 工具直接查看 |
| Word（.docx）、Excel（.xlsx）、zip | 通常可以 | Agent 要执行 `unzip` 一类的命令解开读取，需要权限模式允许执行命令（默认的 `auto` 可以，`plan`、`dontAsk` 下可能被拒），本机需装有 `unzip` |
| PowerPoint（.pptx） | 可以 | 实测读出每页标题、要点和表格，并按要求改文字、加列表项、改表格单元格后另存，原文件不变；同样需要允许执行命令的权限模式 |
| 旧版 Office（.doc、.xls、.ppt）及其他二进制格式 | 一般不行（未实测） | 本机没有对应的解析工具 |
| 音频、视频文件 | 不能理解内容 | 只能拿到文件本身，没有转写和抽帧 |

## 权限模式

Claude Code 默认使用 `auto` 模式。`config.json` 的 `claudePermissionMode` 设置默认值，`/mode` 按聊天临时切换：

| 模式 | 说明 |
| --- | --- |
| `auto`（默认） | Claude Code 逐个检查操作的风险和提示注入，常规操作直接执行，高风险操作会被拦下。需要账号套餐支持 auto 模式；检查服务不可用时，需要检查的操作会被拒绝。 |
| `dontAsk` | 只执行预先允许的工具（`claudeAllowedTools` 和 Claude Code 设置里的允许规则），其他一律拒绝。 |
| `acceptEdits` | 自动接受文件编辑，其他需要确认的操作会被拒绝。 |
| `plan` | 只调研并给出方案，不改文件、不执行命令。方案存到 `~/.claude/plans/`；确认后切回 `auto` 再让它执行。 |
| `bypassPermissions` | 跳过所有权限检查，可以不经确认执行任何操作，风险最高。群聊里不能切换到这个模式。 |

- 每条回复的首行都标出当前模式，例如 `**workspace** -- auto mode`；`bypassPermissions` 显示为 `⚠️ bypassPermissions mode`，开着时一眼能看出来。
- 模式名不区分大小写，`bypassPermissions` 可简写为 `bypass`。
- 切换只影响当前聊天，保存在 `runtime/state.json`，重启后保留；切回默认模式时清除该聊天的设置，之后跟随 `config.json`。
- 桥接程序始终带 `--permission-prompts none` 运行：没有人在场确认，所以任何需要确认的操作都会被拒绝，其余由权限模式决定。

## 卡片回复

`replyFormat` 为 `card` 时，每条回复是一张飞书卡片：

- 标题区统一蓝色，标题是会话名；三个标签依次是权限模式（`bypassPermissions` 为红色并带 ⚠️）、模型全称和推理深度（如 `claude opus 5.5 - max`；模型是这个会话上一轮实际运行的模型，刚用 `/model` 切换过时先显示新选的，下一条回答后再按实际运行的显示）、`context` 当前上下文大小（5 万以下绿色，5 万起橙色，20 万起红色）。
- 正文上方两行文字额度：5 小时额度和本周额度的剩余比例与重置时间（UTC），剩余比例 50% 以下橙色、20% 以下红色。Antigravity 的额度按模型分组（Gemini、Claude 和 GPT 各算各的），卡片显示这一轮所用模型那一组在这一轮开始时的额度。额度来自最近一次回答；某个窗口的重置时间已过时，显示为“已于 … 重置，下一次回答后更新”，不再显示过时的剩余比例。
- 回答的最后一张卡片底部是本轮用时和 token：输出、新增输入（未缓存输入加写入缓存）、缓存读取；一轮里多次调用模型时为累计值，不含 auto 模式安全检查等附带调用。
- 这些数据都由机器人从 Claude Code 每轮的输出中读取，不增加 token；其他指令的回复显示最近一次的数据，`/switch` 后取那个会话最后一次回答时的模型和上下文。
- 飞书拒收卡片时，这条回复改用富文本发出。

## 切换会话

会话之间没有主次：每个聊天只有一个“当前会话”。`/new` 在 `sessionDir`（默认主目录）里开一个新会话，和终端里开的会话放在同一处；`/switch` 切换到本机任一 Claude Code 会话，包括机器人开的、终端里开的项目会话，切走的会话仍在列表里，随时可以切回。更早版本创建的会话仍在本项目的 `workspace/` 里续接。

**临时会话**：只想随口问几句、不想在列表里留下一个会话时，发 `/temp`。它和普通会话一样可以连续对话，回复首行会标明“临时会话”，在 `/sessions` 里带“临时”标记。离开它时自动删除（和 `/delete` 一样是移到 `runtime/trash/`，可以手动恢复）；聊到一半觉得值得留下，发 `/keep`，它就变成常规会话。以下情况不会删除，并会在回复里说明：还有别的聊天正在用这个会话、它在终端里开着、Agent 不支持删除会话记录。临时会话没有时限，服务重启后仍然有效，直到你离开它。

- `/sessions` 把这个聊天自己的会话和其他会话放在同一个列表里，全部列出（最多 200 个），按最近活动排序，显示会话名、目录、最近活动，并标注“当前”“终端打开中 / 终端执行中”。默认列出终端或 IDE 里开启的会话和已命名的会话（桥接程序创建的会话第一次回答后会自动起名）；`/sessions all` 还会列出未命名的 `claude -p` 脚本会话，`/sessions 关键词` 按名称、目录或 ID 筛选。
- 会话名依次取 `/rename` 设置的名称、Claude Code 自动生成的标题、第一条提问。
- 机器人发出的每条消息首行都是当前会话名和权限模式，例如 `**agent-connector** -- auto mode`，换行后是回复内容；纯文本回复格式下写成 `【会话名】 -- auto mode`。新会话第一次回答后会自动起名（调用 Claude Code 自带的 `/rename`，根据对话生成，每个会话只起一次），之前显示为“新会话”；用 `/rename` 可以随时改。
- 前情梗概在原会话的临时分支上生成（`--fork-session --no-session-persistence`，不带工具和 MCP），不写入任何会话记录；生成失败时改发最近一轮提问和回复的摘录。
- 之后的消息用 `--resume` 续接原会话，并在会话自己的目录中运行，所以对话会写进这个会话的记录，之后在终端用 `claude --resume <会话 ID>` 打开即可接上。权限按这个聊天当前的权限模式和 `claudeAllowedTools`，读取的是该项目自己的 `CLAUDE.md` 和设置。
- 会话正在终端执行任务时，不能切换进入，也不会执行发来的消息，以免两个进程同时写同一会话。终端只是打开着（空闲）时可以进入，但新对话不会出现在那个终端窗口：回终端继续前，先退出那个窗口，再用 `claude --resume` 重新打开。
- 会话列表读取 `~/.claude/projects/`，终端状态读取 `~/.claude/sessions/<pid>.json`（设置了 `CLAUDE_CONFIG_DIR` 时改用该目录）。两者都是 Claude Code 的内部格式，读不到时只会少列会话或少标注终端状态。

## 发给其他会话（/to）

不想离开当前会话，又要问另一个会话一句时，发 `/to 会话 正文`，例如 `/to ai-pets 昨天的进度到哪了`。

- 会话的写法和 `/switch` 一样：`/sessions` 列表里的编号、会话 ID 开头几位或完整会话名。会话名里可以有空格，按能匹配上的最长会话名来切分，剩下的是正文。
- 正文发给那个会话，回答出现在这条消息的**话题**里，卡片标题是那个会话的名字。之后在这个话题里发的消息都进那个会话；话题外，这个聊天的当前会话不变。
- 话题沿用所在聊天的权限模式，在话题里用 `/mode` 改的是整个聊天的设置；模型和推理深度跟着会话走，话题用它所在会话的设置，在话题里用 `/model`、`/effort` 改的是那个会话的设置。话题里可以用 `/stop`、`/rename`、`/compact`、`/status`；`/new`、`/temp`、`/keep`、`/dir`、`/switch`、`/to`、`/test` 要回到主聊天里发。
- 冲突处理和 `/switch` 相同：会话正在终端里执行任务、或正由别的机器人开着时不能发；和主聊天碰巧是同一个会话时排队执行。
- 话题只在用着的时候占住会话：话题里的消息在运行或排队时，以及最后一条消息或回答之后 10 分钟内（`threadHoldMinutes`），别的机器人不能 `/switch`、`/to` 进这个会话，也删不掉它。10 分钟没有新消息就释放。之后在话题里再发消息，会重新占住会话并接着它的上下文继续（每条消息本来就是续接会话，中间别处在这个会话里说过的也都在），同时重新计时；如果这时会话正被别的机器人用着，会回复“这个话题暂时接不上”，等对方空下来再发。话题和会话的对应一直保留，隔多久回复都能接上。
- 只能在私聊里用，以免把其他会话的内容发到群里；渠道要支持话题（飞书支持）。不是用 `/to` 开的话题，里面的消息照常属于这个聊天。

## 多个机器人

一个 agent-connector 可以同时接多个机器人（每个是某个渠道上的一个机器人身份，例如一个飞书应用），它们共用同一个 Agent 和本机的会话。在 `config.json` 里加 `bots`，每项写这个机器人自己的设置，没写的沿用顶层：

```json
{
  "agent": "claude-code",
  "larkBin": "/absolute/path/to/lark-cli",
  "claudeBin": "/absolute/path/to/claude",
  "workspace": "/absolute/path/to/workspace",
  "bots": [
    { "name": "Assistant", "channel": "lark", "profile": "PROFILE_ONE", "ownerOpenId": "ou_USER_ID_IN_APP_ONE" },
    { "name": "Helper", "channel": "lark", "profile": "PROFILE_TWO", "ownerOpenId": "ou_USER_ID_IN_APP_TWO",
      "access": { "sessions": ["/srv/project"], "modes": ["auto", "plan"], "models": ["sonnet", "haiku"] } }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `name` | 机器人的名字（即单机器人配置里的 `botName`），必填，用于回复、提示和日志。 |
| `id` | 可选，聊天状态里区分机器人用的标识，省略时用 `name`，不能含 `:`。改了它，这个机器人原有的聊天记录（当前会话、模式等）就对不上了。 |
| 其他字段 | `channel`、`profile`、`ownerOpenId` / `ownerOpenIds`、`botOpenId`、`allowGroupMentions`、`replyFormat`、`sessionDir` 等，凡是顶层能写的都可以按机器人覆盖。飞书里同一个人在不同应用下的 open ID 不同，授权用户要按机器人分别填。 |
| `access.sessions` | 这个机器人能列出、切换、删除和继续的会话：`"all"`（默认）、`"own"`（只限它自己开的）或目录列表（会话的工作目录在这些目录之内）。限定了目录时，新会话开在 `sessionDir`（在范围内时）或列表的第一个目录。 |
| `access.modes` | 能用的权限模式：`"all"`（默认）或名单。默认模式不在名单里时，这个机器人以名单第一项为默认。 |
| `access.models` | 能用 `/model` 选的模型：`"all"`（默认）或名单；规则同上。 |

- 飞书：每个机器人是一个应用，在 `lark-cli` 里各有一个配置档（`lark-cli profile add --name <名字> --app-id <App ID> --app-secret-stdin`），`profile` 填配置档的名字；每个应用都要开启机器人能力并订阅接收消息事件。两个应用可以同时监听（`lark-cli` 1.0.99 实测）。
- 每个机器人的聊天互相独立：各有各的当前会话、权限模式、模型和推理深度；同一个群里的两个机器人各自回复 @ 自己的消息。
- 一个会话同一时间只属于一个机器人：某个机器人的聊天正开着的会话，别的机器人 `/switch` 不进去、也删不掉，会提示“正由机器人 X 开着”。那边发 `/new` 或 `/switch` 离开后才能进入。`/to` 开的话题只在用着时算占用，空闲 10 分钟就释放（见[发给其他会话](#发给其他会话to)）。同一个机器人的不同聊天之间没有这个限制，它们在同一个会话里的任务排队执行。
- 范围只限制机器人的指令能选什么，不是安全隔离：Agent 在本机的文件权限不变，被限定目录的机器人仍可以让 Agent 读写别处。
- 从单机器人配置改成 `bots` 时，原有的聊天状态归 `bots` 里的第一个机器人。
- `/status` 显示当前机器人的名字和它受限的范围；`runtime/status.json` 里多一项 `bots`，列出每个机器人是否连接正常。

## 功能与模块

每个功能在每个模块上的状态。**已完成**：开发完，并在真实环境里测试通过；**已开发**：开发完，还没有在真实环境里测试通过；**未开发**：这个模块没有这项功能。新增功能时要同时覆盖所有已有模块并更新这张表（项目规则）。

状态核对于 2026-11-12。“已完成”的依据是当天用真实的 Claude Code 和真实的飞书机器人跑的[接入测试](#接入测试)；括号里另有说明的，依据是服务日志里的真实使用记录。`example-agent/` 是接入新 Agent 用的模板，不列入。

**Agent 模块**

| 功能 | Claude Code | Codex | Antigravity | `/test` 项目名 |
| --- | --- | --- | --- | --- |
| 对话、续接会话 | 已完成 | 已开发 | 已完成（实测 Antigravity CLI 1.5.20） | `turn`、`resume` |
| 在会话自己的目录里运行，并带上工作区说明 | 已完成（真实使用） | 已开发 | 已完成 | `turn` |
| 看图片 | 已完成 | 已开发 | 已完成 | `image` |
| 读收到的文件 | 已完成 | 已开发 | 已完成 | `file` |
| 收到引用回复时看到被引用的内容 | 已完成（2026-12-13 起真实使用） | 已开发 | 已开发 | 无 |
| 超过附图上限的图片作为文件收到，需要时自己打开 | 已开发（中枢逻辑：图片路径写进本轮输入，经现有的文件接口交给 Agent） | 已开发 | 已开发 | 无 |
| 保存要发回的文件 | 已完成 | 已开发 | 已完成 | `outbox` |
| 放进发件目录的图片显示在回答里（可在回答里用 `![说明](文件名)` 指定位置） | 已开发（中枢逻辑：发件说明告诉 Agent 怎么写，图片随回答交给渠道） | 已开发 | 已开发 | 无 |
| 权限模式 `/mode` | 已完成（高风险的 `bypassPermissions` 不测） | 已开发 | 已完成（高风险的 `bypassPermissions` 不测） | `modes` |
| 切换模型 `/model` | 已完成 | 已开发 | 已完成 | `model` |
| `/model` 写了不存在的模型时提示“不存在”，不切换 | 已完成（用真实的 Claude Code 走过：写错的名字被拦下并带上原因，正确的名字照常切换） | 已开发 | 已完成 | `model-check` |
| 推理深度 `/effort` | 已完成 | 已开发 | 已完成 | `effort` |
| 模型和推理深度跟着会话走（不再按聊天） | 已完成（2026-12-03 用真实的 Claude Code 走过：会话 A 设 haiku、新会话用默认 sonnet、切回 A 又是 haiku） | 已开发 | 已完成（同日用真实的 Antigravity CLI 1.5.22 走过，Gemini 4 Neon / Carbon） | 无（中枢逻辑，Agent 每轮收到模型和推理深度） |
| 卡片上的模型、上下文、额度、本轮用量 | 已完成 | 已开发 | 已完成（额度 2026-12-05 用真实的 Antigravity CLI 走过：一轮开始约 4 秒后报出所用模型那一组的 5 小时和本周额度，早于回答） | `stats` |
| `/rename` 改名、新会话自动起名 | 已完成 | 已开发 | 已完成 | `rename` |
| `/sessions` 会话列表 | 已完成 | 已开发 | 已完成（需 Node.js 22.5+ 内置 `node:sqlite`） | `sessions` |
| `/switch` 切换会话与前情梗概 | 已完成 | 已开发 | 已完成 | `recap` |
| `/to` 发给其他会话、在话题里继续 | 已完成（用真实的 Claude Code 单独走过：回答出自目标会话、话题里续接、主聊天的会话不变） | 已开发 | 已开发（中枢逻辑，Agent 侧同 `resume`） | 无（Agent 侧就是续接会话，见 `resume`） |
| `/to` 话题空闲 10 分钟后释放会话，再回复时重新接上 | 已完成（用真实的 Claude Code、两个机器人和替身渠道走过：占用时另一个机器人被拒，空闲后可进入，旧话题再回复时接上并带着中间的上下文） | 已开发 | 已开发（中枢逻辑，Agent 侧同 `resume`） | 无（中枢逻辑，Agent 侧就是续接会话） |
| `/delete` 删除会话 | 已完成 | 已开发 | 已完成 | `delete` |
| 指定会话目录：`/dir`（这个聊天以后的新会话）、`/new 目录` 和 `/temp 目录`（只这一个会话） | 已完成（用真实的 Claude Code 单独走过 `/dir` 和 `/new 目录`） | 已开发 | 已开发（中枢逻辑） | 无 |
| 临时会话 `/temp`、`/keep` | 已完成（用真实的 Claude Code 单独走过整个流程） | 已开发 | 已开发（删除能力见 `delete`） | 无（删除能力见 `delete`） |
| `/compact` 压缩上下文 | 已完成 | 未开发（`codex exec` 没有对应命令） | 已完成 | `compact` |
| `/usage` 用量 | 已完成 | 已开发 | 已完成 | `usage` |
| `/stop` 停止任务、撤回消息后中断 | 已完成 | 已开发 | 已完成 | `stop` |
| 超时停止 | 已完成 | 已开发 | 已完成 | `timeout` |
| 失败时回复真实原因 | 已开发 | 已开发 | 已开发 | 无 |
| 机器人开的会话在终端里也能找到 | 已完成 | 已开发 | 已完成 | `resume-list`（Claude Code）、`record`（Codex / Antigravity） |
| 接入测试 `/test` 的 Agent 测试项 | 已完成 | 已开发 | 已完成（19/19 通过） | 全部 |

Codex 一列全部没有用真实的 Codex 运行过（见 [Codex](#codex)）；Antigravity 一列于 2026-11-29 用真实的 Antigravity CLI 1.5.18 / 1.5.20 跑通全部 19 项 Agent 接入测试及真实飞书实测（见 [Antigravity](#antigravity)）。

**渠道模块**

| 功能 | 飞书 | `/test` 项目名 |
| --- | --- | --- |
| 私聊收消息 | 已完成 | `receive` |
| 群聊里 @ 机器人 | 已开发（本机没有开启，没有在真实的群里测过） | 无 |
| 收到消息时的表情回应 | 已完成 | `react` |
| 文字回复、长回复拆分 | 已完成 | `text` |
| 富文本回复 | 已完成 | `rich` |
| 卡片回复 | 已完成 | `card` |
| 发回文件（30 MB 以内） | 已完成 | `send-file` |
| 发件目录里的图片直接显示在回答里（卡片、富文本） | 已开发（2026-12-15 在真实飞书分别验证了图片上传、卡片的图片组件和正文里的 Markdown 图片写法；完整流程待上线后第一次真实回答确认） | 无 |
| 超过 30 MB 的文件经云空间发回 | 已开发（当前租户云空间单文件上限实测正好 20 MiB，2026-11-26，没有通过；本机配置 `driveMaxMB: 20`，不再尝试） | `drive` |
| 超过 30 MB 的文件发下载链接（机器人自己提供，经反向代理到公网） | 已开发（本机经 Docker 网络实测下载 35 MB 正确；公网域名尚未配置） | `link` |
| 接收图片 | 已完成（真实使用，2026-11-12） | `get-image` |
| 接收文件 | 已完成（真实使用，2026-11-11） | `get-file` |
| 引用回复：把被引用的消息（文字、卡片正文、图片、文件）交给 Agent | 已完成（2026-12-09 上线，12-13 起真实使用：实时事件带被引用消息 ID，被引用的图文消息连图片一起交给 Agent） | 无 |
| 一条消息多于 4 张、或超过附图上限的图片存为文件交给 Agent（一条最多 50 张） | 已完成（2026-12-14 用一条真实的 10 张图消息：4 张直接附上，6 张存为文件） | `image` |
| 撤回消息后中断 | 已完成（真实使用，2026-11-11；读取撤回状态当天测过） | `recall-read`、`recall` |
| 按 ID 读取消息 | 已完成 | `fetch` |
| 话题：回复开在话题里、话题里的消息带上话题（`/to` 用） | 已完成（2026-11-16 上线后用户在真实飞书里用 `/to` 开话题、在话题里继续对话；卡片、文件、文字都能发进话题） | `thread`、`thread-receive` |
| 多个机器人共用一个 Agent | 已完成（Sophia、Cora 两个飞书应用同时在线） | 无 |
| 多个授权用户 | 已完成（真实使用，2026-11-12：第二位用户私聊问答、改名、切换、删除会话都正常） | 无 |
| 接入测试 `/test`：首次接入的询问、聊天里的交互步骤 | 已开发（测试项已直接运行通过，聊天里的 `/test` 流程还没有在真实飞书里走过） | 全部 |

## 架构与接口

```text
消息渠道 channel  ──消息──▶  中枢 hub  ──一轮对话──▶  Agent 适配器 agent
lark-channel/     ◀──回复──  core/     ◀──最终回答──  claude-code-agent/、codex-agent/、antigravity-agent/
```

| 目录 | 职责 |
| --- | --- |
| `bridge.mjs` | 入口：读 `config.json`，按 `channel` 和 `agent` 从 `core/registry.mjs` 加载模块，清理子进程环境变量，取得进程锁，启动中枢。 |
| `core/` | 中枢 `hub.mjs`：按聊天排队、去重、回复发件箱与重试、聊天状态，以及上面全部指令。`cli-turn.mjs` 是命令行类 Agent 共用的进程运行器，`text.mjs` 负责回复拆分和会话名标题。不含任何渠道或 Agent 的细节。 |
| `lark-channel/` | 飞书：`lark-cli` 长连接收 `im.message.receive_v1`、过滤非 owner 和过期消息、去掉 @机器人、发回复、加表情、下载图片。`lark-cli` 1.0.98 起拒绝把下载写到 `/root` 下，图片先下载到系统临时目录中的私有目录（700），检查格式和大小后复制到工作区 `attachments/`，再删除临时目录。 |
| `claude-code-agent/` | Claude Code：运行对话、权限模式、`/rename`、`/compact`、`/usage`、本机会话列表与前情梗概。 |
| `codex-agent/` | Codex：运行对话（文字、图片、文件）、`/mode`、`/model`、`/effort`、`/usage`、`/rename`、会话列表与切换、`/delete`，见 [Codex](#codex)。`cli.mjs` 是命令行参数和事件，`sessions.mjs` 读 Codex 的会话记录。 |
| `antigravity-agent/` | Antigravity CLI（命令名 `agy`）：运行对话（文字、图片、文件）、`/mode`、`/model`、`/effort`、`/usage`、`/compact`、`/rename`、会话列表与切换、`/delete`，见 [Antigravity（agy）](#antigravityagy)。 |
| `service.mjs`、`service/` | 服务管理（systemd / launchd / 内置守护进程）与 `doctor` 检查，见[长期运行](#长期运行)。 |
| `example-agent/` | 模板：不依赖外部程序的回声 Agent，复制改名即可开始接入；也可配置 `"agent": "example"` 不花模型额度地测试渠道。 |

中枢只通过下面两个接口和两端交互。下面是摘要；**接入新模块时请读 [core/README.md](core/README.md)**，那里有接入步骤、每个参数和返回值的含义、可选功能的字段、配置与测试约定。

**渠道接口**：负责收发消息，并把各平台的消息转换成统一格式交给中枢。

```js
{
  id, displayName,            // displayName 会出现在回复和提示词里，例如“飞书”
  richText, formatNote,       // 是否支持 Markdown；支持时附在每轮输入后的回复格式要求
  start({ message, recalled, ready, closed }), stop(),
  send(entry),                // { messageId, chatId, text, format: 'markdown' | 'text', key }
  isPermanentSendError(error),
  acknowledge(message),       // 表示已开始处理，不得抛错
  attachments(message),       // Agent 支持图片时下载：[{ path, mediaType, data }]
  files(message),             // 文件消息：下载并返回 [{ path, name, size }]
  fileReplies: { maxBytes },  // 能把文件作为回复发回时提供；send(entry) 会收到带 file 的条目
}
// 统一消息格式
{ id, chatId, chatType: 'private' | 'group', kind: 'text' | 'rich' | 'image' | 'file' | 'other', text, raw }
```

**Agent 接口**：运行一轮对话并返回答案；可选能力存在时，中枢自动启用对应指令。

```js
{
  id, displayName, capabilities: { images, files },
  runTurn({ sessionId, cwd, text, images, files, outbox, mode, timeoutMs, turnKey, onSession }),  // → { cancel(), result }
  modes,               // 可选，启用 /mode
  usage, usageLabel,   // 可选，启用 /usage
  compact,             // 可选，启用 /compact
  rename,              // 可选，启用 /rename
  sessions,            // 可选，启用 /sessions、/switch（提供 trash 时还有 /delete）
}
```

`runTurn` 的 `result` 解析为最终回答，取消后解析为 `null`，失败时拒绝为带 `code`（`startup` / `timeout` / `failed`）和面向用户提示的错误；`onSession(id)` 报告会话 ID，中枢保存后在下一轮作为 `sessionId` 传回。中枢在 `text` 里附上群聊范围、当前工作目录和渠道的回复格式要求，Agent 只按自己的协议送入。

### 扩展新模块

1. 复制 `example-agent/` 为 `<名称>-agent/`（渠道则新建 `<名称>-channel/`，参考 `lark-channel/`），在 `index.mjs` 导出 `requiredBins(config)` 和 `createAgent(config, context)` / `createChannel(config, context)`。
2. 在 `core/registry.mjs` 登记，`config.json` 里用 `agent` / `channel` 选择；模块自己的配置项放在 `config.json` 顶层，以模块名为前缀（如 `geminiBin`）。
3. 命令行类 Agent 直接用 `core/cli-turn.mjs` 的 `runCliTurn`，只需提供命令、标准输入和逐行事件解析函数。
4. `npm test`：`test/adapters.test.mjs` 自动检查接口；用 `test/harness.mjs` 的 `runBridge` 写端到端测试。详见 [core/README.md · 接入步骤](core/README.md#接入步骤)。

## 前置条件

- Node.js 20 或更新版本，以及已登录的 [飞书 CLI](https://github.com/larksuite/cli)。
- 已创建并启用飞书机器人，配置长连接事件订阅 `im.message.receive_v1`，并开通接收、发送消息等权限；群聊和图片功能还需要相应的群消息和资源读取权限。
- 已安装并登录 Claude Code 或 Codex，且 Agent 能访问指定工作区。运行进程须能执行配置中的 CLI 路径，并有工作区的读写权限。模型、API 凭证和 Agent 登录信息沿用运行环境已有的配置。

## 配置和运行

复制示例为 `config.json` 并填写实际值。示例中的值都是占位符；不要把真实配置或凭证提交到仓库。

```bash
cp config.claude.example.json config.json   # Claude Code
cp config.example.json config.json          # 或 Codex
cp config.antigravity.example.json config.json   # 或 Antigravity
```

| 字段 | 说明 |
| --- | --- |
| `agent` | `claude-code`、`codex`、`antigravity` 或 `example`（模板回声 Agent）。旧字段 `backend`（`claude` / `codex`）和旧名 `agy` 仍然有效；都省略时使用 Codex。 |
| `channel` | 目前只有 `lark`，省略时即为 `lark`。 |
| `profile` | 飞书 CLI 的应用 profile。 |
| `ownerOpenId` / `ownerOpenIds` | 允许向机器人发出请求的用户 open ID：一个用 `ownerOpenId`，多个用数组 `ownerOpenIds`，可同时写。名单里的每个人都被完全信任：他们驱动同一个 Agent、拥有本机同样的权限，也能用 `/sessions` 看到并进入本机的会话；每个人的私聊各有独立的会话。 |
| `botName` | 机器人展示名称，用于回复和说明。 |
| `larkBin` / `claudeBin` / `codexBin` / `antigravityBin` | 对应可执行文件路径，只需填写所选模块用到的。也可以写 `.js` / `.mjs` / `.cjs` 脚本，由 Node.js 运行。Windows 上的写法见[长期运行](#长期运行)。 |
| `workspace` | Agent 的工作区绝对路径；收到的图片保存在其中的 `attachments/`。 |
| `maxFileBytes` | 收文件的单个大小上限（字节），省略时为 100 MiB。发回文件不受此项影响（30 MB 以内直接发，更大的经云空间发链接，最多 1 GiB）。 |
| `sessionDir` | 新会话的工作目录，省略时为运行用户的主目录（Codex 省略时为 `workspace`，见 [Codex](#codex)），会话记录因此与终端里的会话放在一起。会话在此目录之外运行时，`workspace/CLAUDE.md` 会作为附加系统提示传给 Claude Code。 |
| `maxEventAgeMs` | 接受消息的最大年龄，单位毫秒。 |
| `turnTimeoutMs` | 单条任务的最长运行时间，单位毫秒；前情梗概最多 5 分钟。 |
| `threadHoldMinutes` | 可选，`/to` 话题在最后一条消息或回答之后占住会话多少分钟（默认 10），之后别的机器人可以用这个会话。 |
| `fileLinks` | 可选，超过 30 MB 的文件用机器人自己提供的下载链接发出：`{ "baseUrl": "https://files.example.com", "listen": "172.18.0.1:8799", "days": 7, "maxMB": 2048 }`。`listen` 是机器人提供下载的地址，只应对内（反向代理能访问即可）；`baseUrl` 是反向代理对外的地址；`days` 是链接有效天数；`maxMB` 是单个文件上限。 |
| `driveMaxMB` | 可选，飞书：租户允许上传到云空间的单个文件大小（MB），省略时按 1024。不超过 30 时不再经云空间发链接，超过 30 MB 的文件直接说明发不出去，并提示 Agent 把文件控制在 30 MB 以内。 |
| `recallCheckMs` | 可选，处理一条消息期间每隔多久查一次它是否被撤回，单位毫秒，省略时为 5000；只用于没有撤回事件的渠道（如飞书）。 |
| `allowGroupMentions` / `botOpenId` | 群聊默认关闭；开启时须提供本机器人正确的 open ID，并在飞书启用相应事件权限。 |
| `replyFormat` | `card`：飞书卡片（见下）；`markdown`：飞书富文本，首行写会话名和权限模式；其他值为纯文本。 |
| `offerSelfTest` | 可选，默认 `true`。Agent 或机器人第一次接入后，在私聊里询问一次是否做[接入测试](#接入测试)；写 `false` 不询问。 |
| `claudeModel` | 可选，Claude Code 的默认模型（别名或完整模型名），以 `--model` 传入；省略时用 Claude Code 自己的设置。聊天里可用 `/model` 改。 |
| `claudeEffort` | 可选，Claude Code 的默认推理深度（如 `high`、`max`），以 `--effort` 传入并显示在卡片的模型标签上；省略时用 Claude Code 自己的设置，标签只写模型名。聊天里可用 `/effort` 改。 |
| `claudePermissionMode` | Claude Code 的默认权限模式，省略时为 `auto`，可选值见[权限模式](#权限模式)。 |
| `claudeAllowedTools` | Claude Code 预先允许的工具列表，例如 `["WebSearch", "WebFetch"]`。 |
| `bots` | 可选，同时接多个机器人，见[多个机器人](#多个机器人)。省略时就是上面这些字段描述的一个机器人。 |

前台运行：

```bash
node bridge.mjs
```

桥接程序在源码目录下的 `runtime/` 保存进程锁、状态、会话映射和待发送回复，该目录包含私人数据。不要为同一配置同时启动多个进程；重启不会自动重跑中途退出的任务。

### Codex

Codex 模块按 Codex 0.167.2 的源码（`codex exec` 的参数、事件和会话记录格式）编写，**还没有用真实的 Codex 运行过**，第一次使用请逐项确认。和 Claude Code 模块的差别：

| 项目 | Codex 的做法 |
| --- | --- |
| 会话目录 | 新会话默认在 `workspace` 里运行；配置了 `sessionDir` 则用它。会话目录同时是沙箱允许写入的范围，所以默认不放在主目录。切换到别的会话时在那个会话自己的目录里运行。 |
| 权限模式（`/mode`，默认值 `codexMode`） | `read-only`、`workspace-write`（默认）、`auto-review`（超出范围的操作交给 Codex 的自动审查）、`danger-full-access`（不设沙箱，只能在私聊切换）。没有人能回答确认，所以除 `auto-review` 外需要确认的操作都直接拒绝。 |
| 模型与推理深度 | `/model` 接受任意模型名，切换前先用这个模型试跑一次（不保存、只读），Codex 报告模型不存在时不切换；默认值 `codexModel`；`/effort` 为 `minimal`、`low`、`medium`、`high`、`xhigh`，默认值 `codexEffort`。 |
| 图片和文件 | 图片用 `-i` 传入；收到的文件和发件目录不在会话目录里时用 `--add-dir` 放开。 |
| 工作区说明 | 会话在 `workspace` 里时 Codex 自己读 `workspace/AGENTS.md`；在别的目录时，桥接程序把这个文件的内容作为附加指令传入。 |
| `/usage` | Codex 只在回答时报告额度，这里显示最近一次回答时的数据，不调用模型。 |
| `/rename` | 名称保存在 `runtime/codex-names.json`，只在聊天里显示；Codex 自己起的名字会被读取并显示，但这里改的名字不会写回 Codex。不写名称时取第一条提问的开头。 |
| `/sessions`、`/switch`、`/delete` | 读 `~/.codex/sessions/` 下的会话记录（设置了 `CODEX_HOME` 则用它）；压缩过的旧记录需要 Node.js 22.15 以上才能读。看不出一个会话是否正在终端里打开：Codex 自己会拒绝同时写入同一个会话，这时本轮报错。梗概在一个不保存的分支会话里生成，不改动原会话。 |
| `/compact` | 不支持：`codex exec` 没有压缩上下文的命令，Codex 会自动压缩。 |

`skip_host_skill_discovery` 是 Codex CLI 开发中功能，CLI 版本变化后需验证兼容性。

### Antigravity

Antigravity 模块基于本机的 Antigravity CLI（命令名 `agy`，`--input-format stream-json --output-format stream-json`），配置项都以 `antigravity` 开头（`antigravityBin`、`antigravityMode`、`antigravityModel`、`antigravityEffort`、`antigravityAllowedTools`，数据目录可用 `ANTIGRAVITY_HOME` 指定）；第一版的名字（`"agent": "agy"`、`agyBin` 等、`AGY_HOME`）仍然有效。已用真实 Antigravity CLI 1.5.18 / 1.5.20 通过全部 19 项 Agent 接入测试并在飞书实测通过。和 Claude Code 模块的差别：

| 项目 | Antigravity 的做法 |
| --- | --- |
| 权限模式（`/mode`，默认值 `antigravityMode`） | `accept-edits`（默认，开启终端沙箱 `proceed-in-sandbox` 并自动接受工作区文件编辑，适用所有账号）、`auto`（需账号支持并开启沙箱）、`plan`（只读规划）、`bypassPermissions`（简写 `bypass`，跳过权限检查，仅私聊可用）。可配 `agyAllowedTools` 传入 `permissions.allow` 规则；发件目录 `outbox` 会自动通过 `--settings` 临时授予 `write_file` 权限。 |
| 模型与推理深度 | `/model` 接受 `agy models` 列出的模型名（默认值 `antigravityModel`），切换前会用 `--mode plan` 按原名试跑一次校验并清理临时会话，未知模型直接拦下；`/effort` 为 `low`、`medium`、`high`、`xhigh`、`max`（默认值 `antigravityEffort`）。模型名本身带推理深度（如 `gemini-4-neon-high`），`agy` 不接受和它不一致的 `--effort`；两者都选了时以 `/effort` 为准，按 `--model gemini-4-neon --effort low` 传。编排器模型不接受 `--effort`，选了会由 `agy` 报错说明。前情梗概用低推理深度（模型名不带深度时按原样运行）。 |
| 图片和文件 | `agy` 的 `stream-json` 输入只接受文字块，收到的图片与文件所在目录会通过 `--add-dir` 放开，并在提示中给出本地路径供 `view_file` 读取。 |
| 工作区说明 | 会话在 `workspace` 外运行时，自动读取 `workspace/AGENTS.md` 并作为附加说明随本轮输入传入。 |
| `/usage` | 调用 `agy -p /usage --output-format stream-json`，按模型分组返回 5 小时与本周剩余配额和重置时间，不消耗模型调用。 |
| 卡片上的额度 | 每轮开始时在后台跑一次 `agy -p /usage`（本地查询，不调用模型，约 5 秒；20 秒内开始的几轮共用一次），按这一轮的模型找到它所在的组，报出该组的 5 小时和本周额度；回答比查询先到时最多等 3 秒。 |
| `/compact` | 调用 `agy -p "/compact ..." --resume <id>` 执行原生上下文压缩，会话 ID 不变。 |
| `/rename` | `agy` 打印模式不支持 `/rename`，名称保存在 `runtime/antigravity-names.json` 中（第一版的 `agy-names.json` 会自动接过来）用于回复首行和 `/sessions` 列表；不写名称时取首条提问开头。 |
| `/sessions`、`/switch`、`/delete` | 读 `~/.gemini/antigravity-cli/`（可用 `AGY_HOME` 覆盖）下的 `conversation_summaries.db`（需 Node.js 22.5+ 内置 `node:sqlite`）和 `brain/<id>/.system_generated/logs/transcript.jsonl`；前情梗概从 transcript 摘录在临时 `plan` 会话里生成并在结束后自动清理，不改动原会话。 |

## 长期运行

`service.mjs` 在源码目录原地运行桥接程序，崩溃或退出后自动重启，按系统选择服务方式：

| 系统 | 方式 | 开机/登录自启 | 日志 |
| --- | --- | --- | --- |
| Linux（有 systemd，任意发行版） | root 安装为系统服务 `/etc/systemd/system/agent-connector.service`；普通用户安装为用户服务 `~/.config/systemd/user/` | 是；用户服务要在注销后继续运行并随开机启动，需执行一次 `loginctl enable-linger <用户名>` | `journalctl [--user] -u agent-connector` |
| macOS | LaunchAgent `~/Library/LaunchAgents/com.agent-connector.plist`，退出后自动拉起 | 登录后启动 | `runtime/bridge.log` |
| Windows | 内置守护进程（Node 实现），`install` 时在当前用户的注册表启动项（`HKCU\...\Run`）登记，不需要管理员权限 | 登录后启动（登录时会短暂出现一个命令行窗口） | `runtime\bridge.log` |
| 其他（Docker 容器、没有 systemd 的 Linux），或加 `--supervisor` | 内置守护进程（Node 实现） | 否，容器或机器重启后需再执行 `node service.mjs start` | `runtime/bridge.log` |

```bash
node service.mjs install    # 检查配置并安装、启动服务
node service.mjs status     # 服务方式、运行状态和 runtime/status.json
node service.mjs logs       # 跟踪日志
node service.mjs restart    # 修改代码或配置后重启
node service.mjs doctor     # 检查环境与依赖工具（见下）
node service.mjs stop | start | uninstall
```

- Windows（测试在 GitHub 的 Windows 机器上通过；真实的 `lark-cli`、Claude Code 和登录后自启还没有在真机上试过）：`config.json` 里的路径用正斜杠或双反斜杠，如 `"C:/Users/me/.local/bin/claude.exe"`。可执行文件可以写 `.exe`，也可以写 `where lark-cli` 查到的 npm 启动脚本（`lark-cli.cmd`，或不带扩展名）：桥接程序会找出它实际运行的脚本或程序直接启动，不经过 `cmd.exe`，消息内容因此不会被当成命令解释；找不出时会报错，请改填 `.exe` 或 `.js` 的路径。停止任务和停止服务时会结束整个进程树。也可以在 WSL 里按 Linux 方式运行。
- 项目原名 lark-agent-bridge。用旧版本装过 systemd 服务或 LaunchAgent 的，先用旧版本执行 `node service.mjs uninstall`（或删除 `lark-agent-bridge.service` / `com.lark-agent-bridge.plist`），再用新版本 `install`。
- macOS 上 Node.js、`lark-cli`、`claude` 常装在 `/opt/homebrew/bin`，服务的 PATH 已包含它；`config.json` 里的可执行文件仍需写绝对路径（可用 `which claude` 查看）。
- 使用 Claude Code 且工作区没有 `CLAUDE.md` 时，安装会从 `workspace/CLAUDE.example.md` 复制一份，已有文件不会被覆盖。
- 重启或停止会中断正在执行的任务。不要再用 `node bridge.mjs` 前台运行同一配置。

### 升级依赖工具后：doctor

会话列表、终端状态、`/usage`、图片下载依赖 Claude Code 和 `lark-cli` 的内部格式，它们升级后可能变化。`node service.mjs doctor` 会检查：Node.js 版本、各可执行文件与版本（与这版代码验证过的版本不同时给出提醒）、工作区可写、Claude Code 会话记录还能读出多少、终端状态能否读取。有问题时以非 0 退出，可用于定时检查。它不输出配置值或任何会话内容。

## 接入测试

`npm test` 用的是模拟程序，`doctor` 只看环境。接入测试（`/test`）是在一个真实运行的实例里，用真实的 Agent 和真实的渠道逐项确认功能可用，结果直接回复在聊天里。

**什么时候会被问到**：一个 Agent 第一次接入，或者新接入一个机器人（例如新加一个飞书应用）之后，第一次在私聊里给它发消息时，会多收到一条询问，问要不要做接入测试。只问一次，不理会就不再出现；`config.json` 里写 `"offerSelfTest": false` 可以关掉这条询问。升级到带接入测试的版本后，已有的 Agent 和机器人也会各被问一次。

**手动发起**（只能在私聊）：

| 写法 | 作用 |
| --- | --- |
| `/test` | 列出当前 Agent 和渠道的全部测试项、上次测试的时间和结果，不运行 |
| `/test all` | 全部测一遍 |
| `/test agent`、`/test channel` | 只测 Agent，或只测渠道（渠道部分不调用模型） |
| `/test image file` | 只测点名的项，可写多个；名称见 `/test` 列出的项目名 |

**测什么**：

- Agent 部分在一个单独的测试会话里进行，不影响你当前的会话，结束后删除这个会话。依次检查：对话、续接会话、看图片、读收到的文件、保存要发回的文件、各个权限模式（高风险的不测）、切换模型、切换推理深度、卡片上的统计、`/rename`、`/sessions`、`/switch` 的前情梗概（同时确认没有改动原会话）、`/compact`、`/usage`、`/stop`、超时停止、`/delete`，以及这个 Agent 模块自己声明的检查。Claude Code 共 18 项，约二十次很短的模型调用，实测 2 分钟左右。
- 渠道部分直接回复发起测试的那条消息。自动进行的有：接收消息、表情回应、文字回复、富文本回复、卡片回复、发回文件、读取撤回状态，以及这个渠道模块自己声明的检查。接收图片、接收文件、撤回消息后中断这三项需要你按提示发一条消息配合，每项等 2 分钟，回复“跳过”可以跳过。
- 标着“只在点名时运行”的项不包含在 `all` 里，例如飞书的 `drive`：它会真的上传一个 31 MB 的文件到机器人的云空间。

**结果**：Agent 和渠道各一份报告，每项是通过、失败（附原因）或跳过（这个模块没有提供该功能，或你选择跳过）。富文本和卡片这两项只能确认发送成功，显示效果请自己看一眼。

测试期间发 `/stop` 可以停止；这个聊天里发的其他消息会等测试结束后再处理。

## 测试

```bash
npm test
```

使用 Node.js 内置测试框架和模拟 CLI，不依赖真实飞书消息。覆盖消息过滤、会话隔离、超时和取消、回复拆分、图片处理、各 Agent 协议、指令（切换会话、权限模式、`/rename`、`/compact`、`/usage`）、新版 `lark-cli` 的图片格式，各系统的服务配置与 `doctor`、内置守护进程的启动和停止、外部程序的启动和结束，以及所有已登记模块是否满足接口。

`.github/workflows/test.yml` 让 GitHub 在 Linux、macOS、Windows 三种系统上各跑一遍这套测试。测试只用模拟 CLI，不涉及飞书应用和任何密钥。

## 参考

- [飞书 CLI](https://github.com/larksuite/cli)
- [飞书 CLI 事件说明](https://github.com/larksuite/cli/blob/main/skills/lark-event/SKILL.md)
- [Claude Code 程序化调用](https://code.claude.com/docs/en/headless)

## 许可证

[MIT](LICENSE)。
