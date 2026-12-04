# 安装与运行说明

> 适用：本地构建 `0.6.20-dev-9`（配套 Skill `1.0.33`），分支 `codex/dev-next`，提交 `87b6aa8`。
> 面向拿到 tgz 分发包或源码目录、需要从零装起来跑通的人。所有命令均在 Windows + PowerShell / Git Bash 下实测。

---

## 1. 你会拿到什么

| 形态 | 内容 | 适用 |
|---|---|---|
| `joohw-boss-cli-0.6.20-dev-9.tgz`（529 KB） | `dist/`（已编译）、`skills/boss-recruitment/`、`package.json`、文档 | 内部分发、离线装、不想碰 TypeScript |
| 源码目录 | `src/` + `skills/` + `docs/`，无 `dist`、无 `node_modules` | 要改代码、要跟上游同步 |

两种形态功能一致。tgz 不是 npm registry 上的 `@joohw/boss-cli`，是本机 `npm pack` 出来的构建产物；项目一贯口径是**不从 npm registry 拉包**，避免装到能力不齐的历史版本。

---

## 2. 环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | ≥ 20（本包按 24 / 22.22.2 验证） | `node --version` |
| npm | 随 Node 附带 | `npm --version` |
| Chrome / Chromium | 本机已安装可用版本 | 工具驱动你本机 Chrome，不自带浏览器 |
| OCR 服务 | 一个 HTTP OCR 接口 | 默认 `http://ylorb.top:9002/ocr`，可换，见 §7 |
| 磁盘 | ~200 MB（含浏览器 profile 与截图） | |

不需要 Git，除非你要 `git clone` 跟代码。

---

## 3. 装法 A：全局安装 tgz（推荐给使用者）

```powershell
# 1) 装（路径换成实际 tgz 位置）
npm i -g "C:\path\to\joohw-boss-cli-0.6.20-dev-9.tgz"

# 2) 验证命令与版本绑定
boss version-check --json
# 期望输出含 "compatible":true，cliVersion 与 skillVersion 均为 0.6.20-dev-9 / 1.0.33

# 3) 看命令清单
boss --help
```

`npm i -g` 会在全局 bin 下生成 `boss` / `boss.cmd`，指向包内 `dist/cli/index.js`（自带 `#!/usr/bin/env node`）。运行依赖 `dotenv`、`pngjs`、`puppeteer-core` 由 npm 自动安装，**不需要**再 `npm ci` 或编译。

升级：装新 tgz 覆盖即可（`npm i -g <新包> --force`）。卸载：`npm rm -g @joohw/boss-cli`。

> 若 `boss` 不在 PATH 里，用 `npm prefix -g` 找到全局目录，把其下的 bin 加进 PATH；或改用 `node "<全局目录>\node_modules\@joohw\boss-cli\dist\cli\index.js" ...`。

---

## 4. 装法 B：从源码构建

```powershell
cd "C:\path\to\boss-cli"
npm ci
npm run build            # tsc，产物落 dist/
node .\dist\cli\index.js --help
```

后续所有命令把 `boss` 换成 `node .\dist\cli\index.js` 即可。改完 `src/` 记得重跑 `npm run build`，`dist/` 不纳入版本库。

类型自检：`npx tsc --noEmit`。

---

## 5. 首次运行：三件事，顺序不能错

> 下面的命令以源码入口 `node .\dist\cli\index.js` 书写；用 tgz 全局安装的，把这个前缀整体换成 `boss` 即可（如 `boss browser-session --json`）。

```powershell
# ① 拉起常驻浏览器会话（必须重定向到文件并保持后台，禁止接 | head）
node .\dist\cli\index.js browser-session --json > C:\Users\<你>\.boss-cli\runs\browser-session.log 2>&1

# ② 打开 BOSS 并登录（首次扫码；profile 持久化，之后多半免扫）
node .\dist\cli\index.js login --json

# ③ 确认页面状态
node .\dist\cli\index.js status --json
```

判断装好了：`status --json` 能返回 `pageType`（`chat` / `search` / `recommend` / `interaction` 等）。返回「需要唯一 BOSS 标签页，实际数量：0」说明还没登录，回 ②。

**为什么必须重定向**：`browser-session` 是常驻 watcher，Chrome 存活依赖它；用 `| head` 会让管道关闭触发 SIGPIPE 杀掉进程，Chrome 随之退出。

---

## 6. 关键路径与端口

| 项 | 默认值 | 覆盖方式 |
|---|---|---|
| 数据根目录 | `~/.boss-cli` | `BOSS_APP_HOME` |
| Chrome 专用 profile | `~/.boss-cli/.cache/browser-data` | `BOSS_BROWSER_USER_DATA_DIR` |
| CDP 调试端口 | `53470` | `BOSS_BROWSER_REMOTE_DEBUGGING_PORT` |
| 运行日志 | `~/.boss-cli/runs` | `BOSS_RUNS_DIR` |
| 岗位规格 | `~/.boss-cli/jobs/*.json` | — |

profile 独立于日常 Chrome，登录态不会和你的工作浏览器互相污染；换机时只需搬这个目录即可免登录。

---

## 7. OCR 服务

简历正文由 canvas 渲染，DOM 取不到文字，必须走「截图 → OCR」：

```powershell
$env:BOSS_OCR_URL = "http://your-ocr-host:9002/ocr"
```

- 必须是**无内嵌凭据**的完整 HTTP(S) 接口地址，否则启动即报错。
- 默认端点 `http://ylorb.top:9002/ocr`，仅在内网/可信环境使用；对外分发请换自建端点。
- 接口契约：`POST multipart/form-data`，图片字段名 `image_file`（PNG），附带 `use_det=use_cls=use_rec=true`；响应为 JSON 文字框数组，CLI 侧再拼成 `text.txt`。单张 PNG ≤ 20 MiB、像素 ≤ 8000 万，超长图会自动切段后分别识别。
- `--layout boss-online-resume` 会按版式做行/块重排，简历类截图建议带上。

---

## 8. 常用环境变量

| 变量 | 作用 |
|---|---|
| `BOSS_APP_HOME` | 数据根目录，默认 `~/.boss-cli` |
| `BOSS_OCR_URL` | OCR 端点 |
| `BOSS_BROWSER_REMOTE_DEBUGGING_PORT` | 调试端口，默认 53470 |
| `BOSS_BROWSER_HEADLESS` | 无头模式（调试建议不开，BOSS 风控更敏感） |
| `BOSS_BROWSER_VIEWPORT_WIDTH/HEIGHT` | 视口尺寸，影响截图与 OCR 质量 |
| `BOSS_CLI_TRACE` | 打开命令级 trace，排障用 |
| `BOSS_TASK_CONFIG` | 任务配置路径；跑评分等独立动作时建议 `env -u BOSS_TASK_CONFIG` 剥离 |

---

## 9. 常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| `需要唯一 BOSS 标签页，实际数量：0` | 新拉起 Chrome 停在空白页，或无登录态 | 跑一次 `login --json` |
| `frame got detached` / `Execution context was destroyed` | 导航未完成就发下一个动作 | 等 2-5 秒重试；先裸 `search <kw>` 落地再批量 |
| 所有命令报 `Failed to fetch browser webSocket URL` | watcher 进程已死（会话约 2.5 小时寿命） | 重跑 ①（`browser-session`），再 `login` |
| 收藏报「收藏控件范围不唯一 count=0」 | 没打开简历面板就收藏 | 先 `preview`，再 `favorite`，最后 `favorite --check` |
| 切城市卡在「等待城市选项」 | 残留简历弹层挡住下拉 | `back --if-open` 关弹层后重切；同一条命令别连试超两次 |
| `matches=0` | 搜索结果不可复现，人已掉出当前列表 | 先 `search-more --max-scrolls 20 --max-candidates 120` 再操作；或回其来源关键词重开 |
| 岗位 `needs-confirmation` / `not-found` | 传入的岗位名不是 BOSS 在招实名 | 用报错里的 `options` 或 `switch-job --list` 取实名 |

---

## 10. 安全边界

工具只做你授权的动作。以下能力默认不启用，不属于「装好就能用」的范围：

`greet`（打招呼）、`send`（发消息）、`accept-resume`、`download-resume`、`dismiss-contact-notice`。

另外三条硬约束：

1. **收藏前必须 preview**：`favorite` 依赖已打开的简历面板。
2. **搜索结果不可复现**：同一关键词两次执行顺序不同，任何「先批量开、后回头处理」的流程都会失效，必须「取一人 → 判定 → 立即动作」。
3. **会话有寿命**（约 2.5 小时）：长时间批量前先看 `elapsedMs`，超 2 小时主动重启。

---

## 11. 装完自检清单

```powershell
node .\dist\cli\index.js --version        # 版本号
node .\dist\cli\index.js version-check --json   # compatible=true，Skill 版本绑定一致
node .\dist\cli\index.js status --json    # pageType 有值
node .\dist\cli\index.js commands --json | findstr interaction   # 新命令已注册
```

四项都过，再进入业务动作。命令参数以 `boss commands <name> --json` 为准，本文只做导览。
