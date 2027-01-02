# dsh-email 验证记录

[1.2.0 / 公司自建 Exchange（EWS）](validation/1.2.0-exchange-ews.md)：NTLMv2 规范向量、模拟 EWS 服务器上的收发与失败路径；尚未连接真实 Exchange。

[1.1.1 / DSH 0.2.2-rc.1 兼容验收](validation/1.1.1-rc1-compat.md)：安装要求、宿主界面降级、测试与验收边界。

[未发布 / 通讯录 SQLite 存储与拼音检索](validation/unreleased-contacts-sqlite.md)：主机型、旧通讯录迁移与损坏文件行为，620 项离线测试。

[0.22.0 / 图文、回复与废纸篓](validation-2026-11-05-mailbox.md)：三版官方宿主、六组浏览器操作、受控 IMAP/SMTP 与真实账号边界。

[2026-10-26：IMAP 数字字符串 UID 与 AgentMail ID 的入口回归](validation-2026-10-26.md)。运行时代码与 0.19.0 版本保持不变。

[0.18.0 AgentMail 与收发邮件工作台验收](validation/0.18.0.md)。

[0.17.1 发信策略与设置保存验收](validation/0.17.1.md)。

[0.16.3 · DSH 0.2.1-alpha.5 浏览器操作验收](validation/0.16.3.md)。

[0.16.2 Windows 令牌加密与迁移验收](validation/0.16.2.md)。

[0.16.1 会话附件与发信策略验收](validation/0.16.1.md)。

[0.15.3 通知开关验收](validation/0.15.3.md)。

[0.15.2 中英文界面验收](validation-language-2026-10-03.md)。

## 0.15.1（2026-10-03）

Windows / Node 24.16.0 下 330 项测试全部通过，无跳过。新回归在修复前定位到 email_draft 的 maxItems 参数声明，修复后通过；11 个附件仍在读取文件、保存草稿或发送之前被拒绝。

官方 Harness 0.2.1-alpha.1（公开 npm 安装）和 0.2.0-rc.2（官方源码构建）均验证了 18 个独立插件同载：109 个工具、35 个技能、19 项输出检查，TypeScript/Python PTC 声明生成通过。邮件的 11 个工具全部注册成功。本次未调用真实邮箱或发送邮件，也不表示原生桌面新工作台已逐项操作验收。

本页整理原 README 的历史验证说明，保留当时的版本、日期与范围。自动测试、启动检查、浏览器操作和真实服务验收分别记录，不能相互替代。更详细的版本验收文件仍保留在仓库中。

## 0.15.0 · 2026-10-03

328 项 Windows 自动测试通过；官方 RC2 Web 工作台验收覆盖编辑/上传/下载/明确发送、草稿冲突、按账号规则、SMTP 回执不确定与部分拒绝、390px 布局及英文文案。生产依赖审计无发现。详细范围见 [0.15.0 验收](validation/0.15.0.md)，真实邮箱与新工作台原生桌面操作尚未验证。

## 原中文记录

当前验证基线为官方发布标签源码构建的 Harness **0.2.0-rc.2**（2026-09-30）。18 个插件共同加载，99 个工具与 35 个技能的注册及输出检查通过；邮件新增多服务商隔离、卡片保存、端点错误提示、发送别名与编辑提示回归。桌面操作范围与尚未完成的真实服务验证见上文。

**0.11.0 的同载验证（2026-09-18，本地构建的 Harness `0.1.5-rc.2`，`web` profile）**：插件挂载无报错；设置路由 GET 返回 200 且响应中已无 `raw` 字段；用 `text/plain` 发 POST 被 **415** 拒绝（同源守卫在真实宿主下生效）；`application/json` 的 POST 下卡片投影正确，账号钉住 `authKind: password` 后 `authKindDeclared` 与 `authKind` 均为 `password`；设置面板实际渲染出账号卡片、8 个服务商预设的中文下拉、「认证方式」三态选择器、「应用（客户端）ID」输入格与提示、未填 ID 时的警示条（说明 `--dsw-alias-state-warn-primary` 在真实宿主下确有定义）与「登录 Microsoft 账号」按钮；浏览器控制台无报错；save 全链路可用，验证结束后已把 `accountsYaml` 还原为空、原有账号恢复。离线测试 231 项全绿。**仍未做**：真实 Outlook 租户的 OAuth2 端到端（设备码流程要真人在浏览器完成授权）与真实发信未测，`clientId` 相关路径目前只有假 authority 的用例覆盖。采用 `cordis.patch.yml` + `dsh.bundle.patch` 组合包模型。Node 要求为 22.19 及以上的 22.x，或 24 及以上。外部服务的实际业务操作需按各组件配置单独验证。

遵循官方[插件打包与安装要求](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)：ESM 入口、预构建 `lib/`、`dsh.bundle.patch` 和 `cordis.patch.yml` 配置层；显式注入所需服务，提供 JSON Schema 参数、规范化输出和渲染函数，运行时不导入宿主内部服务；配置声明使用官方 `@deepseek-ai/schemastery` 公共包。使用 Node 22.19 及以上的 22.x 或 Node 24 及以上版本；Harness 仍在快速迭代，上述版本是实测基线。

## Original English record

The current baseline is Harness **0.2.0-rc.2** built from its official release tag on 2026-09-30. All 18 plugins mount together with 99 tools and 35 skills; registration and output checks pass. New email regressions cover provider isolation, card saves, endpoint diagnostics, sender aliases and editor hints. The native UI scope and remaining live-service checks are described above.

**0.11.0 co-load verification (2026-09-18, locally built Harness `0.1.5-rc.2`, `web` profile)**: the plugin mounted without errors; the settings route answered GET with 200 and no `raw` field in the response; a `text/plain` POST was refused with **415**, proving the same-origin guard holds in the real host; under a `application/json` POST the card projection was correct, and an account pinning `authKind: password` reported both `authKindDeclared` and `authKind` as `password`; the panel actually rendered account cards, the eight provider presets with localized labels, the three-way authentication selector, the application (client) ID field with its hint, the missing-ID warning banner (so `--dsw-alias-state-warn-primary` is genuinely defined in the real host) and the Sign in with Microsoft button; the browser console was clean; save worked end to end, and afterwards `accountsYaml` was restored to empty with the original account intact. Offline tests: 231 green. **Still not done**: an end-to-end OAuth2 run against a real Outlook tenant (the device-code flow needs a human to authorize in a browser) and real sending; the `clientId` paths are covered only against a fake authority. Uses the `cordis.patch.yml` + `dsh.bundle.patch` bundle model. Node requirements are 22.19 or later within 22.x, or 24 or later. Live external-service workflows require separate configuration and validation.

On 2026-09-10, npm `dsh-email@0.10.6` passed real QQ mailbox folder/list/read/search calls, the settings page's connection test and Save & Apply, and separate SMTP authentication. An empty authorization-code field correctly used `DSH_EMAIL_PASSWORD`. This recheck did not connect to a real mailbox or send, modify or delete mail.

Follows the official [plugin packaging and installation requirements](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md): an ESM entry point, prebuilt `lib/`, `dsh.bundle.patch` and a `cordis.patch.yml` layer. The plugin explicitly injects its required services and supplies JSON Schema parameters, canonical output and rendering, without importing host-internal services; configuration uses the public `@deepseek-ai/schemastery` package. Use Node 22.19 or later within 22.x, or Node 24 or later. Harness is evolving rapidly; the version above is the tested baseline.
# 0.23.0 · 2026-11-07

- Windows：完整回归 486 项通过；增加可配置任务前缀与 HTML 结果回复后，相关 12 项专项检查通过（最终 CI 包含新增项）。实际回环 SMTP 解析 MIME，核对 HTML/纯文本替代、回复关联与预览内容一致。
- 官方 0.2.2-rc.1 桌面程序的隔离 Web profile：加载 12 个邮件工具；未登录接口 401、跨源写入 403。邮件任务通过真实 sessionController/sessionQuery 创建并完成原生会话，沿用标准权限，运行时上下文不会误判成人工插话。
- 后台 Chrome：真实宿主页面内点击回复全部、编辑 HTML 表格、保存/检查预览、确认定时再取消；1440×1000 与 430×932 查看任务页，无页面异常、窄屏无横向溢出。
- Gmail：实际账号卡片启动 PKCE 登录、随机回环端口回调、模拟 Google 邮箱身份响应、Windows DPAPI 保存与登录状态更新。Google 服务响应和邮箱账号为模拟，未完成真实 Google 应用端到端授权。
- 企业邮预设与端点覆盖已验证；未连接真实企业邮箱。AgentMail 使用模拟服务，模型使用本机模拟 Messages 服务；没有向真实收件人发信。没有操作桌面前台窗口。
