# CLI JSON 输出

`favorite --candidate-id ID [--check] --json` 返回 `status,clicked,favorited,busy,identityVerified,candidateId,rect,checkOnly,page,coordinateSpace`。只读检查的 status 为 `not-favorited` 或 `already-favorited`；该检查不是可点击保证。执行时已收藏返回 `already-favorited/ clicked=false`，未收藏且单击后确认成功返回 `favorited/ clicked=true`。rect 为当前宿主视口 CSS 坐标，coordinateSpace 为 `main-document` 或 `recommend-frame`，不能当作固定屏幕坐标使用。错误为标准 JSON，message 含 candidateId、stage、clicked；原子点击阶段抛错时 clicked=false 仅表示未取得点击回执，动作结果可能未知，禁止重试。命令不加入 SOP，由 Agent 按用户指令显式调用。

业务命令加 `--json`，输出该功能已读取的字段和执行结果，供 Agent 自行分析。默认文本输出保留；`list --json` 和 `download-resume` 的现有 JSON 字段不改变。

```powershell
boss list --unread --json
boss chat 张袁僖 --data-id 580745010-0 --json
boss recommend "模型评估工程师" --json
boss search "模型评测" --json
boss deep-search --json
boss jd "模型评估工程师" --json
```

`--json` 是无值开关，可以放在业务命令之后的任意参数位置；不接受 `--json=true/false`。`--` 之后的参数是字面量；正文恰好是 `--json` 时使用 `--text=--json`。

## stdout 与失败

- 成功：stdout 输出一个 JSON 对象，每个命令使用自己的字段；没有统一的成功外壳，不反向解析中文结果。
- 失败：stdout 输出 `{"ok":false,"command":"chat","error":{"name":"CliError","message":"..."}}`，进程退出码为 1。错误名称和原始错误描述保留；尚未定义专门的业务错误码。
- 重名暂停：独立 `chat-search` 返回 `status=needs-confirmation,clicked=false,matches,groupCount,reason`；chat及指定对象的发送／附件／探测抛出 `CandidateSelectionRequired`，错误消息含完整匹配信息，退出码1。必须等待用户确认，不继续业务动作或改用滚动；collect暂停当前轮次，不写附件失败。
- 诊断日志、trace 写 stderr。JSON 模式跳过自动版本检查提示；退出码和结果必须一起判断。
- 交互开发模式也接受该开关，但提示符等属于交互界面。Agent 应调用一次性命令。
- `help/version/update` 与内部凭证命令不在业务 JSON 范围内。

## 各命令成功字段

| 命令 | 顶层字段 | 说明 |
| --- | --- | --- |
| `login` | `url,status` | status 为 `awaiting-manual-login`，不代表已登录 |
| `--check-login` | `url,status,loggedIn` | status 为 logged-in/logged-out/unknown，对应 loggedIn 为 true/false/null；正常检查退出 0，连接/页面错误退出 1。只读页面信号，不验证服务端会话有效期 |
| `list` | `category,filter,candidates` | 每行 `dataId,name,job,time,message,unreadCount` |
| `chat`（姓名、序号或 data-id） | `name,dataId,summary,messages,hasFriendResumeAttachment` | summary 保留摘要数组；messages 含 `text,time,from`；仅页面已加载内容 |
| `chat --embedded --close` | `status,closed,target,conversationId` | status 为 embedded-closed；核验目标身份及无草稿后仅关闭对应小窗一次，不导航；--close 与 --check 互斥 |
| `dismiss-contact-notice` | `status,clicked,target,contactConfirmed` | status 为 contact-notice-dismissed；只关闭已核验候选人的已知畅聊卡使用成功提示，不触达或打开聊天；不支持 --check |
| `recommend` | `job,candidates` | 每张实际卡片一项，保留 `geekId,name,salary,baseInfo,expect,experience,advantage,highlights,canGreet,hasHistoryChat,hasViewed`，新增work/education数组；缺失不阻止preview |
| `search` | `keyword,job,candidates` | `candidateId,name,active,labels,basicInfo,summary,tags,expectation,work,education,reason,contactText`；带关键词时等待本次响应并核验ID/查询标识，成功空数组才是零结果 |
| `search --submit` | `action,submitted,city,cityCode,job,jobId,keyword` | `submitted:true` 表示已点击一次，条件取自提交前快照 |
| `search --check` | `true` / `false` | 只读比较预期条件和当前第 1 页渲染结果 |
| `search --open-ai-deep-search` | `action,status,clicked,fromUrl,url` | 点击一次「AI深度搜索」并确认当前标签页到达 `/web/chat/aiform` 后返回 `status=opened` |
| `deep-search` | `matched,form` | form 保留岗位、要求、剩余次数文字/数值、按钮文字和禁用状态 |
| `deep-search --list-jobs` | `jobs` | 每项含 `name,city,label,active` |
| `deep-search --list-candidates` | `matched,form,candidates` | `matched=false` 表示本次只读当前候选列表，最多返回前 20 条 |
| `deep-search --match` | `matched,form,candidates` | candidates 含 `name,meta,work,edu,reason`，最新 20 条；排除“继续沟通”候选人 |
| `positions` | `jobs,totalText,url` | 每项 `id,title,label,status,meta,viewed,chatted,interested` |
| `jd` | `name,path,markdown,source` | 继续保存和复用 `.md`；source 为 `cache` 或 `page` |
| `accept-resume` / `action agree-resume` | `action,kind,which,target,attachmentReceived` | 返回 clicked，且已等到新附件卡片；已处理请求仍报错 |
| `download-resume` | `name,dataId,geekId,attachmentName,fileName,path,bytes,sha256` | 默认即 JSON；`--json` 同样接受；图片 geekId 为 null |
| `probe-resume` | `name,dataId,attachment,attachmentName,request,requestEvidence,scope,download` | 默认即 JSON；scope=loaded-messages；未观察到为 NOT_OBSERVED，不代表无附件或未发送；`--download` 才返回下载详情 |
| `preview` | `name,sourceUrl,job,path,type,ocr`，搜索／推荐另含candidateId、identityVerified | type 为 `online-resume-screenshot`，不是原附件或 OCR 结果 |
| 深度搜索 `preview --open-only` | `name,job,status,sourceUrl,resumePath,layout,screenshot,closed` | 内嵌简历已渲染时 `status=open`、`layout=inline`、`screenshot=false`、`closed=false` |
| 深度搜索 `status` | `deepSearchResume` | 未打开时为 `null`；打开时含 `framePath,closeControlCount,canClose` |
| `action resume` | `action,name,path,type,ocr` | 同上，为在线简历截图 |
| `greet` | `source,name,message,status,candidates`，推荐页另含 `geekId,job,candidateId,identityVerified`；深度搜索另含 `jobKeyword` | 推荐status为clicked，只确认点击，不代表回复；搜索返回独立联系状态，见调用手册；--check只返回布尔值 |
| `send` | `text,target,status,requestResume`；求简历时另含 `resumeRequest` | status 为 message-visible，已确认页面出现新增匹配正文；不是已读回执。未指定目标时 target 为 null |
| `action not-fit` | `action,status` | clicked |
| `action remark` | `action,status,remark` | saved |
| `action request-attachment-resume` / `action wechat` | `action,status` | confirmed，只确认页面动作和弹窗，不代表对方接受 |
| `action history` | `action,status,colleague,mine` | read 时两个数组，每行 `action,operat`；入口缺失时 unavailable 且数组为 null；JSON 模式弹窗超时报错 |

## 字段边界

`probe-resume/accept-resume/download-resume` 总超时错误名为 AttachmentTimeoutError，退出码 1，已确认子进程退出。collect 使用独立逐行 JSON 协议，无需 --json，参见 [岗位账本](collection-ledger.md)。

`download-resume`、`accept-resume`、定向 `send` 可同时加 `--check --json`。`--check` 是严格只读开关，只返回true/false，不搜索、不定位、不发送；身份不符返回false，读取异常报错。`send --check` 必须同时提供姓名和 `data-id`。

JSON 保留现有页面读取器的内容，包括空字符串、null、数组、布尔值和摘要中的混合文字，不新增推断字段。年龄、学历、经验和岗位匹配由 Agent 自行分析。搜索候选人ID已提供；消息/附件ID、来源事件键和完整分页历史尚未补齐。

`--json` 仅改变输出格式，命令原有副作用仍存在：打招呼、发消息、求简历、备注等仍执行对应动作。下载只保存已收到附件，不发送文字。

## 验证

```powershell
npm run build
npm run test:json
```

定向测试覆盖业务命令参数传递、字面量与默认行为、失败 JSON/退出码、推荐和搜索原字段、聊天消息和附件标记、JD 缓存、深度搜索未知次数、发送确认、附件接收/已处理边界。

真实账号已验证 `chat 张袁僖 --data-id 580745010-0 --json`：成功返回一个 JSON 对象，包含摘要、10 条页面已加载消息和附件存在标记；未发送消息。其余动作 JSON 使用隔离替身验证，本轮未在真实账号重复发送、打招呼或接收请求。

## version-check

`boss version-check --json` 离线返回 `{compatible, requiresConfirmation, skillDir, actual:{cliVersion,skillVersion,skillCliVersion,compatibilityId}, expected:{cliVersion,skillVersion,compatibilityId}, confirmationToken}`。匹配退出码 0 且令牌为 null；不匹配退出码 2，业务启动被阻止，需用户明确确认后携带当前令牌。读取失败输出标准错误 JSON，退出码 1。外部 Skill 通过 BOSS_SKILL_DIR 指定绝对目录。

### 截图 OCR

截图回执的 `ocr={status:"not-started",command:"ocr",args:[绝对图片路径,"--json"],execution:"agent-background",imagePath}` 是待执行描述，不表示上传已开始。`ocr` 命令完成时返回 `status=completed`、输入 SHA-256、文字/坐标/原始响应/结果路径、layout、lineCount、lowConfidenceIds、needsReview 和 timing；失败为标准 JSON 错误，非零退出码，错误包含原图及诊断结果路径。每次调用独立输出目录，失败或中断不消费半成品。详见[OCR规范](../skills/boss-recruitment/references/resume-ocr.md)。

### 沟通选岗

`switch-job --list --json` 返回 ok/changed=false/before/options/url/closeClick/note，options 含 label/unavailable；closeClick 含视口 CSS 坐标 x/y、随机范围 rect 和点击前选中会话 ID 数组 selected。会展开菜单并单次点击已核验的左侧随机空白点收起，非只读。`switch-job --job "完整文案" --json` 返回 ok/changed/before/job/url。失败遵循标准 JSON 错误，非零退出码，不自动重试。两者复用会话锁及守卫，不发送消息。

截图成功回执增加 `closed` 与 `next="await-agent-result"`：沟通收集 `action resume` 仅在左侧空白点击退出并核验后返回 closed=true；推荐／搜索的 preview 返回 closed=false，保持底部等待 Agent 决策。截图失败不退出；截图已保存但退出失败时错误保留截图路径。

### 推荐页内嵌聊天

`chat <卡片姓名> --recommend --open --candidate-id ID --recommend-job <推荐岗位与城市> --job <聊天岗位原文> --json` 返回 `{status:"embedded-opened"|"embedded-already-open",clicked,identityVerified:true,target:{name,candidateId,job},cardName,recommendJob,conversationId}`。target.name 是核验 ID 后的小窗实际姓名，供后续 embedded 检查、发送、关闭使用。只点击继续聊，不发起首次触达，不导航或发送。异常采用标准错误 JSON，禁止据此补点或补发。

`send --embedded`、`chat --embedded --check/--close` 和 `chat --inspect-embedded` 支持搜索／推荐页主文档小窗。发送成功仍返回 message-visible，已加载同人己方完整正文存在时返回 already-visible、sent:false；不代表查遍全部历史。推荐路径尚未线上验收。

按发送键后的未确认错误为 `EmbeddedSendUnconfirmedError`。`error.details` 包含 `phase:"after-enter"`、`sendAttempted:true`、`outcome:"unconfirmed"`、`retryAllowed:false`、原始 `cause:{name,message}` 及一次只读 `diagnostic`。diagnostic 包含 URL/身份是否一致、friendId 类型、消息数量，以及每条消息的 hasId/isNew/self/recipientMatches/recipientType/visible/exactText/textLength，不包含正文。诊断读取失败写入 diagnosticError，不替换原错误、不转为成功。以上是失败后的快照，不证明超时时刻各字段状态。禁止凭超时补发；禁止凭正文片段宣称全文已送达。
