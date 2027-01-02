# Microsoft 365 Exchange Online (Graph)

## 中文配置

1. 在「邮件 → 添加邮箱账号」选择「Microsoft 365（Graph）」。仅适用于微软国际公有云的工作或学校邮箱。已有 Outlook IMAP/SMTP 账号可以继续使用。单位自建服务器请查看 [EWS 设置](EXCHANGE.md)。
2. 使用单位批准的 Microsoft Entra 公共桌面应用，登记移动和桌面应用重定向地址 `http://localhost`。填写邮箱及应用程序客户端 ID，通过浏览器登录微软。无需填写密码或客户端机密。
3. 首次保持只读，测试连接、列表、读信与小附件。需移动、标记或发送新邮件时，勾选读写和发信选项并重新登录。只在测试邮箱中确认提交，并以实际收件为准。
4. 当前不支持会话内回复、后台监听、共享邮箱、大附件或内嵌图片。仅搜索最近 100 封的邮件头。HTTP 202 表示已受理，结果不明确时请先核对已发送邮件。

MSAL Node 负责授权码交换与令牌刷新，现有的加密存储和账号绑定保持不变。Microsoft Graph SDK 通过 DSH 的网络策略发出请求，写操作不会自动重放。真实企业租户尚待验证。欢迎在 [#73](https://github.com/STARDUSTLC666/dsh-email/issues/73) 反馈邮箱类型、版本、操作步骤和脱敏错误码。请勿公开邮箱、令牌、内部地址、日志或邮件内容。

## English setup

In Settings / Email, choose Microsoft 365 (Graph) for a work or school mailbox in the Microsoft public cloud. Legacy Outlook IMAP/SMTP is unchanged, and self-hosted EWS is a separate provider in this package.

Use an organization-approved Microsoft Entra public desktop application with the Mobile and desktop applications redirect URI http://localhost. Enter its Application (client) ID and your Exchange Online mailbox address. Do not enter a password or app secret.

Read-only sign-in requests User.Read, Mail.Read and the OpenID scopes openid, profile and offline_access. Enable sending and modifying mail explicitly and sign in again for Mail.ReadWrite and Mail.Send. The mailbox address and Inbox are verified before credentials are stored.

This provider supports listing, reading, small attachments, recent-header search (up to 100 messages), marking, moving and new outgoing mail. New mail uses the same send approval and account policy as Outlook, with a 1 MiB limit for outgoing attachments. HTTP 202 confirms submission only. Check Sent Items before retrying an unconfirmed submit. Threaded replies, watch, folder mutations, shared mailboxes, sovereign clouds, large attachments and inline images are not supported.

No real Exchange Online mailbox has been tested. Please use an authorized test mailbox and share [feedback in #73](https://github.com/STARDUSTLC666/dsh-email/issues/73). Include versions, steps and redacted error codes only.

### Optional encrypted storage on POSIX

Graph stores each identity and permission level separately under DSH_HOME/data/dsh-email/graph-oauth. Follow the [offline storage instructions](USAGE.en.md) for provisioning, backup and recovery. With DSH stopped, append a single Graph filename (64 lowercase hex digits and .json, not a path) to the migration or rotation command for each Graph file. The command without a filename targets only the shared IMAP OAuth store. Keep the original keys until every file has been verified. Windows retains current-user DPAPI.
