# 更新记录

## 1.7.0 (2027-01-02)

- 在「邮件 → 添加邮箱账号」中，单位自建邮箱选 [Exchange（EWS）](https://github.com/STARDUSTLC666/dsh-email/blob/v1.7.0/docs/EXCHANGE.md)，微软国际公有云的工作或学校邮箱选 [Microsoft 365（Graph）](https://github.com/STARDUSTLC666/dsh-email/blob/v1.7.0/docs/EXCHANGE-ONLINE-GRAPH.md)。Graph 默认只读，修改或发信需主动勾选并重新授权。
- 已有 Outlook、Gmail、IMAP、POP3 账号和本地草稿无需迁移。最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- 目前只用模拟邮箱验证了 Exchange。欢迎用单位允许的测试邮箱试用，在 [#73](https://github.com/STARDUSTLC666/dsh-email/issues/73) 留下邮箱类型、DSH 和插件版本、复现步骤及脱敏错误码。请勿公开账号、凭据、内网地址、邮件内容或原始日志。
- Choose Exchange (EWS) for on-premises servers or Microsoft 365 (Graph) for work or school mailboxes in the Microsoft public cloud. Graph starts read-only. Changes and sending require a new sign-in. Existing accounts and drafts need no migration.
- Exchange testing has used simulated mailboxes. Please share steps and redacted error codes from authorized test accounts in [#73](https://github.com/STARDUSTLC666/dsh-email/issues/73). Keep credentials, addresses, logs and messages private.

## 1.7.0-preview.1 (2027-01-02)

- 单个插件同时提供 [自建 Exchange（EWS）](https://github.com/STARDUSTLC666/dsh-email/blob/v1.7.0-preview.1/docs/EXCHANGE.md) 和 [Microsoft 365（Graph）](https://github.com/STARDUSTLC666/dsh-email/blob/v1.7.0-preview.1/docs/EXCHANGE-ONLINE-GRAPH.md) 两种账号。预览版用于授权测试，尚未用真实企业邮箱验收。见 [#73](https://github.com/STARDUSTLC666/dsh-email/issues/73)。
- Graph 使用 MSAL Node 登录和刷新令牌，通过 Microsoft Graph SDK 收发邮件。默认只读，修改邮箱或发信需显式启用并重新授权。EWS 使用 ews-javascript-api 在构建时生成读取请求，保留现有认证、代理、提交确认与附件限制。
- 原有 Outlook、Gmail、IMAP、POP3 和 SMTP 设置及草稿保持不变。同名的旧服务器预设可继续使用。最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- Both Exchange account types are available in one opt-in preview. Microsoft 365 starts read-only. Sign in again to authorize sending and changes. Keep the standard Outlook provider for existing IMAP accounts. On-premises EWS retains its connection and approval safeguards. Only simulated enterprise mailboxes have been tested.

## 1.6.0 (2027-01-02)

- 最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- [#86](https://github.com/STARDUSTLC666/dsh-email/pull/86) 修复定时邮件获批后无法读取会话工作区附件的问题。支持同时安排工作区文件和已上传附件，按排期时保存的副本投递。感谢 [@FuLuTang](https://github.com/FuLuTang)。
- [#85](https://github.com/STARDUSTLC666/dsh-email/issues/85) 回复草稿新增 AI 润色。确认后仅将预览中的文字交给 DSH 默认模型，可保留原文或采用建议。不会自动保存、排期或发送。
- Schedule approved workspace attachments alongside uploaded files. Reply drafts can now preview and apply edits from the default DSH model without sending quoted mail or changing the draft automatically.

## 1.5.0 (2026-12-29)

- 支持设置草稿箱上限（maxDrafts），可选 1–300 份，默认 50。调低上限不会删除或隐藏已有草稿，草稿文件仍受 16 MiB 保护。最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。见 [#84](https://github.com/STARDUSTLC666/dsh-email/issues/84)。
- Set the local draft limit from 1 to 300. The default remains 50. Lowering it preserves existing drafts.
- 升级共享更新组件至 0.2.14。在支持按包名筛选的 DSH 上，周期检查只读取受管插件，减少空闲时的主线程停顿。见 [dsh-suite#3](https://github.com/STARDUSTLC666/dsh-suite/issues/3)。
- Limit periodic update scans to managed bundles on hosts that support filtering by name.

## 1.4.2 (2026-12-27)

- 修复 DSH 0.3.0-rc.3 启动时更新组件读取未注入的 root 导致的崩溃。服务端和网页端均兼容 Cordis 4.1 和 4.2。最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- Update the host and browser hooks to @stardustlc/dsh-updates 0.2.13 to avoid reading an undeclared root service on Cordis 4.2.

## 1.4.1 (2026-12-26)

- 最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- 同一邮箱的多个网页并发查信时，按顺序领取消息。切到后台、停用通知或切换账号后丢弃过期响应，按键盘也能打开或关闭通知。
- 切换邮箱时重新核对文件夹、邮件列表、正文及附件的来源。多账号初始化和设置页刷新可以复用同一次读取的配置。
- 不同页面同时编辑设置发生冲突时，暂停自动保存并保留本页输入。请先记下要保留的改动，确认重新加载后再应用。
- 定时任务在暂时无法读取数据时会重试。旧任务不再撤销新排期，关机期间错过或超过宽限期的任务须重新确认。发送结果不明时仍不会自动重发。
- 通讯录支持拼音筛选和分页。合并同一地址时保留手动编辑和往来统计。候选顺序刷新后，回车仍选择原来高亮的邮箱。

## 1.4.0 (2026-12-26)

- 最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- 新邮件通知改用独立的状态请求。轮询和切回前台时无需加载全局设置，隐藏页面暂停轮询，其他标签页保存的开关仍会生效。感谢 [@2bitbit](https://github.com/2bitbit) 在 [#81](https://github.com/STARDUSTLC666/dsh-email/issues/81) 提供采样记录。
- 修复纯 HTML 回复和转发草稿的摘要，按界面语言显示「HTML 排版」。感谢 [@zeki520](https://github.com/zeki520) 提交 [#80](https://github.com/STARDUSTLC666/dsh-email/pull/80)。
- 原生风格的深色模式跟随宿主配色。其他插件可通过 `dsh-email:jump` 请求预览邮件，用户确认后才打开，预览不会自动标为已读。请参阅[事件说明](docs/REFERENCE.zh.md)。感谢 [@ansellchen-boop](https://github.com/ansellchen-boop) 提交 [#82](https://github.com/STARDUSTLC666/dsh-email/pull/82) 和 [#83](https://github.com/STARDUSTLC666/dsh-email/pull/83)。
- Notification polling and foreground refresh now read only the notification state. Hidden tabs pause polling and changes saved in other tabs take effect on refresh.
- HTML-only draft summaries follow the UI language. The native dark theme inherits the host palette.
- Other plugins can request a [message preview](docs/REFERENCE.en.md). The user confirms the target first. Previewing a message leaves its read status unchanged.

## 1.3.7 (2026-12-16)

- 最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及后续版本。
- 修复 DSH 0.3.0 RC 中已批准的 `email_send` 和 `email_reply` 仍报 `AUTHORIZATION_REQUIRED` 的问题。宿主合并取消信号后，已批准的调用可继续执行。原始信号或当前信号被取消时，插件仍会阻止提交。感谢 [@hyndaniel](https://github.com/hyndaniel) 提交 [#79](https://github.com/STARDUSTLC666/dsh-email/pull/79)。
- Fix approved `email_send` and `email_reply` calls failing with `AUTHORIZATION_REQUIRED` when DSH combines cancellation signals. Cancelling either the original or the current signal still blocks submission.

## 1.3.6 (2026-12-15)

- 最低宿主版本仍为 DSH 0.2.2-rc.1，继续兼容 0.2.2-rc.3 及以上版本。
- 统一立即发送、回复、草稿和定时任务的确认及请求去重。可为每个账号配置网络路线、收件人策略、只收信模式和文件访问范围。感谢 [@zeki520](https://github.com/zeki520) 在 [#78](https://github.com/STARDUSTLC666/dsh-email/pull/78) 中的贡献。
- Outlook 默认使用 SMTP，可选择 Microsoft Graph 发信。微软登录地址和实际发信邮箱可以分开填写。Graph 接收提交后可展开查看请求编号，提交成功不代表已送达。
- 新增 `/send-email` 和 `/check-email` 技能。切换服务商时清除不适用的 Graph 设置，未填写地址的账号留在编辑器中。
- 修复联系人提示消失时保存按钮移位、需要再次点击才能保存草稿的问题。同名草稿仍可按编号、收件人和摘要区分。
- Share confirmation and duplicate prevention across sends, replies, drafts and scheduled jobs. Configure network routes, recipients, receive-only mode and file access per account.
- Outlook keeps SMTP as the default. Optional Graph sending supports a separate Microsoft sign-in address and shows submission details without claiming delivery.
- Add the `/send-email` and `/check-email` skills. Clear incompatible Graph settings when switching providers and keep incomplete accounts out of the saved configuration.
- Keep the draft save button in place when recipient suggestions close. Matching subjects retain their distinct identifiers, recipients and previews.

## 1.2.1 (2026-12-13)

- 草稿列表和批量删除确认框显示收件人、正文摘要和修改时间。同名草稿另有短编号。回复摘要略过自动引用的原文。
- 修复部分 Web 版本中草稿和邮件的勾选框被隐藏的问题。
- Restore visible checkboxes for drafts and messages in newer Web hosts.
- Drafts and the batch confirmation show recipients, a text excerpt and the edit time. Matching subjects get short identifiers. Reply excerpts skip automatically quoted messages.

## 1.2.0 (2026-12-13)

- 首次打开邮件时，可以直接添加账号或使用本地通讯录。没有账号时，账号列表返回空结果。配置不完整和加载失败仍会提示并支持重试。
- 账号表单移到通用设置之前。空白草稿留在本地，返回时可继续填写。窄屏下可直接切换六个功能页。
- Start with an account form or local contacts. A new profile returns an empty account list. Invalid settings and failed requests still show recovery actions.
- Account forms appear before general settings. Resume an unfinished draft and reach every tab in a narrow window.

## 1.1.4 (2026-12-12)

- Linux、macOS 和容器可通过单独挂载的密钥文件启用 AES-256-GCM 保护 OAuth2 登录数据。提供显式迁移、轮换和存储模式提示，Windows 保持 DPAPI 并修复重复写盘。包含上版的只读不标记选项。详见 [使用说明](docs/USAGE.md)。
- Optional file-key AES-256-GCM for OAuth2 on POSIX, with offline migration and rotation. Windows retains DPAPI without rewriting protected files on reads. Includes the optional markRead flag. [Instructions](docs/USAGE.en.md).

## 1.1.3 (2026-12-06)

- `email_read` 新增可选参数 `markRead`：传 `false` 时只读取、不标记已读，邮件的未读状态保持原样（适合后台或无人值守的 agent）；传 `true` 或不传时仍按 `markReadOnOpen` 设置，默认行为不变。IMAP、AgentMail 一致；POP3 本来就没有已读状态。
- `email_read` gains an optional `markRead` parameter: `false` reads the message without marking it read, leaving its unread state as it was (for background or unattended agents); `true` or omitted, `markReadOnOpen` decides as before, so the default is unchanged. IMAP and AgentMail behave alike; POP3 has no read state.

## 1.1.2 (2026-12-04)

- Outlook 登录方式移到账户登录区，无需展开高级设置即可选择继承全局、设备码或浏览器登录。新增选择提示及 Exchange 邮箱连接帮助。不改认证流程。
- Move the Outlook sign-in method next to the sign-in button. Choose the global setting, device code, or browser sign-in without opening Advanced settings. Add guidance for choosing a method and connecting Exchange mailboxes. Authentication behavior is unchanged.

## 1.1.1 (2026-12-02)

- 最低 Harness 版本声明放宽到 `>=0.2.2-rc.1`：`0.2.2-rc.1` 与 `0.2.2-rc.3` 之间本插件用到的宿主 API 没有破坏性变化，`0.2.2-rc.3` 新增的 UI 原语本就是可选加载并自带兜底。运行时代码、业务逻辑、配置结构与交互均未改动。
- Relax the minimum Harness declaration to `>=0.2.2-rc.1`: no host API used by this plugin changed in a breaking way between `0.2.2-rc.1` and `0.2.2-rc.3`, and the UI primitives introduced in `0.2.2-rc.3` were already optional with bundled fallbacks. Runtime code, business logic, configuration structure and interactions are unchanged.

## 1.1.0 (2026-12-02)

- Outlook 新增使用自有桌面应用的浏览器登录。每个账号可继承全局登录方式，或明确选用设备码或浏览器。
- 新的 Microsoft 登录会先验证目标邮箱的访问权限，再保存授权。Google 继续使用用户自己的桌面客户端，并验证邮箱地址。
- Outlook 与 Gmail 的浏览器登录支持在 DSH 运行于另一台机器时，将授权后的回调地址粘贴到设置页。

- Sign in to Outlook in a browser with your own registered desktop app. Each account can follow the global sign-in setting or explicitly use a device code or a browser.
- Microsoft sign-in checks access to the selected mailbox before saving the authorization. Gmail uses your own desktop client and verifies the signed-in address.
- When DSH runs on another machine, paste the browser callback URL into settings to finish Outlook or Gmail sign-in.

## 1.0.4 (2026-11-30)

- 更新页使用与安装包一致的版本号，Suite 用户也可看到正确的邮件版本。发布流程会先重建客户端并核对产物。
- Align the update panel with the installed package version, including in Suite. Rebuild and verify the browser bundle before packing.

## 1.0.3 (2026-11-30)

- 附件上传结果不确定时刷新草稿编辑器，恢复服务端已提交的附件与版本号，便于用户核对后手动重试；不自动重发上传请求。
- Refresh the draft editor after an ambiguous attachment upload, restoring files and the server revision for review before a deliberate retry. Never retry uploads automatically.

## 1.0.2 (2026-11-30)

- 账号高级设置新增可选的 IMAP「已发送」副本。默认沿用服务器行为；开启后使用同一份 MIME 和 Message-ID 保存副本，并检查已有记录。SMTP 提交成功后，即使副本保存失败也保留发送回执，单独提示，不自动重发。修复 #70 所述缺少客户端存档能力。
- 写邮件时，检查发送预览与添加附件会自动保存当前编辑，不再要求先手动保存；仍需核对预览并确认发送。保存冲突和上传失败保留编辑及已确认上传的附件。
- Add optional per-account IMAP Sent copies with matching MIME / Message-ID and an existing-copy check. SMTP success remains final if archiving fails; show a separate warning and never resend automatically (#70).
- Automatically save composer edits before review or attachment upload, retaining explicit final confirmation and conflict / partial-upload recovery.

## 1.0.1 (2026-11-28)

- 更新详情页现在会保留较新检查的结果，慢轮询返回时不再把版本或任务状态退回旧值。
- Keep newer update-check results and job status when an older background request finishes later.

## 1.0.0 (2026-11-27)

- **1.0.0 正式版里程碑**：面向 DeepSeek Harness（`>=0.2.2-rc.3`）的开源多账号 AI 邮件工作台正式进入 1.0.0 稳定版。
  - **全协议多账号与零凭据识服**：覆盖 IMAP / POP3 / SMTP、Google & Outlook OAuth2（全链路代理支持）、AgentMail、腾讯企业邮预设与 6 层零凭据域名自动识别（离线库 / MX / SRV / Autoconfig / ISPDB）。
  - **三视图无缝切换**：默认「信桌」3 层实体航空书信叠卡（支持 3D 翻面直视原始信封头）、1 键切换经典「三栏」层级目录与 Gmail 式单行「列表」视图，并记住上次选中的视图。
  - **安全读信与审批发信边界**：默认拦截外部追踪图片、内置 HTML 净化器、`tools/pre-execute` 独立发信审批闸门与收件人禁止规则优先；支持本地图文草稿（含 `cid:` 内联光栅图、`textFile`/`htmlFile` 长正文与批量删除）、定时发送与 5 分钟 IMAP 可撤销删信。
  - **本地 SQLite 拼音通讯录与统一视觉体系**：基于 `node:sqlite` 的 50,000 联系人本机通讯录（姓名 / 邮箱 / 全拼 / 首字母 / 工号 / 多音姓毫秒补全），提供 8 种界面语言与 13 套轻亮重构主题 × 8 套双层专属字体。
  - **仓库文档升级**：中英文 README 新增 1080p 有声官方宣传片、动图高光预览与 3×3 实机界面及主题画廊（位于 `assets/promo/` 与 `assets/gallery/`，不计入 npm 发包体积）。

- **1.0.0 General Availability Milestone**: Stable `1.0.0` release of the open-source multi-account AI mail workbench for DeepSeek Harness (`>=0.2.2-rc.3`).
  - **Multi-Protocol Accounts & 6-Layer Auto-Discovery**: Full IMAP / POP3 / SMTP, Google & Outlook OAuth2 (with full proxy routing), AgentMail, Tencent Exmail presets, and zero-credential 6-layer server detection (offline DB / MX / SRV / Autoconfig / ISPDB).
  - **Three-View Workbench**: Tactile **Letter Desk** stacked airmail cards with 3D raw-header flip, 1-click classic **3-Pane** hierarchical folder view, and Gmail-style one-line **List** view with automatic view persistence.
  - **Safe Reading & Approval-Gated Delivery**: Remote tracking pixel blocking by default, HTML sanitization, independent `tools/pre-execute` approval gate with deny-first recipient policy, rich local drafts (including `cid:` inline raster images, `textFile`/`htmlFile` bodies, and batch deletion), scheduled delivery, and 5-minute undoable IMAP Trash.
  - **Local SQLite Pinyin Contacts & Refreshed Themes**: Local `node:sqlite` 50,000-contact directory (name, email, full pinyin, initials, employee ID, polyphonic surnames), 8 UI languages, and 13 refreshed themes × 8 style-matched fonts.
  - **Repository Showcase Refresh**: Added the 1080p launch film with audio, animated highlight teaser, and 3×3 interface & theme gallery to `README.md` / `README.en.md` under `assets/promo/` and `assets/gallery/` (excluded from the npm tarball).

## 0.36.0 (2026-11-27)

- **Gmail 式「列表」单行视图（合入 #69 并优化交互）**：
  - 「收发邮件」视图切换器新增**「列表 / List」**选项，与「信桌」「三栏」并列。
  - 列表模式保留左侧文件夹栏、去掉第三栏阅读区，每封邮件单行展示未读圆点、星标、发件人、主题、附件图标与时间；点开邮件后列表区域整块切换为全宽阅读页，支持点击顶部「返回邮件列表」或点击左侧当前文件夹返回列表，并补齐阅读页返回按钮的键盘焦点移动。
  - 切换到「列表」视图时自动清除残留选中状态，避免从「信桌」合上信纸或从「三栏」切换时误直跳全屏阅读页。
- **记住上次选中的视图（合入 #69）**：
  - 视图选择（`desk` / `3pane` / `list`）自动保存在浏览器 `localStorage`（`dsh-email.view-mode`），重开工作台自动恢复；遇到未知值安全回落到默认「信桌」。纯前端改动，不涉及后端、配置或账号数据。

- **Gmail-Style One-Line List View (Merges #69 + Interaction Polish)**:
  - Added a **List** option alongside **Desk** and **3-Pane** in the Mailbox view toggle.
  - Keeps the left folder rail, drops the third reader pane, and renders each message on one line (unread dot, star, sender, subject, attachment icon, timestamp); opening a message replaces the list in place with a full-width reader, supporting **Back to messages** (with keyboard focus transfer) as well as clicking the active folder in the rail to return to the list.
  - Clears any stale selection when switching into **List** view so switching from Letter Desk (after folding a letter back) or 3-Pane always lands on the list.
- **Remember Last Selected View (Merges #69)**:
  - Persists the selected view (`desk` / `3pane` / `list`) in `localStorage` (`dsh-email.view-mode`) and falls back safely to **Desk** on unknown values. Frontend-only; no backend, config, or account-data changes.

## 0.35.0 (2026-11-27)

- **`email_send` 空正文拦截与审批前预检（合入 #66、#68）**：
  - `email_send` 未提供任何正文（`text` / `html` / `textFile` / `htmlFile` 全为空或空白）时，在发信审批弹窗弹出前与工具执行层均直接拒绝，不再弹出无意义的发信确认框，也不会静默发出空信。
- **`email_send` 支持 `cid:` 内联光栅图片（合入 #66 并加固）**：
  - 允许通过 `<img src="cid:文件名">` 或 `<img src="cid:imgN">` 引用同一次调用中作为 `attachments` 传入的光栅图片（按文件头校验 PNG / JPEG / GIF / WebP，单张不超过 2 MiB），生成 `multipart/related` 与 `Content-Disposition: inline` 内联附件；非光栅附件（`.svg` / `.html` / `.txt` 等）仍保持普通附件且正文引用降级为 `alt` 文本。
  - 修复非光栅附件排在图片附件前面时的下标错位缺陷，确保 `imgN` 与原始 `attachments` 严格 1:1 对应；无 `alt` 或纯图正文自动补充 `[文件名]` / 文本兜底。当前能力覆盖 `email_send`（IMAP/SMTP）。
- **`email_send` 支持从本地文件读取长正文 `textFile` / `htmlFile`（合入 #67 并加固）**：
  - 支持将长正文写入 UTF-8 普通文件（单文件上限 256 KiB，与 HTML 净化器对齐），按会话工作区解析相对路径，显式 `text` / `html` 参数优先。
  - 采用非阻塞句柄打开、`fstat` 普通文件校验、64 KiB 分块流式读取与硬字节上限、NUL/非法 UTF-8 拒绝及全链路 `AbortSignal` 取消支持（含 `TimeoutError` / 自定义取消原因透传）。
  - 审批弹窗明确展示实际会读取的 `textFile` / `htmlFile` 路径与 TOCTOU 提示，并通过精确路径包含与 `realpath` 符号链接解析对会话工作区之外的文件路径给出显式警示。

- **`email_send` Empty-Body Guard & Pre-Approval Check (Merges #66, #68)**:
  - Rejects `email_send` calls carrying no body across `text`, `html`, `textFile`, and `htmlFile` both before requesting user approval (avoiding pointless confirmation prompts) and inside tool execution (preventing silent blank emails).
- **`email_send` Inline Raster Images via `cid:` (Merges #66 + Hardening)**:
  - Supports `<img src="cid:filename">` and `<img src="cid:imgN">` referencing raster attachments passed in the same call (header-sniffed PNG / JPEG / GIF / WebP up to 2 MiB each) as `multipart/related` parts with `Content-Disposition: inline`; non-raster attachments (`.svg`, `.html`, `.txt`, etc.) remain ordinary attachments and degrade to `alt` text.
  - Preserves original attachment indices with empty slots for non-raster files so preceding non-image attachments never shift `imgN` indices or get tagged inline; adds filename `alt` and plain-text fallbacks for image-only HTML. Applies to `email_send` (IMAP/SMTP).
- **`email_send` Body Files `textFile` / `htmlFile` (Merges #67 + Hardening)**:
  - Reads long bodies from UTF-8 regular files (capped at 256 KiB to match `sanitizeOutgoingHtml`), resolved against the session workspace, with explicit inline `text`/`html` taking precedence.
  - Enforces non-blocking open, `fstat` regular-file verification, 64 KiB chunked streaming with a hard 256 KiB cap, NUL/invalid-UTF-8 rejection, and full `AbortSignal` propagation (including timeouts and custom abort reasons).
  - Discloses active body file paths and TOCTOU semantics in the approval prompt, flagging paths outside the session workspace (including symlink/junction escapes) without false positives on leading-dot filenames.

## 0.34.1 (2026-11-26)

- **代理通道加固（#64 补丁）**：
  - 修复 `connectHttpProxy` 在代理单包返回 `200 Connection Established` 附带隧道首字节（如 SMTP/IMAP 欢迎横幅）或带正文体的 `407` 等错误响应时，因流模式 `socket.unshift` 引发递归死循环与内存暴涨的严重缺陷；改用非流式 `'readable'` 阶段解析，错误响应立即拒绝、隧道首字节完整保留。
  - 为 `fetchWithProxy` 补齐 `gzip` / `x-gzip` / `deflate`（含 raw deflate）/ `br` 响应体透明解压（安全处理空正文与 `HEAD`），为 HTTP 响应头阶段补齐 `timeoutMs` 超时约束，移除会导致宿主包装 `globalThis.fetch` 后静默绕过 `HTTPS_PROXY` 的分支，强制单次代理连接使用 `Connection: close`，在 `POST` → `303`/`301`/`302` → `GET` 重定向时清理残留 `Content-Length`/`Content-Type`，并支持 `NO_PROXY` 匹配方括号 IPv6 地址。
  - 修复 Google OAuth 流式读取响应时多字节 UTF-8 跨分片截断与读体中断错误归类问题。
- **本地草稿批量删除体验修复（#65 补丁）**：
  - 修复切换工作台标签页返回草稿后「全选」复选框半选（`indeterminate`）状态丢失的问题。
  - 修复所选草稿在刷新时转为发送中导致批量删除确认弹窗状态残留、或确认弹窗打开时点击写邮件产生双弹窗叠加的问题。
  - 修复在禁用草稿（发送中）复选框上 `Shift+点击` 后残留状态影响后续键盘空格勾选的问题，并补齐 `Shift+空格` 键盘范围选择。
  - 批量删除成功后即使随后列表刷新失败也先即时移除已确认删除的条目，并清理删除附件后残留的空 `draft-uploads/<id>` 目录；修正英文及多语言单数文案。

- **Proxy Transport Hardening (#64 follow-up)**:
  - Fixed a fatal flowing-mode `socket.unshift()` infinite-loop/OOM bug in `connectHttpProxy` whenever an HTTP CONNECT proxy returned trailing tunnel bytes (e.g. an SMTP/IMAP banner) or a non-empty `407`/error response body in the same TCP packet.
  - Added transparent `gzip` / `x-gzip` / `deflate` (zlib + raw) / `br` response decompression in `fetchWithProxy` (safely handling empty bodies and `HEAD`), enforced `options.timeoutMs` on the HTTP response phase, removed the `globalThis.fetch` identity check that could silently bypass `HTTPS_PROXY` when hosts wrap `fetch`, forced `Connection: close` on one-shot proxied sockets, stripped stale `Content-Length`/`Content-Type` on `POST`→`GET` redirects, and supported bracketed IPv6 literals in `NO_PROXY`.
  - Fixed chunk-boundary UTF-8 decoding and mid-body stream error classification in Google OAuth.
- **Batch Draft Deletion UI & Cleanup Fixes (#65 follow-up)**:
  - Restored the select-all checkbox's native `indeterminate` state when switching away from and back to the Drafts tab.
  - Cleared `batchDeleteOpen` automatically when selected drafts disappear/transition to `sending` or when a compose request opens the editor, preventing phantom re-opens and stacked modals.
  - Prevented `Shift+Click` on disabled (`sending`) rows from leaking into later keyboard toggles, added keyboard `Shift+Space` range selection, applied optimistic removal before post-delete list refresh, removed now-empty `draft-uploads/<id>` directories after owned upload cleanup, and fixed singular/plural copy across locales.

## 0.34.0 (2026-11-26)

- **Google / Outlook OAuth 完整代理支持（修复 #64）**：Google OAuth（授权码交换、用户信息校验与令牌刷新）与 Microsoft / Outlook OAuth2（设备码发起、轮询与令牌刷新）现统一复用与 IMAP/SMTP 一致的代理策略，支持账号级/全局 `proxy`（`http://`、`https://`、`socks://`、`socks4/4a`、`socks5/5h` 及代理认证）、`direct` 直连覆盖，以及 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` 环境变量；零新增依赖，保持严格 TLS 证书校验（合并系统根证书）与凭据脱敏。
- **本地草稿批量删除（解决 #65）**：草稿列表新增多选复选框、全选（含半选 `indeterminate` 态）、`Shift+点击` 范围连续选择与 `批量删除` 确认弹窗；弹窗展示删除摘要、定时草稿取消提示与未保存编辑提醒，后端通过单次加锁原子写入批量清理草稿及插件上传副本，自动保留正在提交或已在别处修改的草稿并明确反馈跳过原因，不触碰引用原文件与邮箱服务器邮件。
- **视觉主题刷新**：同步包含弱势皮肤（晴空薄荷、晴昼琉璃、晴空水晶、云母流光）重做与默认字体切换为跟随风格专属字（`auto`）。

- **Full Proxy Support for Google & Outlook OAuth (Fixes #64)**: Google OAuth (token exchange, userinfo verification, and token refresh) and Microsoft/Outlook OAuth2 (device-code start, polling, and token refresh) now honour the same proxy routing as IMAP/SMTP—account/global `proxy` (`http://`, `https://`, `socks://`, `socks4/4a`, `socks5/5h` with proxy auth), `'direct'` bypass, and `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` environment variables—with zero extra dependencies, strict TLS certificate validation (including OS roots), and credential redaction.
- **Batch Local Draft Deletion (Fixes #65)**: Added per-draft checkboxes, indeterminate select-all, `Shift+Click` range selection, and a batch delete confirmation dialog with a summary preview and scheduled/unsaved warnings. Deletions execute atomically under one file lock, clean up plugin-owned upload copies, keep referenced original files and mailbox messages untouched, and safely skip drafts that are currently submitting or concurrently edited elsewhere.
- **Theme Refresh**: Includes the refreshed Mint, Glass, Frutiger, and Mica Fluent skins and the style-matched (`auto`) default font pairing.

## 0.33.3 (2026-11-25)

- 为旧联系人迁移设置读取上限，并拒绝元数据检查后被替换的文件。
- Bound legacy contacts migration reads and reject files replaced after metadata validation.


## 0.33.2 (2026-11-25)

- IMAP、SMTP、OAuth 与设置错误诊断统一隐藏 URI 中的用户凭据，覆盖 HTTP/SOCKS 代理、仅含令牌的用户名和密码中的原始 `@`，同时保留服务器地址以及正常路径、查询和 fragment 信息。
- IMAP, SMTP, OAuth and settings diagnostics now redact URI userinfo, including HTTP/SOCKS proxy credentials, token-only usernames and passwords containing a raw `@`, while preserving server addresses and normal paths, queries and fragments.

## 0.33.1 (2026-11-25)

- 邮件设置快照与账号序列化改用不透明会话引用传递凭据，浏览器不再收到账号 YAML、授权码、API Key、OAuth 应用密钥或含密码的代理地址原文。保存和连接测试由后端还原，保留注释与未修改密码；模块或宿主重启后，旧引用明确要求重新加载。
- 账号 YAML 与 JSON 解析错误不再回显附近配置内容；旧设置 schema 中的代理字段也标记为 secret。
- AgentMail 返回无效 JSON 时使用固定错误提示，避免解析诊断将服务响应中回显的 API Key 带回设置页或工具。
- Settings snapshots and account serialization now return opaque session references for credential-bearing values. The backend restores drafts for saves and connection tests while preserving comments and unchanged secrets. References from a restarted module or host require a settings reload; YAML/JSON parser diagnostics no longer echo source excerpts.
- Invalid AgentMail JSON responses now produce a fixed diagnostic so echoed API keys cannot leak through parser errors to the settings page or tools.

## 0.33.0 (2026-11-25)

- **邮箱服务器 6 层自动识别（零新增依赖、零密码外发）**：账号卡片新增 **「自动识别 / Auto-detect」** 与认证接口 `action: "autodiscover"`，按「内置服务商 → 离线扩展库（含 139/189/沃邮箱/搜狐/Yeah/飞书/Yahoo/Fastmail/Zoho/Yandex/GMX/Mail.ru/Naver/Posteo 等）→ DNS MX 反查企业邮（含 AliDNS/Cloudflare 固定 IP DoH 兜底）→ DNS SRV → 域名 HTTPS Autoconfig XML → Mozilla Thunderbird ISPDB」分层探测；前后端立即剥离 `@` 前用户名、绝不触碰密码与令牌，内网/保留域名绝不外泄，拒收明文及私网目标，结果仅先预览、确认应用且切换服务器时自动清空旧授权码。
- **邮箱账号卡片排版重构**：邮箱地址与「自动识别」置顶全宽等高对齐，消除两列网格右侧空洞与上下错位；将收信协议、代理、发信别名与收件文件夹收纳进默认折叠的 `高级设置` 面板（已配非默认值时自动展开）；同步更新中英文预设表（补齐 `exmail`）与自动识别文档。
- **6-Layer Email Server Auto-Detection (Zero New Dependencies, Zero Credential Exposure)**: Added an **Auto-detect** control on account cards backed by authenticated `action: "autodiscover"` across built-in domains, a curated offline extended provider DB, DNS MX reverse-lookup (with pinned AliDNS/Cloudflare DoH fallback), DNS SRV, domain HTTPS Autoconfig XML, and Mozilla Thunderbird ISPDB. Strips everything before `@`, never touches credentials, blocks intranet/private domains from public lookups, rejects plaintext/private-target discoveries, previews before applying, and clears saved passwords when switching servers.
- **Account Card Layout Redesign**: Promoted the email address + Auto-detect row to full width with matched control heights, top-aligned 2-column form rows, grouped protocol/proxy/alias/folder controls into a collapsible **Advanced settings** disclosure, and updated bilingual presets (`exmail`) and autodiscovery docs.

## 0.32.2 (2026-11-24)

- 信使的三种默认表情统一使用 5:2 横幅，缩短信使弹窗并完整显示角色。
- 从 DSH 聊天页点击新信通知或「打开邮箱」时，直接进入邮件工作台的收发邮件页。
- 窄窗下邮件顶栏按可用宽度换行，信使和写邮件按钮保持完整，功能标签可以横向滚动。
- All three built-in courier illustrations use a 5:2 banner that keeps the full character visible in a shorter popup.
- Click a new-mail notification or **Open mailbox** from a DSH chat to open the inbox.
- The mail toolbar wraps in narrow panes, keeping the Courier and Compose buttons readable and the tab strip scrollable.

## 0.32.1 (2026-11-23)

- **反代子路径与 DSH 桌面端认证修复**：修复 `mailTaskApi`（`api/dsh-email/tasks`）与鲸鱼娘信使图片 URL（去除 `/api/dsh-email/whale` 与 `/_dsh/...` 前导 `/`）在反向代理子路径挂载下逃逸站点根的问题；全量 4 条工作台认证路由（`settings` / `mailbox` / `drafts` / `tasks`）统一豁免 DSH 桌面端 `Origin: dsh-app://app`（含 `Sec-Fetch-Site`），并补充对应单测。
- **打包元数据与文档同步**：更新 `package.json` 描述（13 套设计风格 × 8 套字体）并补充 `typecheck` 脚本；在 `USAGE` 工具表补齐 `email_schedule`，更新 `DRAFTS` 线程回复草稿说明，并修正双语 `REFERENCE` 语言切换链接与兼容更新范围文案。
- **Reverse-Proxy Subpath & DSH Desktop Origin Fixes**: Switched `mailTaskApi` to relative `api/dsh-email/tasks` and stripped leading slashes on whale courier URLs so subpath deployments stay within the application mount; exempted DSH Desktop `Origin: dsh-app://app` (including `Sec-Fetch-Site`) uniformly across all four authenticated routes (`settings`, `mailbox`, `drafts`, `tasks`) with unit tests.
- **Metadata & Docs**: Updated `package.json` description (13 styles × 8 fonts), added `typecheck` script, added `email_schedule` to `USAGE` tool tables, updated `DRAFTS` for threaded reply drafts, and fixed bilingual `REFERENCE` links and compatible update-scope wording.

## 0.32.0 (2026-11-22)

- **全新「信桌（Letter Desk）」默认交互工作台**：收发邮件默认采用实体航空信封叠卡流，支持直接左滑跳过、右滑展开、点击「翻面看信封头」查看 3D 背面完整投递元信息、点击「展开信纸全文」阅读信纸正文并自动按设置标记已读、同步扣减文件夹未读计数；顶栏提供 `信桌 / 三栏` 一键切换，可随时切回经典三栏布局（完整保留层级文件夹未读数与本地 SQLite 通讯录姓名显示/拼音补全）。
- **更新 5 步 `? 引导`（Coachmark Tour）与文档配图**：5 步聚光灯引导精准覆盖「信桌/三栏切换与紧凑筛选带」「实体叠卡手势与 3D 翻面」「鲸鱼娘信使」「13 风格 × 8 双层字体切换（默认幼圆等宽）」「写信与草稿」；同步更新 `README`、`USAGE`、`WORKBENCH`、`MAILBOX` 文档、中英工作流示意图与最新界面截图。
- **Bespoke Letter Desk (`信桌`) Default Workbench**: Reading mail now opens in a tactile airmail envelope stack by default—drag left to skip, drag right or click to unfold the stationery sheet (honoring `markReadOnOpen` and per-folder unread count updates), or flip 3D to inspect full envelope headers. Switch back to the classic 3-pane layout in one click via the `Letter Desk / 3-Pane` toggle while keeping hierarchical folder unread counts and local SQLite address book display/autocomplete intact.
- **Refreshed 5-Step `? Tour` & Docs**: Updated the 5-step spotlight tour anchors for the new Letter Desk workflow (`Letter Desk / 3-Pane` & filter ribbon, physical letter stack & 3D flip, Whale-Girl Courier, 13 light themes × 8 dual-layer font pairings defaulting to YouYuan Mono, and Compose/Drafts), alongside refreshed bilingual docs, workflow diagrams, and UI screenshots.

## 0.31.0 (2026-11-21)

- 自定义邮件服务器支持粘贴带协议、路径或端口的地址，也接受 IPv6。填写了独立端口时优先使用它，否则保留地址中的端口。IMAP、SMTP 和 POP3 校验证书时同时使用系统信任库、Node 根证书和 `NODE_EXTRA_CA_CERTS`。
- 默认打开邮件即标记已读，可在设置中关闭。IMAP 确认更新成功后才扣减未读数。服务器拒绝写入或邮件标识失效时，仍可阅读已获取的正文。
- 文件夹按层级显示，各自显示未读数。移入废纸篓、撤销和手动刷新会重新加载计数，并保留仍存在的当前文件夹。
- 新增本地 SQLite 通讯录。读信时可显示通讯录姓名，写信时可按中文、拼音、首字母或工号补全收件人。编辑时如与另一条手工联系人的邮箱地址冲突，会提示并保留两条记录。编辑时可以清空姓名或备注。检测到旧 JSON 通讯录时会导入并保留原文件。

- Custom server settings accept pasted URLs and IPv6 addresses. An explicit port takes precedence over a port embedded in the address. IMAP, SMTP, and POP3 validate certificates against OS roots, Node roots, and `NODE_EXTRA_CA_CERTS`.
- Opening a message marks it as read by default, with a setting to turn this off. IMAP updates counts only after a confirmed write. If the write is refused or the message identity has changed, the retrieved message can still be read.
- The folder tree shows per-folder unread counts. Moving mail to Trash, undoing the move, and refreshing update counts while preserving the current folder when it still exists.
- The local SQLite address book shows contact names in mail and autocompletes recipients by Chinese name, pinyin, initials, or employee ID. Conflicting manual edits leave both contacts intact. Names and notes can be cleared. Existing JSON contacts are imported with the original file retained.

## 0.30.6 (2026-11-20)

- 关闭绕过宿主会话认证的旧设置与鲸鱼图片 HTTP 入口；设置、邮件、草稿和图片继续使用官方 connection.fetch 认证通道。
- 回归验证未认证和跨站请求不能获得设置快照，已认证工作台的读取、保存与图片加载继续可用。

## 0.30.5 (2026-11-20)

- 升级共享更新组件至 0.2.10，移除跨插件右下角浮动提醒，保留工作台及插件详情页更新控制。

- AgentMail 同 scope 的轮询串行，避免重复提醒与游标回退；clear 后迟到响应不再恢复已清除状态。

## 0.30.4 (2026-11-20)

- 修复 SMTP、IMAP 与微软 OAuth 错误诊断可能回显不透明 Bearer 令牌或 `access_token` / `refresh_token` / `client_secret` 字段的问题；统一脱敏出口，保留可操作错误信息及既有重试行为。
- Redact opaque Bearer tokens and named OAuth credentials in mail diagnostics without changing send or retry behavior.
- 同步共享更新组件 0.2.9，修复取消窗口和失败响应清理，并确保运行中旧协调器在空闲后接管修复。

## 0.30.3 (2026-11-20)

- 升级共享更新组件至 `@stardustlc/dsh-updates@0.2.7`：对话页「有新版本」提醒浮卡支持无交互 15 秒自动收起（悬停、聚焦、查看记录或确认弹窗时自动暂停，安装成功提示 6 秒收起，安装中/失败/需要重启仍保持常驻不隐藏）。
- Upgrade `@stardustlc/dsh-updates` to `0.2.7`: auto-dismiss idle update reminder cards after 15s and silent complete cards after 6s while pausing on hover/focus/notes/dialogs and keeping active, failed, or restart-required cards pinned.

## 0.30.2 (2026-11-20)

- 升级共享更新组件至 `@stardustlc/dsh-updates@0.2.6`：端到端验收修复浮卡与日历按钮重叠、详情页/工作台挂载时瞬时让位及 `package-moved` / 包管理器报错诊断文案，继续保持过期检查自动刷新与 `bundle-in-use` 指导。
- Upgrade `@stardustlc/dsh-updates` to `0.2.6`: E2E-verified fixes for floating Calendar FAB clearance, immediate reminder yield on native detail/workbench mount, and clearer `package-moved` / package-manager error messages, alongside auto-refresh and `bundle-in-use` guidance.

## 0.30.1 (2026-11-20)

- 在备用弹窗中，子菜单优先处理 Escape，避免误关外层表单。
- Let nested controls consume Escape before closing a fallback dialog.
- 设置导航标题遵循邮件界面语言设置。

## 0.30.0 (2026-11-19)

- 修复草稿编辑时弹窗反复重挂载、闪烁和焦点返回收件人的问题；保持控件身份稳定，同时保留宿主迟到、卸载与替换的发现能力。
- 新增独立的 `uiLocale: auto | zh | en`：自动模式跟随宿主，无宿主语言时保留中文兼容默认；回复引用继续由 `replyLocale` 或显式 `locale` 控制，切换界面语言不再改变邮件引用语言。
- Fix draft modal remounts/focus loss and separate workbench language from reply quotation language. Inspired by the locale discussion in PR #57 and #58; broad English-default translations are not included.

## 0.29.0 (2026-11-18)

- **UI v3 全新视觉与交互升级**：13 种高质感浅色预设（新增 `glass` 晴昼琉璃、`eink` 护眼墨水屏、`blueprint` 工程晒图、`risograph` 波普孔版、`win98` 千禧复古、`songhui` 宋韵朱砂、`frutiger` 晴空水晶、`gazette` 铅字晨报），以及 8 套独立的中英双层字体搭配（默认 `arcade` 幼圆等宽，支持 `auto` 风格专属字、`songkai` 中宋+楷书、`fangsong` 工程仿宋、`poster` 重磅画报黑、`retro98` 千禧新宋、`serif` 思源书宋、`modern` 现代思源黑）。
- 统一 48px 单行工作台顶栏、滑动选项卡指示条、可拖拽调节分栏宽度、主题着色微光骨架屏、邮件行悬浮快捷操作栏、`[data-dsh-serif]` 标题排版，以及随主题/字体实时同步的鲸鱼娘信使交互卡片与引导浮层；修复 `EmailSettingsSection` Hook 顺序与 `useId()` 引导选择器转义。
- **UI v3 Upgrade**: add 13 curated light presets (including `glass`, `eink`, `blueprint`, `risograph`, `win98`, `songhui`, `frutiger`, and `gazette`) and 8 independent dual-layer Chinese + Latin font pairings (defaulting to `arcade` YouYuan Mono alongside `auto`, `songkai`, `fangsong`, `poster`, `retro98`, `serif`, and `modern`).
- Unify the 48px single-row header, sliding tab indicator, resizable split panes, theme-tinted shimmer skeletons, row hover quick actions, `[data-dsh-serif]` titles, and live theme/font syncing for Whale-Girl Courier and CoachmarkTour; fix `EmailSettingsSection` hook ordering and `useId()` tour selector escaping.

## 0.28.8 (2026-11-18)

- 升级共享更新组件至 `@stardustlc/dsh-updates@0.2.5`：独立安装插件详情页底栏去重（保留组合包组件委派与对话页热更新卡片），补齐 `bundle-in-use` 组合包占用提示说明，并在检查结果过期或远端版本变更时自动刷新元数据，彻底消除 `check-first` 卡顿。
- Upgrade `@stardustlc/dsh-updates` to `0.2.5`: deduplicate standalone native plugin detail footers while keeping Suite delegation and in-chat reminder cards, surface clear `bundle-in-use` guidance, and automatically refresh expired update checks without `check-first` stalls.

## 0.28.7 (2026-11-18)

- 升级共享更新组件至 `@stardustlc/dsh-updates@0.2.4`：对话页新增一键热更新提醒卡片，自动检查周期缩短至 6 小时，手动热更新后可顺手开启包含兼容功能小版本的空闲自动更新。
- Upgrade `@stardustlc/dsh-updates` to `0.2.4`: add an actionable in-chat hot-update reminder card, 6-hour background update checks, compatible minor+patch idle auto-updates, and a post-update opt-in prompt.

## 0.28.6 (2026-11-18)

- **交互式聚光灯 + 自动转向箭头分步引导（Coachmark Tour）**：顶栏新增 `? 引导` 按钮，首次进入工作台温和引导一次（跳过或完成后写入 `localStorage` 永久不再打扰），支持真实按钮聚光灯高亮、视口边缘自动翻转小箭头、键盘 `←`/`→`/`Esc` 导航与气泡内一键复制对话指令；移除占高度的静态折叠流程说明框。
- **Interactive Spotlight + Directional Arrow Coachmark Tour**: add a header **? Tour** trigger with one-time non-intrusive first-visit onboarding (`localStorage` persisted), live target spotlighting, auto-flipping directional arrows, keyboard `←`/`→`/`Esc` navigation, and inline 1-click prompt copy, replacing the static collapsible workflow box.

## 0.28.5 (2026-11-18)

- 替换内置默认鲸鱼娘信使插画为原创三态表情组（递信 / 摸摸头开心 / 查收新信），工作台右上角新增「信使」召唤按钮，支持摸摸头表情切换与粒子互动、实时查收新信与一键跳转收发邮件。
- Replace the built-in default whale-girl courier artwork with an original 3-expression set (deliver / happy headpat / check mail), add a **Courier** summon toggle in the workbench header, headpat mood reactions & particle bursts, live mail-check polling, and quick jump-to-inbox actions.

## 0.28.4 (2026-11-18)

- 同步 `@stardustlc/dsh-updates` 0.2.3：侧边栏工作台平时默认隐藏底部更新栏（零高度占用），仅在检测到兼容新版本或执行更新时浮现单行精简提示条；完整更新设置与检查入口统一保留在 DSH「插件」详情页底部。
- Sync `@stardustlc/dsh-updates` 0.2.3: keep the sidebar workbench update footer hidden by default when up-to-date, surfacing a single-line compact strip only for actionable updates or active jobs while retaining full controls in native Plugin Details.

## 0.28.3 (2026-11-18)

- 收件箱工作台顶部新增覆盖 8 种语言的可折叠四步邮件协同指引与上下文感知指令按钮（自动携带当前选中邮件或文件夹信息，一键复制汇总待办、起草回复或提炼要点指令），并完善双语人类使用流程说明。
- Add an 8-locale collapsible 4-step mail workflow bar with context-aware 1-click AI prompt chips (scoping to the open message or active folder for triage, polite replies, and action extraction) and refined human workflow docs.

## 0.28.2 (2026-11-18)

- 更新区底部新增克制、无打扰的 GitHub 点赞与问题反馈快捷链接，并完善中英文检索关键词。
- Add subtle, non-intrusive GitHub Star and issue feedback links in the update footer, and expand search keywords.

## 0.28.1 (2026-11-18)

- 同步 `@stardustlc/dsh-updates` 0.2.1：恢复 Suite 整包统一更新（移除独立拆包迁移），保留整包与独立插件的原地热更新与失败自动回滚。
- Sync `@stardustlc/dsh-updates` 0.2.1: restore unified Suite bundle updates (removing standalone conversion) while retaining in-place hot reload and automatic rollback.

## 0.28.0 (2026-11-18)

- 新增五种界面风格切换（`harness` 原生清透、`cream` 米白纸感、`claude` Claude 暖书卷、`pixel8bit` 8-Bit 像素、`mint` 晴空薄荷），跨工作台、Portal 弹窗/菜单与新邮件弹窗实时同步，并在宿主深色模式下采用通透柔和石板灰（`#1f232b` / `#272c36`）。
- 升级按钮按压物理反馈（含 8-Bit 阶梯像素按压）、小按钮 SVG 图标微动效（`refresh`、`plus`/`close`、`send`/`reply`、`trash`、`down`、`star`/`check`、`download`）、邮件行聚光与悬浮过渡、弹窗入场动画及 `prefers-reduced-motion` 无障碍适配。
- 深度适配 DeepSeek Harness `>=0.2.2-rc.3`：按需加载宿主 UI 原语并提供独立兜底、浮层标记 `data-window-drag-exclude`，以及补齐 Cordis 4 `ctx.effect` 热重载/卸载清理。
- Add a 5-preset `[data-dsh-style]` switcher (`harness`, `cream`, `claude`, `pixel8bit`, `mint`) synced across the workbench, portaled dialogs/menus, and new-mail popup, with breathable slate (`#1f232b` / `#272c36`) in host dark mode.
- Add tactile button press physics (including stepped 8-bit press), `data-dsh-icon` micro-animations, mail-row spotlight & hover lift, `@starting-style` transitions, and `prefers-reduced-motion` support.
- Deeply adapt to DeepSeek Harness `>=0.2.2-rc.3` with lazy host UI primitives + standalone fallbacks, `data-window-drag-exclude` on overlays, and Cordis 4 `ctx.effect` HMR/unload cleanup.

## 0.27.4 (2026-11-18)

- 修复「鲸鱼娘递信」新邮件弹窗竖图被裁切的问题：图片区域按原图比例自适应显示，兼容内置竖图与横版皮肤素材，并为弹窗节点提供稳定的 `data-whale` / `data-whale-skin` 属性（#55）。
- Fit new-mail popup artwork to its natural aspect ratio without cropping portrait fallback or landscape skin images, and expose stable `data-whale` / `data-whale-skin` hooks (#55).

## 0.27.3 (2026-11-17)

- 更新区显示的版本号与邮件插件安装包一致。
- Match the version displayed by the update area to the installed email package.

## 0.27.2 (2026-11-17)

- 在工作台单独检查和安装兼容版本。自动安装默认关闭，可为该插件开启空闲时的稳定补丁更新。
- Check and install compatible versions separately from the workbench. Automatic installation is off by default. Enable it for this plugin to apply stable patches while idle.

## 0.27.1 (2026-11-17)

- 在「邮件 → 邮箱账号 → 附件大小上限」可选 20、25、30、35、40 MiB 或自定义值。默认 20 MiB，SMTP 草稿最多 40 MiB，AgentMail 草稿最多 4 MiB（#54）。
- 草稿上传前按原始附件合计核对当前限额，并分块保存附件。上传、发送预览和 SMTP 提交使用同一限额。

## 0.27.0 (2026-11-16)

- 邮件工作台采用 Harness 原生菜单、表单控件和弹窗，跟随宿主主题与语言。桌面显示账号与目录、邮件列表和阅读区三栏，窄屏可在列表与阅读区之间切换。
- 在系统目录与自建 IMAP 目录之间切换，支持批量移入废纸篓和撤销。阅读区默认拦截外链图片，可以切换图文与纯文本、展开已解析的邮件头字段及下载附件。
- 写信和回复在弹窗中打开草稿。编辑时检查禁止收件人规则，支持 HTML、纯文本和安全预览。发送和定时发送均需保存草稿并核对后确认。

## 0.26.1 (2026-11-15)

- 优化 IMAP 收件箱分页，每次只取当前页的信封和附件结构。搜索区分服务端候选数与已核实的匹配，并报告是否还有下一页及回退扫描范围。
- 「回复全部」保留原邮件的收件人与抄送分组，去重并排除自己的邮箱身份。回复草稿与原邮件引用一次保存。
- 阅读内嵌图片时直接读取对应的 MIME 分段，省去临时附件文件。并发下载同名附件时分别保存，避免相互覆盖。

## 0.26.0 (2026-11-14)

- 修复 `email_send` 附件发送：插件读取已校验的文件内容，再交给 SMTP 编码。保留发送确认、附件大小限制及 Nodemailer 的文件和 URL 访问禁用（#52）。
- 修复纯文本与图文切换时复用已释放的内嵌图片地址，避免短暂出现加载失败。

- 邮箱账号设置页的「服务商」下拉新增「自定义服务器（手动填写）」：在账号卡片里直接填 IMAP 收信服务器（主机、端口、SSL/TLS）与 SMTP 发信服务器，适合内网 / 自建邮件服务器；发信主机留空沿用收信主机，端口留空按 993（IMAP）/ 465（SMTP）处理。这类账号在 `accountsYaml` 里不写 `provider`，端点写在账号的 `imap` / `smtp` 段；原有「服务器预设（自定义服务商，高级）」保持不变。

- 新邮件到达事件 `EmailArrivalEvent` 增加 `hasAttachments`：沿用列表阶段的附件标记，消费者可据此过滤，无需额外读取正文或附件（#51）。
- 新邮件订阅按 DSH 配置档保存扫描进度，重启后可补报扫描窗口内的新邮件。停用订阅或更换邮箱时重新建立基线（#53）。

## 0.25.1 (2026-11-14)

- 适配 DSH 0.2.2-rc.3：最低 Harness 版本声明提升至 0.2.2-rc.3，运行时代码未变。
- Support DSH 0.2.2-rc.3: raise the minimum Harness declaration to 0.2.2-rc.3; runtime code is unchanged.

## 0.25.0 (2026-11-11)

- 新增可选的新邮件到达订阅 `emailTasks`：其他插件按 consumer 订阅发件人/主题，只读信封、不下载正文、不创建会话、不自动发送（#44）。首次扫描只建基线，数字 UID 用 UID 水位、字符串 UID 用严格日期水位；UIDVALIDITY、账号或 consumer 配置变化时重建基线，单个邮箱失败不影响其他邮箱。
- 订阅具备并发上限、超时中止与卸载等待：每个 consumer 最多 4 个 handler，超时通过 `signal` abort 并释放并发槽，`status()` 如实报告丢弃数、失败数与超时数。`consumers` 与 `consumerPollSeconds` 进入设置 schema，可在界面读写并 round-trip。
- 工作台界面复用 DSH 官方 locale runtime（`addLanguage` / `register` / `bind`），补齐英语、西班牙语、法语、德语、日语、巴西葡萄牙语、俄语：157 个界面词条与 301 条内联文案全部翻译，宿主已提供的语言不重复注册，卸载时释放字典（#48、#49）。
- 旧宿主没有 locale 服务时保留原有中英行为；不支持的界面语言按英语回退，不再出现 `card.xxx` 这类缺键标识。
- 修复邮件订阅在同一轮投递出错后，下一次扫描把「并发上限丢弃事件」「handler 失败」等错误静默清空的问题。
- 回环地址（`127.0.0.0/8`、`::1`、`localhost`、`*.localhost`）不再继承环境代理：经外部代理 CONNECT 到 `127.0.0.1` 只会打到代理自己的回环，本地中继与测试 fixture 因此无法连接。账号显式填写的 `proxy` 仍然优先。
- 配置与健康检查测试固定「未设置环境密码」的前提，避免本机 `DSH_EMAIL_PASSWORD` 让断言失真。
- 统一 `email_draft` 工具描述为英语，与其余工具一致。

## 0.24.2 (2026-11-10)

- 修复 `email_read` 对纯文本邮件和无安全链接 HTML 仍返回 `rich: undefined` / `href: undefined`，导致宿主 lossless JSON 输出验证失败；IMAP、POP3、AgentMail 统一省略未生成的富文本字段，并将异常日期、附件大小及 UIDVALIDITY 归一化为安全值。
- Add regression coverage for plain-text and unsafe-link read results, including recursive checks for undefined values.

## 0.24.1 (2026-11-10)

- 修复 0.24.0「点开任意邮件即空屏」：`MailContent` 正文工具栏引用了只在 `MailFoldersDialog` 里声明的 `working`/`busy`（#41 误带），渲染期抛 `ReferenceError` 后 React 错误边界把整个 `main` 插槽卸载。回归保护改为对 `lib/client.js` 跑 TypeScript 语义检查，任何未声明标识符（TS2304）都会让测试失败（#46、#47）。
- 修复 Clash/mihomo Fake-IP 同时返回虚拟 IPv6 时外部图片全部被拒：`2001:2::/48`（benchmarking，也是 mihomo 默认 `fake-ip-range6`）与 `fdfe:dcba:9876::/48`（sing-box 标记）现在被识别为占位符，可以回退到加密 DNS；真实 ULA（`fc00::/7`）、私网地址与字面量主机仍然拒绝，DoH 结果继续经过 `validPublicRecords()`（#45、#47）。
- 合并 #47 的两处修复、4 个 Fake-IP 回归用例，并新增客户端 bundle 未声明标识符守卫。

## 0.24.0 (2026-11-08)

- 防止设置页空表单或新增卡片覆盖 `accounts` 映射及继承凭据；旧宿主空表单明确显示配置文件管理的账号，通用设置可保存；当前原生宿主的完整账号卡片继续可编辑，删除最后一个账号时仍清除旧回退（#43）。
- 新增 IMAP 自建文件夹创建、重命名、预览确认清空与空文件夹删除，以及四个独立确认的工具；保护系统目录和父目录。清空锁定已确认 UID、要求 UIDPLUS，账号/UIDVALIDITY 改变和旧确认重放均拒绝，最多 2000 封（#41）。
- 保留 0.23.0 的 HTML、Google OAuth、定时发送与邮件任务；未合入文件夹 PR 中不属于本次范围的旧会话实现。
- Preserve configuration-owned accounts and credentials; add separately confirmed custom IMAP folder management with protected system folders, UID-scoped purge and one-use review. Keep all 0.23.0 features.

## 0.23.0 (2026-11-07)

- HTML 发送、回复与关联草稿：安全表格/内联样式、惰性预览及 MIME 纯文本替代；引用语言支持中/英/法与可读时区日期（#37、#40）。
- 可信回复免审独立可选、默认关闭；按原邮件实际 To/Cc 核对并锁定信封，禁止规则与宿主权限仍生效（#29）。
- 确认后定时发送、取消与持久附件快照；错过时间、账号/规则变化或结果不确定时不自动补发/重试（#39）。
- Gmail 自有 Desktop app 授权码 + PKCE 登录、账号核对、受保护的凭据保存与刷新；保留应用密码配置（#35）。
- 腾讯企业邮箱 exmail IMAP/POP3/SMTP 预设与自定义服务器覆盖（#38）。
- 可选邮件任务：发件人 + 任务口令、工作区别名、原生 DSH 会话与权限、可选最终回复、有限时正则规则及防重复账本（#27）。
- 真实 Google / 企业邮箱尚未实号验收，AgentMail 使用模拟账号；配置步骤与运行边界见 OUTGOING-AUTOMATION 文档。

## 0.22.1 (2026-11-05)

- 兼容 VPN 的 Fake-IP 解析：通过加密 DNS 确认真实公网地址，再固定连接；保留 HTTPS、私网地址、跳转和大小限制。
- 图片失败时显示可理解的原因，中英文提示跟随界面语言；DNS 查询与下载均响应取消和超时。
- Support Fake-IP networks using verified public DNS answers and pinned connections without weakening private-address checks; show localized image failure reasons.

## 0.22.0 (2026-11-05)

- 邮箱工作台新增 IMAP 单封 / 批量移入废纸篓、90 秒明确确认和服务器支持时的 5 分钟一次撤销；核对 UIDVALIDITY，拒绝不安全的全局 EXPUNGE 回退（#34）。
- 图文阅读支持安全结构化段落、表格与内嵌图片；外部 HTTPS 图片默认阻止、逐封选择加载，限制来源与大小，保留纯文本和重试（#36）。
- 回复引用上限由 2,000 扩至 20,000 字，草稿明确显示原邮件关联，保留发送前预览与线程头。
- Add confirmed, scoped IMAP Trash with conditional Undo; inert formatted mail, inline images and per-message remote-image consent; longer quoted replies with preserved threading.


## 0.21.5 (2026-11-04)

- 邮件设置改用 DSH 官方认证连接接口，支持已登录的局域网访问（#33）；旧本地接口的限制保留。
- 账号编辑、OAuth 与新邮件提醒共用新入口；保留请求标记、同源校验、大小限制与不缓存响应。
- Use the official authenticated connection for LAN settings, OAuth and notifications; keep legacy loopback guards, CSRF checks, body limits and no-store responses.

## 0.21.4 (2026-11-04)

- 同步共享界面：嵌入设置时继承宿主底色，输入框跟随主题，空状态保持可读宽度；新版 DSH 可显示插件设置图标。
- Align embedded surfaces, themed inputs, readable empty states and optional native settings icons.
- 合并社区深色界面与连接代理改进，补齐直连选择、代理地址保密和取消清理。
- Integrate community surface/proxy changes with explicit direct routing, secret URL handling and cancellation cleanup.
- 补齐原生宿主的代理配置声明，避免整份账号表单因不可编辑字段而保存失败；说明可信免审的适用范围。
- Declare the proxy field in the native live settings schema so complete account forms persist; clarify trusted-send approval scope.


## 0.21.3 (2026-11-03)

- 邮箱请求失败不再伪装成空文件夹；错误条提供账号/文件夹/列表/正文四类请求的一键重试；分页改用共享 Button。
- Mailbox failures no longer look like empty folders; one retry refetches accounts, folders, list and body; pagination uses the shared Button.
- 同步共享 workbench-ui v1.1：Page 外的 Empty / Dialog / Status 自带样式与 `.dshw` 主题作用域，Status 新增 warn 色调。
- Sync workbench-ui v1.1: Empty / Dialog / Status now carry their own styles and `.dshw` theme scope outside Page, and Status gains a warn tone.

## 0.21.2 (2026-10-30)

- 重整中英文首页：用途、三步流程图、安装入口与操作示例；详细配置与边界集中到完整说明。
- 保留下载统计、独立更新选择、问题反馈和贡献入口；原封面与运行功能保留。
- Refresh bilingual landing pages, workflow artwork, quick starts and reference navigation.


## 0.21.1 (2026-10-30)

- 原生插件列表与详情新增专门生成的鲸鱼娘图标：大头像、独立功能符号、透明留白，适合 30 / 36 px 显示；原封面保留。
- Add purpose-made whale-girl artwork with a distinct function emblem, transparent padding and small-size readability; preserve the original cover.


## 0.21.0 (2026-10-30)

- 新增 POP3 收信账号（[#28](https://github.com/STARDUSTLC666/dsh-email/issues/28)）：原有账号编辑器选择协议与端点，支持连接测试、列表、正文、范围明确的本地搜索和附件下载。
- 工作台更新区随内容滚动到底部；窄屏账号设置改为单列，修复阅读空间被挤占、表单控件过窄和拉伸的问题。
- UIDL 重新定位原信，序号变化不会误读邻近邮件；复用 SMTP 回复 / 转发与草稿预览确认流程。服务器不提供的未读、星标、移动和已发送能力明确说明，不显示无效控件。
- 复用并锁定 MIT 许可的 node-pop3 0.15.3，补齐字节分包、MIME 编码、证书校验、大小限制、期限与取消。自动安装仍默认关闭。
- HTML 正文转换限制为 2 MiB，超限时提示省略并保留附件，不把省略提示当作搜索结果。
- Add opt-in POP3 receiving with stable UIDL identity, bounded local search, attachments and existing SMTP draft confirmation. Protocol limitations and validation scope are documented separately.

[返回简介](README.md) · [使用说明](docs/USAGE.md) · [验证记录](docs/VALIDATION.md)

[历史英文记录](docs/CHANGELOG.en.md)

## 0.20.5 (2026-10-29)

- 补齐中英文使用流程：准备、入口、具体操作与结果核对；新增累计 npm 下载徽章并保留月统计。
- Add practical getting-started workflows and lifetime npm download badges alongside monthly counts.

## 0.20.4 (2026-10-29)

- 同步仓库与 npm 的简明介绍、中英文 README 和反馈入口；本次为文档与包元数据更新。
- Sync npm descriptions and both README guides with the repository, including issue and pull-request links.

## 0.20.3 (2026-10-27)

- 修复分批更新时的新旧更新控件混用：保留原页面、草稿与安装保护，空闲后接管旧控制器，兼容旧入口。

## 0.20.2 (2026-10-27)

- 更新控件移至原有工作台或原生插件详情页底部；更新记录与选项原地展开，移除独立更新菜单与页面。
- 保留原页面操作与草稿，自动安装默认关闭；安装前确认，遇到未保存修改或运行任务时暂停。

## 0.20.1 (2026-10-27)

- Keep this component's own update entry visible when installed transitively through Suite. Confirm whole-Suite update scope before opening its controls.
- Keep automatic installation off by default and preserve independent installation behavior.

## 0.20.0 (2026-10-26)

- Add this plugin’s own update controls and independent preferences. Automatic installation stays off until explicitly enabled.
- Confirm manual installs, preserve local sources and disabled state, pause for tasks or unsaved changes, and use native DSH recovery without forced restarts.
- Require the public DSH 0.2.1-rc.3 update APIs; Suite components remain managed through Suite.

## 0.19.0（2026-10-25）

- 邮件主工作台，账号文件夹、列表与阅读分栏；草稿切页保留输入，发送仍需预览和确认。
- 提供 DSH 原生侧栏入口，保留设置页；统一中英、深浅色、窄屏、键盘焦点与真实空/失败状态。
- 浏览器源码移至 templates/client.js、templates/panels/ 与共享组件，独立构建为 lib/client.js；移除重复的首次引导。
- 官方 DSH 0.2.1-rc.3 Web 逐项实际操作验收，账户模拟和未验收范围见 [工作台说明](docs/WORKBENCH.md)。

## 0.18.1（2026-10-25）

- 修复 #26：IMAP 读信、标记、下载附件、回复和草稿回复统一接受正整数与纯数字字符串 UID，避免列表中的标识在后续操作中报错。
- 仅在 IMAP 传输边界转换标识，AgentMail message_id 保持原样；拒绝负数、小数、科学计数法与超出安全整数范围的输入，并给出账号类型提示。

## 0.18.0（2026-10-21）

- 实现 #24 的 AgentMail US / EU 邮箱地址 + API Key 账号，支持列表、服务端搜索、阅读、附件、状态、发送、回复和新邮件轮询；与 IMAP 数字 UID 分开处理 API 字符串 ID。
- 新增中英文「收发邮件」工作台：切换账号/文件夹、收件箱/已发送、分页搜索、正文、附件下载与已读/星标；回复进入本地草稿，保留原线程，预览后明确确认发送。
- 为 AgentMail 明确发送附件合计 4 MiB、下载 20 MiB 的插件上限；预览前拦截超限，回执只表示服务接受提交，不代表投递成功。沿用禁止收件人和不自动重发规则。
- 在官方 DSH 0.2.1-rc.2 中完成真实浏览器操作与模拟 HTTP / IMAP 协议验收；未使用真实 AgentMail 账号，未验证真实远端投递。见[验收记录](docs/validation/0.18.0.md)。

## 0.17.3（2026-10-21）

- 修复 #25 的搜索兜底窗口问题：服务端无可信命中或 SEARCH 失败时，先按每批 500 封扫描信封，默认最多 5000 封，不受最近 30 封正文窗口限制；信封命中时不下载正文或附件。
- 新增 `headerScanLimit`（最多 20000）与 `headerScanOffset`，返回检索来源、扫描数量、覆盖状态及下一窗口，零命中不再被描述为完整邮箱无匹配。
- 信封与服务端候选均核对接收日期；明确 UID 到达序与发件 Date 头排序不同，正文兜底仍保持原有小窗口。

## 0.17.2（2026-10-20）

- 移动邮件前核对 IMAP 的 MOVE / UIDPLUS 能力；两者均不支持时明确拒绝，不再触发可能清除其他已标记删除邮件的全局 EXPUNGE（#23）。

## 0.17.1（2026-10-18）

- 完成 [#19](https://github.com/STARDUSTLC666/dsh-email/issues/19) 的发信策略说明：全局确认开关关闭时，账号页显示中英文影响范围，明确所有账号的模型发信、回复和转发都不再逐次确认；只读设置不能编辑该开关。
- 区分按账号的可信名单与全局关闭确认，说明禁止名单、宿主权限和草稿手动确认继续生效；增加可信名单和全局关闭确认均保留宿主拒绝结果的回归。
- 修复新版宿主中切换全局设置后，空服务商字段使手填服务器账号报 `provider "" 未知` 的问题；单账号、多账号与 YAML 账号均保留原服务器和凭据。

## 0.17.0（2026-10-17）

- 设置面板顶部新增「首次使用」分步引导：一次只讲一步，支持上一步/下一步/跳过，看完记在本机不再出现。
- 引导内容与该插件的实际用法一致；可在开发者工具里清掉 `dsh-first-run:dsh-email:v1` 重新查看。
## 0.16.3 (2026-10-17)

- 修复未配置邮箱时，服务商示例列表被凭据脱敏器误隐藏的问题；保留真实凭据的原有脱敏规则。
- 增加配置错误经过脱敏后的回归；在官方 DSH 0.2.1-alpha.5 中复测本地草稿、附件、明确确认与本机 SMTP 回执。

## 0.16.2 (2026-10-08)

- Windows 的 OAuth2 access / refresh token 改用当前用户 DPAPI 加密，旧的有效令牌自动原位迁移；不使用明文备份、命令参数或临时明文文件传输令牌。
- 加密不可用、文件损坏、未知格式或解锁失败时保留原文件；通过私有临时文件与原子替换保存，POSIX 更新时也修正文件权限为 0600。
- 复查 [PR #22](https://github.com/STARDUSTLC666/dsh-email/pull/22)：原建议仅导入加密函数，未实现存储变更。本次在 TypeScript 源码中完成实际修复。恢复方法及保护范围见 [使用说明](docs/USAGE.md) 和 [验收记录](docs/validation/0.16.2.md)。

## 0.16.1 (2026-10-08)

- 修复切换会话工作区后相对附件可能读取启动目录同名文件的问题：发信与草稿工具都按当前会话解析路径，绝对路径和无会话调用保持兼容。
- 中英文账号页及模型工具说明区分逐次确认、主动启用的可信规则与禁止规则，提供 Full Access 下使用草稿手动核对的入口；修正配置文档中的禁止规则字段名。

## 0.16.0 (2026-10-05)

- 增加每账号收件人禁止地址与禁止域名；禁止规则优先于可信名单，并在所有发信路径的 SMTP 连接前拦截。草稿预览显示阻止原因并保留可编辑草稿。

## 0.15.3 (2026-10-04)

- 完成 [#21](https://github.com/STARDUSTLC666/dsh-email/issues/21)：邮箱账号页新增「显示新邮件弹窗」开关，自动保存、重启后保留。关闭时隐藏当前卡片并停止自动邮件检查，不影响手动邮件工具。
- 重新开启建立新基线，不补弹关闭期间的旧邮件；跨页面保存的开关在下一次本地设置刷新时生效。关闭或卸载后，迟到的网络响应不能重新显示弹窗。
- 验收范围见 [0.15.3 通知开关检查](docs/validation/0.15.3.md)。

## 0.15.2 (2026-10-03)

- 修复语言切换后设置菜单滞后一轮；英文草稿、账号、发送失败引导不再回退中文，保留结果不明时禁止盲目重发的提示。
- 验收范围见 [中英文界面检查](docs/validation-language-2026-10-03.md)。

## 0.15.1 (2026-10-03)

- 修复 email_draft 使用宿主不支持的 JSON Schema maxItems，导致邮件工具注册失败的问题。附件最多 10 个的限制仍在执行前校验，并在工具说明中显示。
- 增加所有邮件工具的 schema 兼容回归和 11 个附件提前拒绝回归；实际使用官方 Harness 0.2.1-alpha.1 检查注册、输出和 PTC 工具声明。

## 0.15.0 (2026-10-03)

- 新增 email_draft 和本地草稿工作台，支持编辑 To/Cc、发件账号、正文、附件上传与预览下载，再明确确认发送。
- 发送使用已预览的附件字节；草稿版本冲突、账号或规则变化、重复确认均被拦截。结果不明时先核对邮箱，不自动重发；回执列明接受与拒绝的地址。
- 新增按账号保存的可信地址/域名规则和匹配预览。全部 To/Cc 匹配且主动启用后才跳过 email_send 的插件确认；回复、宿主权限和草稿手动确认保留。
- 关闭设置可恢复当前会话中未保存的编辑；修复窄屏侧栏挤压和自定义服务器账号被误标为未完成。
- 验证范围详见 [0.15.0 验收](docs/validation/0.15.0.md)。

## 0.14.7 (2026-10-02)

- Fix account cards displaying preset endpoints instead of explicitly configured servers; refresh the summary after saves and provider changes without persisting projections.
- Upgrade ImapFlow, Mailparser, Nodemailer and the transitive IP address parser; use Nodemailer's bundled types.
- Handle missing IMAP messages, empty searches and missing attachment streams with explicit recovery errors.
- Add regression coverage for endpoint display and empty IMAP responses. Windows: 304 tests; production dependency audit: 0 findings.

## 0.14.6 (2026-10-02)

- 完成 [PR #18](https://github.com/STARDUSTLC666/dsh-email/pull/18) 的兼容合并：未修改的表单端点不再产出空对象，避免旧设置和不完整草稿覆盖配置文件里手动填写的 IMAP/SMTP 服务器。
- 保留 0.14.2 的共享端点归一化规则：Outlook 使用 587/STARTTLS；不含占位 host 的显式 465/TLS 设置、已修改的端口组合和新版 Harness 配置保持有效。
- 新增旧设置运行时和不完整草稿的服务器保留回归，感谢 SenkjM 提供修复方向。
- Windows / Node 24.16.0 下 297 项邮件测试通过；两项新增回归在修复前失败、修复后通过。未进行真实邮箱授权或 SMTP 投递验收。

## 0.14.5 (2026-10-01)

- 修复 [#20](https://github.com/STARDUSTLC666/dsh-email/issues/20)：具名账号的服务商预设不再被顶层共享服务器遮蔽；Gmail 不再因继承 Outlook 端点被误判为 OAuth2。保留账号显式端点、传输超时和旧单账号继承规则。
- 账号映射转换为卡片时沿用相同端点规则；新版设置服务保存卡片时排除表单派生的共享 imap/smtp，避免修改 Outlook 后改变其他账号的连接。
- 连接失败显示账号、实际 IMAP 主机与端口；密码赋值及服务端回显的已知密码会脱敏，短密码不会破坏普通错误文字。
- 修复顶层 senderName / authUser / authPassword 未传入单账号解析的问题。
- 空地址卡片点击测试时先提示填写邮箱地址，不再测试隐藏表单中的旧凭据；保存后及时更新 Outlook 内置应用 ID 和独立登录密码的提示。
- Windows 下新增十项行为回归，整套邮件 295 项通过；官方 Harness 0.2.0-rc.2 源码构建及 18 插件同载检查通过。原生桌面已实测新增卡片、服务商切换、自动保存与删除；最后的字段提示修正有组件行为回归，尚未再次实机操作。未验证真实邮箱登录、OAuth2 授权或发信成功。

## 0.14.4 (2026-09-29)

- 修复：SMTP 发送改为**每次发送独占连接**，取消（AbortSignal）时只销毁本次连接的 socket 并立即拒绝，不再影响同账号的其它发送，也不会在取消后仍把邮件发出去。
- 修复：OAuth2 令牌刷新与取消的竞态——取消后即使令牌刷新成功也不再继续发送。
- 测试：修正 TLS fixture 的两处握手缺陷（STARTTLS 明文阶段未发送 220；取消用例把 greeting 压住导致走不到 TLS 升级），TLS 与取消回归现可稳定通过（285 项）。

## 0.14.3 (2026-09-28)

- 兼容验证更新到 Harness 0.2.0-rc.1：282 项邮件测试与 18 插件共同加载检查通过。
- 运行时代码未变；同步中英文兼容性声明。

## 0.14.2 (2026-09-28)

- 修复 [#17](https://github.com/STARDUSTLC666/dsh-email/issues/17)：空主机配合未修改的表单默认端口/TLS 不再覆盖服务商预设；Outlook 恢复 587/STARTTLS。旧设置转换和 Harness 0.1.7 已迁移配置共用归一化规则，保留自定义主机、非默认组合和不含占位 host 的显式端口覆盖。
- 感谢 [SenkjM 的 PR #18](https://github.com/STARDUSTLC666/dsh-email/pull/18) 提供复现与修复方向。本次补齐新版运行时路径并避免误删明确的端口设置；282 项邮件测试通过。配置和界面验证不代表真实 SMTP 投递已验证。

## 0.14.1 (2026-09-27)

- 未补全的账号和服务器预设会显示未保存提示；避免草稿丢失和错误的“已保存”状态。测试连接只校验所选账号，错误直接指向设置页中的对应字段。

## 0.14.0 (2026-09-23)

- 适配 Harness 0.1.7 设置接口；自动导入旧版邮箱设置，旧账号直接显示为可编辑卡片。编辑即时保存，刷新后保留；保留高级参数与已有密码，清空账号后不再重新出现。

## 0.13.2 (2026-09-21)

- 同名附件优先按真实 MIME 分段编号下载；旧解析元数据按一对一匹配，避免多个序号都取到第一个同名文件。保留正文分段下载和附件索引缓存，新增文件字节级回归，268 项测试通过。

## 0.13.1 (2026-09-19)

- **新增**：内置一份公共客户端注册（`15dcd5aa-…`，贡献者 [gurio-wine](https://github.com/gurio-wine) 在 [PR #13](https://github.com/STARDUSTLC666/dsh-email/pull/13) 注册，并授权本项目内置使用，特此致谢）——Outlook / Exchange Online 的 OAuth2 登录**开箱即用**，不再需要每个用户自己注册应用。设置页卡片会显示当前生效的应用 ID：留空即用内置的社区应用，填入自己的 `clientId` 即覆盖（账号级仍可覆盖顶层简写）。**文档**：README 说明内置应用来自谁、代价是什么、如何换成自己的；并说明 token 与签发它的应用 ID 绑定，将来替换内置注册需要这些账号重新登录一次。测试 262 → 264 项。

## 0.13.0 (2026-09-19)

- **修复**：①长正文截断会把整段正文丢成空（无断点时硬切，保留正文）；②`email_watch` / 网页弹窗的游标会永久漏报一次超过 `limit` 条的新邮件（改为最旧优先分批、游标只推进到实际返回那批）；③附件索引缓存未绑定 UIDVALIDITY，服务器重编号后可能按旧索引写出错误附件（缓存键并入 uidValidity）。**性能**：10 个工具声明 `timeoutMs`（search/watch 120s，其余 60s）；watch/弹窗轮询只 FETCH 本轮要报的条数（此前每轮最多 FETCH 100 封未读信封）；读信与正文搜索只下载 text/* 分段，不再把整封（含附件）拉下来。**口径**：搜索回退路径明确标注为扫描口径（「本页 N 条（仅扫描最近 X 封）」，不再冒充全文件夹匹配数）。**行为变化**：`email_read` 的 `attachments` 只列可下载的 `disposition=attachment`（内嵌图片不再列出）；回退扫描改为逐封下载文本分段（省流量、往返略增）。测试 237 → 262 项。

## 0.12.0 (2026-09-18)

- **新增发送别名**（`senderName` / `authUser` / `authPassword`）：`user` 只作为发件地址与信箱身份，登录名与登录密码可以另填——Gmail / Workspace 的别名发信、以及「登录账号 ≠ From 地址」的 SMTP 中继不再被 `535 Username and Password not accepted` 拒绝，From 也能带显示名。设置页账号卡片新增「发件显示名 / 登录账号 / 登录账号的密码」三栏（与授权码同一套三态：留空保留已存值、清空即删除）。**新增** `email_search` 的 `offset`，命中多于一页时可翻页。**修复与优化**：文件夹 UIDVALIDITY 变化时重建 `email_watch` / 弹窗的增量基线（不再把重编号后的整箱当成新邮件）；搜索的命中复核与结果列表合并为一次 FETCH；`email_attachment` 复用 `email_read` 已解析的 MIME 索引，不再把整封邮件（含附件）重下一遍；`email_folders` 结果缓存 60 秒；网页端新邮件弹窗在标签页不可见时暂停轮询、失败指数退避、皮肤快照降频。**工程**：CI 增加「`lib/` 与 `src/` 不允许漂移」和客户端 bundle 语法检查。测试 237 → 252 项。发送别名的方向来自 [@TianLanDaoRen](https://github.com/TianLanDaoRen) 的 [PR #8](https://github.com/STARDUSTLC666/dsh-email/pull/8)（本实现按 0.11.0 之后的代码重写）。

## 0.11.0 (2026-09-18)

- 合入 gurio-wine 的设置页四连（[PR #11](https://github.com/STARDUSTLC666/dsh-email/pull/11)–[#14](https://github.com/STARDUSTLC666/dsh-email/pull/14)），并在评审后修掉其中若干问题。**新增**：①多账号卡片编辑器（增删改 / 改名 / 设默认 / 按账号单独测试连接，编辑即保存，不再需要点「保存并应用」）与服务器预设管理（`serverPresets`，自定义服务商端点，不含凭证）；②Outlook / Exchange Online 的 OAuth2 设备码登录（IMAP 与 SMTP 双端，access token 自动刷新，密码认证账号完全不受影响）；③设置面板文案中英双语，跟随宿主 Settings → General 的语言实时切换；④账号可显式钉住 `authKind`（自动 / oauth2 / password），给仍能用应用密码连 Exchange Online 的混合或本地租户留退路。**评审修复**：SMTP 的 OAuth2 认证形状原本一封也发不出去（nodemailer 的 `XOAuth2` 只读 `accessToken`、从不读 `pass`，实测报 `EAUTH`）；保存面板不再无条件抹掉账号手写的 imap/smtp 端点（运行时解析以账号自己的值优先，原行为会把自建服务器账号静默改指预设，无 provider 的账号则直接失去连接信息）；改名保留授权码与高级键，且不允许顶掉同名账号；设置路由增加 Host / Origin / Content-Type 同源校验（此前任意网页都能跨源改设置，DNS rebinding 还能读走含明文授权码的快照）；响应不再回显解析后的账号映射（那是一份含明文密码、前端从不读取的副本）；服务器原始报错经凭据脱敏后才展示（IMAP/SMTP 会回显被拒的认证串，其中含 access token）；删除账号即清理其 token，未提交的保存不清；版本冲突自动重基，而不是拿旧 revision 反复重试。**不内置任何第三方 OAuth2 应用注册**：OAuth2 账号需自带 `clientId`，见下文「Outlook OAuth2」。测试 81 → 237 项。**修复 `email_search`**：QQ 这类服务器会对任意关键词返回同一批无关 UID，现在服务器命中会先用 envelope 复核（subject/from/to/cc），核实不到就回退本地正文扫描，不会再出现「不存在的关键词也匹配 40 条」（[#15](https://github.com/STARDUSTLC666/dsh-email/issues/15)）。

## 0.10.8 (2026-09-16)

- 合入 GUODnuli 的 [PR #9](https://github.com/STARDUSTLC666/dsh-email/pull/9)，将设置页及新邮件弹窗的文字、边框引用改为官方主题变量，修复深色主题文字不可读；复验官方 Harness 0.1.5-rc.2 和 0.1.6-alpha.1。

## 0.10.7 (2026-09-12)

- 复验官方 Harness 0.1.5-rc.1，更新整套同载与真实服务验证记录；运行时代码未变。

## 0.10.6 (2026-09-10)

- 修复单账号设置页授权码留空时，空字符串遮蔽 `DSH_EMAIL_PASSWORD`，导致“测试连接”和保存后工具调用报未配置的问题；显式密码仍优先，多账号不会借用该环境变量。更新设置页工具数量、多账号说明，并补充真实 QQ 邮箱验证结果。

## 0.10.5 (2026-09-08)

- 补充官方 Harness 0.1.3-alpha.2 的安装、工具注册及 Web 设置接口验证，更新 Node 版本要求，明确 `email_health` 只检查配置；运行时代码与 0.10.4 相同。

## 0.10.4 (2026-09-07)

- 将 `mailparser` 最低版本提升到 `3.9.22` 并更新锁文件，使用 `html-to-text 10.0.1 → deepmerge-ts 8.0.2` 的修复链处理 [CVE-2026-40345](https://github.com/RebeccaStevens/deepmerge-ts/security/advisories/GHSA-ggr8-5vv4-36mx)。不依赖插件作为下游依赖安装时不生效的根级 `pnpm.overrides`；新增真实依赖链与 HTML 邮件解析回归测试。依赖告警不等于已证实邮件输入可触发该漏洞。

## 0.10.1 (2026-09-01)

- 补发制品——已发布的 0.10.0 打包时只含 `email_mark`，本版同时包含 `email_mark` 与 `email_reply`，代码与 0.10.0 的 main 一致。

## 0.10.0 (2026-09-01)

- 新增 `email_mark`（已读/未读/星标/移动文件夹，补齐收发闭环的整理侧）与 `email_reply`（回复/回复全部/转发，自动线程头+引文，走发信审批门）；连接池按读/写模式分别管理邮箱打开状态。

## 0.9.1 (2026-09-01)

- 修复设置页空主机遮蔽 provider 预设（#3/#6）；IMAP 连接超时不再杀死整个 DSH 进程（#4）；暗色模式输入控件可见（#2）；密码栏提示环境变量 `DSH_EMAIL_PASSWORD` 免明文方案（#5）。

## 0.9.0 (2026-08-31)

- 新增 `email_watch` 增量新邮件检查工具（游标式，适合定时提醒）；Web 端新增「鲸鱼娘递信」新邮件弹窗（本地皮肤素材运行时读取 + 内置回退图）。

## 0.8.2 (2026-08-31)

- `since` / `until` 参数描述与其余参数统一为英文，方便多语言 agent 理解。

## 0.8.0/0.8.1

- `email_list` / `email_search` 新增 `since` / `until` 日期范围过滤；新增 `email_health` 账号配置自检；适配 harness 0.1.2（清理已删除的客户端注入声明）。

## 0.6.2

- 服务器端搜索补齐 `cc`，搜索范围真正覆盖主题 / 发件人 / 收件人 / 抄送；正文回退扫描也匹配 `to` / `cc`，单封解析失败不中断整批；列表强制 UID 降序「最新在前」；`email_send` 附件参数严格校验。

## 更早的改动

完整历史可查阅 [GitHub 提交记录](https://github.com/STARDUSTLC666/dsh-email/commits/main)。
