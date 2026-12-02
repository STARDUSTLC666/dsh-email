# dsh-email × DSH 0.2.2-rc.1 兼容性审计报告

- 审计对象：`github.com/STARDUSTLC666/dsh-email` v1.1.0（上游 `main` HEAD `7b2005e`；早期审计阶段基于 v1.0.4 / `7dc8b68` 完成，结论对 1.1.0 同样成立）
- 宿主：DSH 0.2.2-rc.1（`E:/deepseekharness/resources/app/dsh/package.json` → `@deepseek-ai/dsh-desktop-runtime` 0.2.2-rc.1）
- 审计方式：源码逐项对照 + npm tarball 双版本差异实测 + rc.1 实机安装/加载/交互验证
- 结论：**运行时零不兼容。唯一阻断项是 `engines.dsh` 声明**，修复后 16 个工具、6 个页面入口、设置页、侧栏面板全部在 rc.1 正常工作。

## 一、作者为何声明 0.2.2-rc.3（源码证据）

| 证据 | 内容 |
| --- | --- |
| `CHANGELOG.md:316-317` | "适配 DSH 0.2.2-rc.3：最低 Harness 版本声明提升至 0.2.2-rc.3，**运行时代码未变**" |
| `CHANGELOG.md:267` | "深度适配 >=0.2.2-rc.3：按需加载宿主 UI 原语并提供独立兜底、浮层 `data-window-drag-exclude`、补齐 Cordis 4 `ctx.effect` 热重载/卸载清理" |
| `docs/WORKBENCH.md:37` | "按钮、菜单与弹窗来自 DSH 0.2.2-rc.3 起提供的 ui-primitives" |
| `docs/REFERENCE.zh.md:69` | 更新控件需要 rc.3 |
| `docs/VALIDATION.md:55` | **反向证据**："官方 0.2.2-rc.1 桌面程序的隔离 Web profile：加载 12 个邮件工具；未登录接口 401、跨源写入 403" |

即：rc.3 声明对应的是 **可选 UI 原语 + 声明下限**，作者自己在 rc.1 上做过验证。升级声明不是运行时需求。

## 二、rc.1 / rc.3 双版本差异实测

方法：`npm pack` 两版 tarball 解包（`_work/rc1/x/<pkg>`、`_work/rc3/x/deepseek-ai-<pkg>`），逐文件 diff。

| 包 | 差异文件数 | 差异行数 | 与本插件的关系 |
| --- | --- | --- | --- |
| `@deepseek-ai/dsh-settings` | 0 | 0 | 设置注册/持久化 API 完全一致 |
| `@deepseek-ai/dsh-web-app` | 0 | 0 | — |
| `@deepseek-ai/dsh-base` | 0 | 0 | — |
| `@deepseek-ai/dsh-authorization` | 0 | 0 | 权限模型未变 |
| `@deepseek-ai/dsh-tools` | 8 | 228 | 仅新增 `ToolGuardDenial`、`ToolContextUnavailableError`，**string 返回值仍合法** |
| `@deepseek-ai/dsh-app-boot` | 3 | 62 | 仅新增 `wsl` 平台与 HOME_LAYER 端点名，与邮件无关 |
| `@deepseek-ai/dsh-api-gateway` | 1 | 2186 | 网关新增路由，未改插件契约 |
| `@deepseek-ai/dsh-client-modules` | 3 | 1026 | 客户端模块 compose 逻辑保持兼容 |
| `@deepseek-ai/dsh-web` | 3 | 431 | — |
| `@deepseek-ai/dsh-client-ui-settings` | 2 | 1514 | 槽位名一致 |
| `@deepseek-ai/dsh-client-ui-layout` | 1 | 802 | 槽位名一致 |
| `@deepseek-ai/dsh-client-ui-sidebar` | 5 | 875 | 槽位名一致 |

细节见 [RC1-API-DIFF.md](./RC1-API-DIFF.md)。

## 三、问题分类（区分版本差异 / 普通 Bug / 环境配置）

### A. 真正的版本不兼容（1 项，阻断）

`package.json:65` `"engines.dsh": ">=0.2.2-rc.3"`。

rc.1 的闸门：`_work/rc1/x/dsh-app-boot/lib/index.js` 中 `evaluatePluginCompatibility(manifest, exemptions = {}, runtimeVersion = getDshRuntimeVersion())`（第 1129 行）→ `unmetRequirements` 里 **只要存在 `engines.dsh` 就由它单独裁决，peerDependencies 被忽略**；bundle 层第 1806 行 `if (issue !== void 0 && !issue.exempted) throw new Error(pluginCompatibilityWarning(issue))`，该 bundle 直接进 `skippedBundles`（插件整体缺席，而不是降级）。实机输出：

```
dsh: installation rejected: Plugin dsh-email@1.0.4 is incompatible with dsh 0.2.2-rc.1: requirements {"engines.dsh":">=0.2.2-rc.3"}
```

→ 修复：声明下限改为 `>=0.2.2-rc.1`（rc.3 仍满足）。也可用 `dsh plugin allow-version` 精确豁免，但那只解决本机，不解决分发。

### B. 普通 Bug（上游既有，与 rc.1 无关）

`test/loopback-oauth.test.mjs:455`、`:509` 两条 OAuth 回环用例在**未改动的上游代码**上同样失败（`授权码已过期或已被使用，请重新登录`），属上游未发版 OAuth 提交引入的时序依赖，已在测试报告里标注，不计入兼容项，也未擅自改动上游业务代码。

### C. 环境/可选能力（无需修复）

- `@deepseek-ai/dsh-client-ui-primitives`：rc.1 的运行时不带该包（rc.3 起才有）。插件 `resolveHostPrimitives()` 先试 `require`，失败自动用自带 `Button/Input/Checkbox/Switch/SegmentedControl/Menu/Modal` 兜底 —— 已实现，正常路径。工作台的页签（Tabs）与确认对话框（Dialog）本来就由 `templates/workbench-ui.js` 自带实现提供，不依赖宿主原语。
- `data-window-drag-exclude`：rc.1 忽略该属性，纯样式增强。
- `ctx.effect`：rc.1 的 cordis 4.1.0 已提供。

## 四、审计覆盖的检查项

| # | 检查项 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 插件入口 `src/index.ts` / `lib/index.js`：`name='tool-email'`、`inject=['settings','tools']`、`apply(ctx, config)` | 兼容 | cordis 4 插件模型两版一致；实机 apply 执行完成 |
| 2 | manifest：`dsh.bundle.patch`、`exports`、`dsh.client` | 兼容 | `cordis.patch.yml` 的 `insert: [{id: tool-email, name: dsh-email, config: {}}]` 正常入树 |
| 3 | 16 个工具注册与 JSON Schema 关键字 | 兼容 | `test/registration.test.mjs` 断言 16 个定义、仅用 Harness 支持的 Schema 关键字；实机 16 工具可用 |
| 4 | `ToolGuard` 返回值契约 | 兼容 | 插件只返回 `string`，rc.1/rc.3 均合法 |
| 5 | 设置：`settings.register`、`settings.configure({auto:false}, ctx.fiber)`、`describe` | 兼容 | `dsh-settings` 0 差异；实机 GET/POST 通过 |
| 6 | 设置持久化 | 兼容 | 保存后重启实例，值仍在（见测试报告） |
| 7 | `connection.fetch.register` 自定义路由 | 兼容 | `/api/dsh-email/settings` 200、`/api/dsh-email/whale` 200 PNG |
| 8 | 同源/权限守卫 | 兼容 | 无 `x-dsh-email-settings` → 403 `Open settings from DSH`；`sec-fetch-site` 跨源 → 403 |
| 9 | `appReady` 生命周期 | 兼容 | 草稿调度 `host.appReady.onReady(...)` 正常注册 |
| 10 | 客户端槽位 `main` / `sidebar.panellist` / `settings.section` / `.icon` / `plugins.detail.section` | 兼容 | rc.1 安装运行时全部存在；实机侧栏「邮件」+ 工作台 6 个入口 + 设置页渲染 |
| 11 | UI 原语 | 兼容（兜底） | rc.1 无 `ui-primitives`，走自带实现 |
| 12 | 依赖 `@stardustlc/dsh-updates@0.2.11` | 兼容 | 其 manifest 只有 `engines.node`，无 `engines.dsh`；内部 `ctx.inject` 前先判 `typeof ctx?.inject === 'function'`，缺服务时降级 `known:false` |
| 13 | Node/npm/三方依赖 | 兼容 | node 24.22.1 + npm 11.19.1 安装零冲突；`engines.node ^22.19 || >=24` 满足 |
| 14 | 运行时异常 / 静默失败 | 无 | 实机 `Runtime.exceptionThrown` 为空；配置不全时明确报"邮箱地址未填写"并给重试/检查按钮 |
| 15 | 未处理异常与资源泄漏 | 无 | 生命周期用例覆盖 `ctx.effect`/`dispose` 释放；OAuth 轮询可取消 |
