# 测试与验收报告（DSH 0.2.2-rc.1 实机）

分级标注，**Mock 结果不算实机验收**。宿主：`@deepseek-ai/dsh-desktop-runtime` 0.2.2-rc.1（`E:/deepseekharness/resources/app/dsh`），本机 node 24.22.1 / npm 11.19.1 / pnpm 12.18.0。

## 1. 静态检查

| 项目 | 结果 |
| --- | --- |
| `tsc --noEmit`（typecheck） | 通过 |
| `esbuild` 客户端产物 | 通过，`lib/client.js` 为真实 bundle（>100KB，含 `templates/` 面板、`themes-and-motion.css`） |
| `test/rc1-compat.test.mjs` 7 条护栏 | 通过 |
| `git diff --check` | 通过 |

## 2. 单元测试（`npm test`，node --test）

| 阶段 | tests | pass | fail | 说明 |
| --- | --- | --- | --- | --- |
| 上游未改动基线（upstream/main 1.1.0） | 832 | 830 | 2 | 失败点 `test/loopback-oauth.test.mjs:455`、`:509`（**同样在未改动的上游基线上失败**，见第 9 节） |
| 本分支（含新增 rc1 护栏） | 839 | 837 | 2 | 仍为同两条上游 OAuth 用例；新增的 7 条 rc1 护栏全部通过 |

两条失败用例的报错（上游代码原样、与版本无关）：

```
actual: { ok: false, message: '授权码已过期或已被使用，请重新登录', retryable: false }
expected: { ok: true, status: 'ok', flow: 'browser', user: 'w@outlook.com' }
```

## 3. 安装闸门（rc.1 真实 CLI）

| 场景 | 结果 |
| --- | --- |
| 上游 1.0.4 直接安装 | **被拒**：`installation rejected: Plugin dsh-email@1.0.4 is incompatible with dsh 0.2.2-rc.1: requirements {"engines.dsh":">=0.2.2-rc.3"}`，并完整回滚 package.json / pnpm-lock / node_modules |
| 上游 1.0.4 + `allow-version` 精确豁免 | 安装成功，`compatibility.json` = `{"dsh-email@1.0.4":["0.2.2-rc.1"]}` |
| 兼容构建（无任何豁免） | **安装成功，闸门无告警**；`dsh.profile.bundles` 自动追加 `dsh-email` |
| `remove` 卸载 | bundles 回落为 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`，无残留 |

## 4. 实机加载与初始化（127.0.0.1:58402，profile `rc1mail`，1.1.0 兼容构建）

| 检查 | 结果 |
| --- | --- |
| 启动 | `dsh web: http://127.0.0.1:58402/?token=…`，无兼容/跳过告警，无 require 失败 |
| 服务端 HTML 模块清单 | 含 `dsh-email/client.js`（与 `@deepseek-ai/dsh-client-ui-settings` 等并列） |
| `GET /api/dsh-email/whale` | `200 image/png`（apply 执行完成的强证据） |
| `GET /api/dsh-email/settings` | `200`，`revision 0 / writable true / applies live` |
| 无自定义头访问 settings | `403 {"code":"forbidden","message":"Open settings from DSH"}`（同源守卫生效） |
| 浏览器 `Runtime.exceptionThrown` | 空（全流程无 JS 异常） |

## 5. UI 入口（headless Edge + CDP 实测）

| 入口 | 结果 |
| --- | --- |
| 侧栏「邮件」按钮 | 存在，点击进入工作台 |
| 工作台 6 个标签 | 收发邮件 / 草稿 / 通讯录 / 邮箱账号 / 收件人规则 / 邮件任务 **全部渲染出真实内容** |
| 设置页「邮件功能」 | 渲染成功：界面风格、字体搭配、邮箱工作台、通讯录、可信收件人规则、界面语言、回复引用语言、附件大小上限、`+ 添加账号`、`+ 添加预设`、`保存此账号规则` |
| 5 步使用引导 | 正常出现（`1 / 5`、跳过、下一步） |
| 未配置账号时的错误态 | 明确提示"邮件账号配置不完整：账号 "default" 的邮箱地址未填写…"，并给「重试」「检查账号设置」按钮 —— 不是静默失败 |
| 接入真实账号后的工作台 | 显示 `1148792406@qq.com IMAP 收件箱 只看未读 本页有附件 待阅 0 封`，六标签齐全，`Runtime.exceptionThrown` 为空 |

## 6. 配置读取与保存（真实 HTTP）

| 场景 | 结果 |
| --- | --- |
| 读取 | `200`，`settings.value` 完整（`receiveProtocol`/`pop3`/`provider`/`user`/`password`/`inboxFolder`/…） |
| 非法值保存（`uiLocale: 'zh-CN'`） | `400 {"code":"rejected","message":"界面语言请选择 auto、zh 或 en"}`（校验生效，错误可读） |
| 合法值保存（`uiLocale: 'zh'`） | `200`，`revision 0 → 1` |
| **重启后** | 实例重启，`GET` 仍返回 `uiLocale: 'zh'` → 持久化到 profile 生效 |
| 陈旧 revision 保存 | 被拒绝（乐观锁生效） |
| 多账号 YAML 落盘 | `accountsYaml` 存 `default:` 映射 + 顶层 `defaultAccount: default`；密码被后端 seal 为 `dsh-email-sealed:v1:…`（前端读不到明文，符合设计） |

## 7. 真实邮箱收发（实机、真实协议）

| 步骤 | 结果 |
| --- | --- |
| 账号连通性 `action: 'test'` | `200 {ok:true, value:{ok:true, ms:568, account:'default', imapHost:'imap.qq.com', imapPort:993}}` → IMAP 真实连通 |
| 草稿 create → preview → send | `send` 返回 `200 {state:'sent', receipt:{messageId:'<5cbd2c1c-…@qq.com>', accepted:['1148792406@qq.com'], response:'250 OK: queued as.'}}` → **SMTP 真实投递成功** |
| 收件箱回查 `action: 'list' folder='INBOX'` | 命中 uid 223，subject「DSH 插件 rc1 兼容验收测试邮件」，from `1148792406@qq.com`，时间 2026-12-02T06:59:26Z |
| 文件夹列表 | INBOX / Sent Messages / Drafts / Junk 等返回正常；INBOX 共 199 封（最终复验时） |
| 账号列表 | `[{name:'default', user:'1148792406@qq.com', api:false, incoming:'imap', trashSupported:true}]`，`defaultAccount='default'` |

## 8. 卸载 / 重装

`remove` → 启动无邮件面板 → 重新 `add` 兼容构建 tgz → 面板与设置全部恢复（见第 3 节）。

## 9. 上游既有失败（非本分支引入）

`test/loopback-oauth.test.mjs:455` 与 `:509` 在**未改动的 upstream/main 基线**上以同样方式失败（`授权码已过期或已被使用，请重新登录`）。属上游 OAuth 回环时序问题，与 DSH 版本无关；本分支未擅自改动上游业务代码与用例。

## 10. 最终复验轮次（交付 tarball，127.0.0.1:58420）

评审修复提交（`778c388`、验收记录提交 `cca6471`）落地后重新打包、重装、重启，并再做一轮完整实机复验；本节记录的是**交付给用户的那个 tarball**（`_work/delivery/dsh-email-1.1.0.tgz`）的实测结果：

| 检查 | 结果 |
| --- | --- |
| 安装 | `dsh plugin --profile rc1mail remove dsh-email` → `add file:…/dsh-email-1.1.0.tgz` → **安装成功，闸门无告警**；`compatibility.json` = `{}`（无任何版本豁免）；`dsh plugin list` 显示 `dsh-email@1.1.0` |
| 离线测试 | `node --test --test-concurrency=2 --test-reporter=tap "test/*.test.mjs"` → **tests 839 / pass 837 / fail 2**（失败仍是第 9 节那两条上游 OAuth 用例） |
| 应用页 | 带认证 cookie `GET /` → `200`，页面长度 40307，模块清单含 `dsh-email/client` |
| `GET /api/dsh-email/whale` | `200 image/png` |
| `GET /api/dsh-email/settings`（头 `x-dsh-email-settings: 1`） | `200`，`uiLocale = 'zh'`（此前的持久化值仍在） |
| 无自定义头访问 settings | `403`（同源守卫生效） |
| `POST /api/dsh-email/mailbox`（头 `x-dsh-email-mailbox: 1`，`action: 'accounts'`） | `200`，`{accounts:[{name:'default',user:'1148792406@qq.com',api:false,incoming:'imap',trashSupported:true}],defaultAccount:'default'}` |
| `action: 'list' folder='INBOX'` | `200`，`count: 199`，首封 `uid 225`（GitHub 通知） |
| headless Edge CDP | 侧栏「邮件」入口存在并可点击 → 展开完整邮件详情（信封头、发件人/收件人/时间、UID 225、VALIDITY 1617845331、未读、8 KiB 无附件、完整 From/To/Subject/Date/X-DSH-Account 信封头）；`Runtime.exceptionThrown` 计数 **0** |
| 控制台 | 无未捕获异常、无未处理 Promise 拒绝 |

## 10.1 交付 tarball 的多轮复验（重新打包 → 重装 → 重启）

第 10 节是交付 tarball 的第一轮实机复验（58420）。为排除「打包后偶发」与「安装残留」，
又做了三轮**重新打包 → 卸载重装 → 重启宿主 → 逐项复验**（端口 58430 / 58440 / 58450）。
三轮之间**源码零改动**，唯一差异是本节文字要写进包里导致 tarball 字节变化；因此最终交付字节
自身的复验轮次单独记录在交付目录的 `README-DELIVERY.md` 第三节（交付 tarball 的 sha256 也只在
那里给出，不写进包内文档，避免自指）。

三轮复验逐项结果完全一致：

| 检查 | 结果 |
| --- | --- |
| 安装状态 | `dsh plugin --profile rc1mail list` → `dsh-email@1.1.0`；profile 依赖指向 `file:F:/dsh插件工作区/_work/delivery/dsh-email-1.1.0.tgz`；`compatibility.json` = `{}`（**无任何版本豁免**）；`dsh.profile.bundles` 含 `dsh-email` |
| manifest（直接解包读取） | `version 1.1.0`；`engines = {"node":"^22.19.0||>=24.0.0","dsh":">=0.2.2-rc.1"}` |
| 离线测试（重新跑全量） | `node --test --test-concurrency=2 --test-reporter=tap "test/*.test.mjs"` → **tests 839 / pass 837 / fail 2 / skipped 0 / todo 0 / duration_ms 65961**（2 条失败仍是第 9 节那两条上游 OAuth 用例） |
| 应用页 | `GET /` → `303` + cookie → `200`，长度 **40307** 字节，模块清单含 `dsh-email/client` |
| `GET /api/dsh-email/whale` | `200`，`image/png` |
| `GET /api/dsh-email/settings`（头 `x-dsh-email-settings: 1`） | `200`，`uiLocale = 'zh'`（重启后持久化值仍在） |
| 无自定义头访问 settings | `403`（同源守卫生效） |
| `POST /api/dsh-email/mailbox`（头 `x-dsh-email-mailbox: 1`，`action:'accounts'`） | `200`，`{accounts:[{name:'default',user:'1148792406@qq.com',api:false,incoming:'imap',trashSupported:true}],defaultAccount:'default'}` |
| `action:'list' folder='INBOX'` | `200`，`count: 199`，首封 `uid 225`（GitHub 通知） |
| headless Edge CDP | 侧栏「邮件」入口存在 → 点击成功 → 邮件工作台展开；`Runtime.exceptionThrown` 计数 **0** |

结论：交付 tarball 在 DSH 0.2.2-rc.1 上可复现地完整运行——安装闸门、应用页与路由、设置读写与持久化、
真实 IMAP 列表、侧栏 UI 入口、零未捕获异常，六项在三轮独立复验中均无差异。

## 11. 未覆盖 / 未验证（如实列出）

- **OAuth 浏览器登录（Outlook / Gmail）**：未跑通真实授权回环（上游基线的两条 OAuth 用例本身失败）。
- **AgentMail**：无 API Key，未验证。
- **邮件任务（把邮件变成 DSH 任务）**：需要收件邮箱与发件人白名单，未做端到端。
- **桌面壳（Electron）内验证**：本次在 rc.1 的 Web 形态验证；`data-window-drag-exclude` 等桌面专属样式未在 Electron 窗口内实测。
- **多账号 / 多语言全量**：仅验证中文界面与单账号配置结构。