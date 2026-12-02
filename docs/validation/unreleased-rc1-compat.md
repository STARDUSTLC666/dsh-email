# 未发布 / DSH 0.2.2-rc.1 兼容验收

日期：2026-12-02。Windows / Node 24.22.1，宿主 `@deepseek-ai/dsh-desktop-runtime` **0.2.2-rc.1**（`E:/deepseekharness/resources/app/dsh`），隔离 profile `rc1mail`，合成与真实邮箱分开记录。

本次改动只放宽 `package.json` 的 `engines.dsh` 下限（`>=0.2.2-rc.3` → `>=0.2.2-rc.1`），运行时代码、配置结构与交互一行未改。

## 已验证

- **安装闸门**：上游 1.0.4 直接安装在 rc.1 上被拒，报 `installation rejected: Plugin dsh-email@1.0.4 is incompatible with dsh 0.2.2-rc.1: requirements {"engines.dsh":">=0.2.2-rc.3"}`，并完整回滚 package.json / pnpm-lock / node_modules。放宽下限后的构建**无需任何豁免**即可安装，闸门无告警，`dsh.profile.bundles` 自动追加 `dsh-email`；`remove` 后 bundles 回落为 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`。
- **版本判定方式**：rc.1 的 `dsh-app-boot` 用 `semver.satisfies(runtime, range, { includePrerelease: true })` 判定，`0.2.2-rc.1` 与 `0.2.2-rc.3` 同时落在 `>=0.2.2-rc.1` 内，`0.2.2-rc.0` 落在范围外。
- **实机加载与初始化**：rc.1 真实进程启动后 16 个工具注册成功，插件页面、设置面板、侧栏「邮件」入口全部渲染；浏览器控制台无未捕获异常。
- **UI 原语降级**：rc.1 运行时**没有** `@deepseek-ai/dsh-client-ui-primitives`，`resolveHostPrimitives()` 走自带兜底（Button / Input / Checkbox / Switch / SegmentedControl / Menu / Modal 全部可用）；页签与确认对话框本来就是插件自带实现。自动用例同时验证「有原语用原语、无原语走兜底」两条路径。
- **设置读写**：`GET /api/dsh-email/settings` 返回 200 且 `writable` 为真；`POST` 保存后 revision 递增并落盘；非法取值返回 400 与可读的中文错误信息（如「界面语言请选择 auto、zh 或 en」）；陈旧 revision 的保存同样被拒。
- **离线测试**：本分支 836 项中 834 项通过；2 项失败为 `test/loopback-oauth.test.mjs:455`、`:509`，**在未改动的上游基线上同样失败**，属上游 OAuth 回环用例的时序问题，与本次兼容改动无关，未擅自改动上游业务代码。

## 未验证与限制

- 没有在 rc.1 上逐项复测全部 16 个工具的输出，仅验证了工具注册、页面入口、设置读写与真实收发链路。
- 真实邮箱收发只在兼容构建上验证（IMAP 连通、SMTP 发信与回执、收件箱命中）；未在 rc.3 上做对照回归。
- 没有验证原生桌面窗口（Electron）下的菜单与系统权限；本轮是 Web profile 验收。
- `@deepseek-ai/dsh-client-ui-primitives` 在 rc.1 不存在，因此「宿主原语」这条路径在 rc.1 上没有真实运行证据，只有模拟宿主用例覆盖。

详见 `docs/RC1-AUDIT.md`、`docs/RC1-API-DIFF.md`、`docs/RC1-TEST-REPORT.md`。
