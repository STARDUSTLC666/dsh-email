# Microsoft Graph 发信（1.3.5）

Outlook 账号可选择 Microsoft Graph 发信。默认仍为 SMTP；收信继续使用现有 IMAP 登录，Graph 授权单独保存。

## 1.3.5 正常提交提示

正常提交显示中性提示「已提交至 Microsoft Graph」，不再显示黄色排障告警或重复请求编号。默认折叠的「提交详情」保留响应状态、目标地址、请求编号及 UTC 时间，需要排查时再展开。工具与邮件任务采用相同的简洁状态；真实失败与未确定结果仍保留对应提示。

2026-12-12 的一次双收件人对照已在 QQ 和 Gmail 两端确认收到，证明该次 Graph 外部投递成功。历史未收件请求的具体原因没有服务端证据，升级不会将其改为已送达，也不会重新发送。

## 1.3.4 提交与投递诊断

202 仅表示 Graph 受理了请求；它没有返回逐收件人接受结果，也没有确认投递。新回执的 accepted / rejected 数组留空，提交目标保存在 submission.recipients。1.3.4 以「投递待核实」提示该限制；1.3.5 精简常驻文案并将限制说明放入提交详情，旧回执也采用相同呈现。同一请求仍保持已提交终态，避免重复发送。

回执保存微软响应中的 request-id、client-request-id 和 UTC 日期（如返回且格式有效）。这些编号用于向微软追查 API 请求，本身不是投递证明。旧版已丢弃的响应头无法从本地回执补回。不要复制令牌或完整身份响应。

202 后未收到时，核对发件人、收件人、已发送副本、发件箱及退信（包括发件方垃圾箱）。个人 Outlook 不具备企业租户的 Message Trace 界面。可用另行确认的新草稿与 Outlook 网页端做同收件人的对照，并分别保留主题、UTC 时间及已发送邮件的 Message-ID；不要重复执行原请求。

截至 2026-12-11，微软 Q&A 出现个人 Outlook 通过 Graph 返回 202、生成 Sent Items 但未投递的报告，包括没有退信的案例。这是用户报告，尚无公开官方根因确认；本插件的诊断修复不等同于修好微软的后续投递。参见 [静默未投递报告](https://learn.microsoft.com/en-us/answers/questions/6091304/graph-sendmail-returns-202-but-some-messages-are-n) 和 [同期故障汇总](https://learn.microsoft.com/answers/a/13086813)。

## 1.3.3 外部邮箱注册的微软账号

用 QQ、Gmail 等地址注册微软账号时，Graph 的 mail 和 userPrincipalName 可能返回登录地址。账号卡片上方「邮箱地址」继续填写实际 Outlook 收发地址，在 Microsoft Graph 区域的「微软登录邮箱（可选）」填写微软返回的登录地址。配置键为 graphLoginUser；留空表示登录地址与邮箱地址相同。

插件用明确填写的登录地址核对 /me 身份，不会将该地址用作发件地址或 IMAP 登录地址。发件地址仍取账号邮箱，由微软邮件服务校验该登录身份是否获准使用此发件地址。身份匹配仅代表登录身份已确认，实际发件权限通过经用户确认的发送验证。

修改登录地址、邮箱或客户端 ID 后须重新授权；原 IMAP 登录独立保留。不必更改微软账号的主别名。

## 1.3.2 身份诊断

Graph 校验失败会在授权面板列出卡片预期邮箱、Graph 的 `mail` 与 `userPrincipalName`，并标明缺失或空值。字段缺失与地址未匹配分别提示，地址未匹配不直接等同于登录了其他账号。1.3.2 保留了原匹配规则；1.3.3 可通过微软登录邮箱明确指定身份，失败授权仍不保存。

安装后完全退出并重新启动 DSH，在 Outlook 卡片点击「授权 Graph 发信」完成一次授权。如果仍有错误，保留面板的身份字段对照供排查；无需复制令牌或完整响应。诊断字段有长度限制并经过凭据脱敏。

## 1.3.1 修复

微软设备码页面 `https://login.microsoft.com/device` 可正常显示。Graph 授权和 IMAP / SMTP 登录分别呈现；Graph 失败时仍可使用原 SMTP 登录或切回 SMTP。改用密码认证会同时切回 SMTP。历史认证失败保留诊断，下一次经确认的新请求可重新尝试，不自动重发原 uncertain 请求。

## 配置

1. 在自己的 Microsoft Entra 应用注册中支持目标账号类型，并启用公共客户端流。个人 Outlook 邮箱请选择支持个人 Microsoft 账号的注册类型。
2. 为 Microsoft Graph 添加 **User.Read** 与 **Mail.Send** 委托权限。设备码流程还请求 offline_access，以便刷新登录。
3. 在 DSH 的邮件账号卡片填写自己的客户端 ID，将「Outlook 发信通道」选为 Microsoft Graph。配置键为 `sendTransport: graph`。
4. 用外部邮箱注册微软账号时，先填写「微软登录邮箱（可选）」。点击「授权 Graph 发信」，在微软页面输入设备码并登录该微软账号。插件核对登录身份后保存令牌；应用 ID、邮箱或登录邮箱改变后须重新授权。
5. 新建测试草稿，核对收件人、正文及附件后确认发送。原 uncertain 草稿保持待核对，升级不会自动重发。

Graph 登录使用独立的 `graph-oauth2-tokens.json`；Windows 沿用 DPAPI 加密，POSIX 沿用上游可选文件密钥保护，未配置时使用权限 0600 的本地明文。内置离线迁移 CLI 只处理原 OAuth 文件，已有 Graph 明文存储的迁移仍需单独安排；启用密钥前保留备份并核对该限制。原收信令牌保持独立。设备码轮询遵循服务器间隔与 slow_down；并发请求共享同一轮询或刷新操作。

## 行为与限制

- JSON 邮件支持 To/Cc/Bcc、HTML 和审阅时冻结的附件字节。线程回复用 MIME 保留 References/In-Reply-To；带 Bcc 的线程邮件返回 GRAPH_THREAD_BCC_UNSUPPORTED。
- 单个附件须小于 3 MiB；完整编码请求须不超过 4 MiB 减 64 KiB。较大内容在提交前返回 GRAPH_MESSAGE_TOO_LARGE。此版没有大附件上传会话。
- 202 Accepted 表示已受理；Message-ID 留空，回执带 submission.transport=graph 和 status=202。实际处理和收件结果仍待邮箱核对。
- 明确的 401、403、429 等 4xx 返回失败；408、5xx、断网或请求中断保留 uncertain。同一 requestId 读取已有账本结果；发送 POST 不自动重试、不转 SMTP。
- 连接测试验证 IMAP 收信。Graph 卡片显示独立授权状态；首次实际发信通过草稿确认验证。
- 原 saveSent 是 SMTP 的 IMAP 副本选项。Graph 由微软保存 Sent Items，不再追加 IMAP 副本。
- 账号、策略、审批与附件快照沿用同一协调器。等待令牌刷新后，提交前再次核对当前许可。

## 升级与回滚

安装 1.3.5 tarball 后完全退出并重新启动同一 desktop profile，再刷新原 GUI。原有账号默认仍选 SMTP，按上述步骤为 Outlook 启用 Graph。

回滚可重新安装保留的 1.2.0 包，并恢复安装前的 profile 依赖备份。保留升级后的邮件数据副本；1.2.0 未验证读取 Graph 202 账本字段，勿让旧版覆盖唯一数据。

## 依据

Microsoft Graph [sendMail 文档](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) 说明 JSON/MIME、Mail.Send 权限，以及 202 只表示受理。实现验证使用本地夹具，不代表真实微软账号已完成授权或外部邮件已送达。
