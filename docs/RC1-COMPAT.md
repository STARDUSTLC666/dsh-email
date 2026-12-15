# dsh-email 发信流程兼容说明

以下 1.3.x 版本号来自 [#78 贡献分支](https://github.com/STARDUSTLC666/dsh-email/pull/78) 的测试记录。

本版本汇总统一收发链路、网络与文件策略、随包邮件技能，以及 1.3.0–1.3.5 的 Microsoft Graph 发信和回执修复。保留原六标签工作台、主题和字体，并合入上游 1.1.4 的功能。

## 运行要求

- Node：`^22.19.0 || >=24.0.0`；DSH：`>=0.2.2-rc.1`。新版宿主 UI 原语仍为可选依赖。
- 默认发信保持 SMTP。Graph 仅用于选择 Microsoft OAuth2 的 Outlook 账号，收信沿用独立 IMAP 登录。
- Graph 使用用户自己的应用 ID、设备码授权和独立令牌文件，共用上游 OAuth 存储保护：Windows DPAPI；POSIX 可选文件密钥 AES-256-GCM，未配置时为权限 0600 的本地明文。
- 保留上游 `email_read(markRead: false)`，后台读取可保持未读状态。
- 已加载的服务端模块在升级后需要完整重启宿主；仅刷新页面只会更新客户端。

## 身份与提交语义

微软登录地址与 Outlook 邮箱不同时，可显式填写 `graphLoginUser`。它只用于 Graph 身份核对，`user` 仍为 Outlook 发件与收件地址。地址或应用 ID 变化后重新授权，旧审批失效；未设置此字段的旧账号保持原请求去重身份。

Graph 202 回执使用空 Message-ID、空 accepted/rejected，目标地址和有界追踪字段记录于 `submission`。正常状态显示「已提交至 Microsoft Graph」，详情默认折叠；该响应不构成投递确认。历史 Graph 回执保持相同解释，uncertain 不自动重发，POST 不重试也不回退 SMTP。

## 接口和数据

邮件工具、草稿、定时和邮件任务共用认证 broker、一次性许可、完整 To/Cc/Bcc 规则、冻结附件和持久 requestId。直接调用旧底层发送方法会返回 AUTHORIZATION_REQUIRED。使用旧内部方法的第三方代码应接入公开工具或认证发送入口。

新增的网络、文件根目录、账号能力、发信策略和 Graph 字段为可选配置。下载路径更严格，调用者需要选择允许的目录；发信确认与只收信模式持续生效。缺少可选 skills 服务时，邮件工具保持可用。

## 验证边界

历史实机结果与本次上游集成结果分别记录在 [验收记录](RC1-TEST-REPORT.md)。一次 Outlook Graph 到 QQ、Gmail 的双收件人对照已确认收件；历史未收件请求的根因仍未定案。本次集成包的 GUI、跨平台与宿主 ENTRY/FLOW 验收需要单独列明，不以模拟 HTTP 或单元测试替代。

见 [安装与回滚](RC1-INSTALL.md) 和 [Graph 配置](GRAPH-1.3.0.md)。
