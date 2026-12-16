# dsh-email 安装与回滚

安装前停止目标 profile，并保留其 package.json、pnpm-lock.yaml、插件旧版本和邮件数据目录。数据备份含授权信息，应保留在本机受保护位置。

## 安装正式版

将 `PROFILE` 换成目标配置名，例如 `web` 或 `desktop`。

```bash
dsh plugin --profile PROFILE add dsh-email@1.3.7
```

## 从源码构建与安装

在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
npm run build
npm test
npm pack
# 将 PROFILE 和路径换成测试配置名及 npm pack 输出的实际路径
dsh plugin --profile PROFILE add /absolute/path/dsh-email-VERSION.tgz
```

安装完成后完整退出并重启同一 profile，再刷新原 GUI。无需新增服务器或修改系统代理。若版本尚未由上游发布，请使用经核验的本地 tarball，勿假设 npm 已存在该版本。

## SMTP 与 Graph

IMAP / SMTP 登录保持独立。默认选择 SMTP；切换密码 / 应用密码认证时同步回到 SMTP。Graph 登录错误保留可读诊断，不永久锁住以后新建并确认的请求。

1. Outlook 账号填自己的 Microsoft Entra 客户端 ID，将「Outlook 发信通道」切为 Microsoft Graph。
2. 如使用 QQ、Gmail 等外部地址登录微软，在「微软登录邮箱」填写该地址，账号邮箱仍填 Outlook 收发地址。
3. 为应用启用公共客户端流以及 User.Read / Mail.Send 委托权限，点击「授权 Graph 发信」，在微软页面完成设备码授权。
4. IMAP 收信保持自己的登录；通过新草稿预览与明确确认执行发送。
5. 202 仅表示提交已受理；收件端回查用于确认实际投递。uncertain 原请求先核对，不自动重发。

附件单个小于 3 MiB，编码请求小于 4 MiB 减 64 KiB；带 Bcc 的线程 MIME 发送会被阻止。详见 [Graph 配置](GRAPH-1.3.0.md)。

## POSIX OAuth 存储

保留上游 1.1.4 的 `DSH_EMAIL_TOKEN_KEY_FILE`、离线迁移及密钥轮换流程。启用密钥前先停服并按 [使用说明](USAGE.md) 显式迁移旧文件。内置迁移 CLI 仅处理 oauth2-tokens.json；Graph 使用独立文件，已有 Graph 明文存储在启用密钥前还需单独规划迁移或重新授权，当前 CLI 未覆盖该文件。Windows 继续采用当前用户 DPAPI。请勿在 PR 或排错日志中上传密钥与令牌。

## 安装后核验

核对安装包版本和来源、六个工作台标签、原主题字体、两个随包邮件技能，以及 Outlook 发信通道和独立授权按钮。逐账号核对网络继承、允许目录、只收信模式与发信审批。测试连接只能确认连接成功。

## 回滚

停止 profile，保留升级后的数据副本，再安装升级前的插件 tarball，并恢复匹配的依赖清单、锁文件和数据备份后重启。旧版对新增 Graph 回执和账本字段的兼容性尚未完整验证，避免让旧版直接修改唯一的新数据。POSIX 加密文件应保留配套密钥，不以删除密钥作为回滚方法。

## 排错

- GRAPH_LOGIN_REQUIRED / GRAPH_RELOGIN_REQUIRED：从 Outlook 卡片单独授权 Graph。
- GRAPH_IDENTITY_INCOMPLETE / GRAPH_IDENTITY_UNCONFIRMED：核对界面期望地址及脱敏身份字段；必要时设置微软登录邮箱。
- GRAPH_PERMISSION_DENIED：核对委托权限和微软账号的发件权限。
- GRAPH_MESSAGE_TOO_LARGE：缩小单个附件和编码后的请求。
- uncertain：保留原 requestId 和草稿，先核对邮箱，再人工处理。
