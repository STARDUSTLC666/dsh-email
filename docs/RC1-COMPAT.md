# DSH 0.2.2-rc.1 兼容说明

本文件记录 `dsh-email` 在 **DSH 0.2.2-rc.1** 上的兼容结论、证据与安装方式。
此前插件声明 `engines.dsh >= 0.2.2-rc.3`，现将下限放宽到 `>= 0.2.2-rc.1`：**运行时代码与上游完全一致**（业务逻辑、配置结构、交互、UI 均未改动）。

## 结论

rc.1 与 rc.3 之间，本插件用到的宿主 API 没有任何破坏性变化。rc.3 新增的 `@deepseek-ai/dsh-client-ui-primitives` 是**可选**的（插件本来就自带兜底实现），其余差异是向后兼容的类型扩展。因此唯一实际的安装障碍是 manifest 里的版本声明，不是运行时能力。

## 兼容性矩阵

| 检查项目 | rc.3 使用方式 | rc.1 实际支持情况 | 风险 | 处理 |
| --- | --- | --- | --- | --- |
| `engines.dsh` 安装闸门 | `>=0.2.2-rc.3` | `dsh-app-boot` 的 `evaluatePluginCompatibility()` 用 semver 判 `0.2.2-rc.1`，不满足即拒绝安装 / 启动时禁用该行 | **高（阻断）** | 下限改为 `>=0.2.2-rc.1`；也可用 `dsh plugin allow-version` 精确豁免 |
| 插件入口 / 注册（`apply(ctx, config)`） | cordis 4 插件 | 一致 | 低 | 无改动，实机通过 |
| `ctx.tools.register(definition)` 与 JSON Schema 关键字 | 16 个工具 | 同一签名；Harness 支持的关键字集合一致（见 `test/registration.test.mjs`） | 低 | 无改动 |
| `ToolGuard` 返回值 | rc.3 允许 `string \| ToolGuardDenial` | rc.1 只接受 `string` | 低 | 插件只返回 `string`，两版都合法 |
| `ctx.settings.register / describe`、`settings.configure(presentation, ctx.fiber)` | 常规用法 | `@deepseek-ai/dsh-settings` 在 rc.1 与 rc.3 **完全一致**（d.ts/js 0 差异） | 低 | 无改动 |
| `connection.fetch.register({ path, methods, requestBody, fetch })` | 设置 / 邮箱 / 草稿路由 | 一致 | 低 | 无改动，实机 200/403 验证 |
| `appReady` 服务 | `ctx.inject(['appReady'], …)` 启动草稿调度 | rc.1 由 `dsh` / `dsh-api-gateway` 提供 | 低 | 无改动 |
| 客户端槽位 | `main`、`sidebar.panellist`、`settings.section`、`settings.section.icon`、`plugins.detail.section` | rc.1 运行时全部提供（`dsh-client-ui-layout`、`-sidebar`、`-settings`、`-plugin-manager`） | 低 | 无改动，实机侧栏「邮件」渲染通过 |
| `@deepseek-ai/dsh-client-ui-primitives` | rc.3 起提供按钮 / 菜单 / 弹窗原语 | rc.1 没有该包 | 低 | `resolveHostPrimitives()` 自动回落到插件自带实现，功能完整 |
| `ctx.effect` 热重载 / 卸载清理 | cordis 4 | rc.1 的 cordis 4.1.0 提供 | 低 | 无改动 |
| Node / npm 与第三方依赖 | node `^22.19.0 \|\| >=24.0.0` | 实测 node 24.22.1，依赖安装无冲突 | 低 | 无改动 |
| `data-window-drag-exclude` 浮层属性 | rc.3 属性 | rc.1 忽略该属性 | 可忽略 | 纯样式增强，不影响功能 |

## 安装

```bash
# 安装到指定 profile（本构建已把 engines.dsh 下限降到 rc.1，无需豁免）
dsh plugin --profile <profile> add <path-to>/dsh-email-1.1.0.tgz

# 或者对上游未放宽声明的版本使用精确版本豁免
dsh plugin --profile <profile> allow-version dsh-email@<version> --dsh-version 0.2.2-rc.1 --accept-risk
dsh plugin --profile <profile> add dsh-email@<version>
```

安装后 `~/.dsh/profiles/<profile>/package.json` 的 `dsh.profile.bundles` 会自动追加 `dsh-email`，`cordis.patch.yml` 里的 `tool-email` 条目随之进入插件树。

## 回滚

```bash
dsh plugin --profile <profile> remove dsh-email
# 若用过版本豁免，再撤销它
dsh plugin --profile <profile> revoke-version dsh-email@<version> --dsh-version 0.2.2-rc.1
```

## 故障排查

- **`installation rejected: Plugin dsh-email@… is incompatible with dsh 0.2.2-rc.1`**：manifest 版本声明仍然高于当前运行时。改用本构建，或按上面的 `allow-version` 精确豁免。
- **侧栏没有「邮件」**：确认 `dsh.profile.bundles` 含 `dsh-email`；浏览器控制台若报模块缺失，检查 `dsh.client.inject` 里的三个 `@deepseek-ai/dsh-client-*` 是否都在运行时存在。
- **设置页能打开但保存 403 `Open settings from DSH`**：这是插件的同源校验（`x-dsh-email-settings: 1` + `sec-fetch-site`），请从 DSH 界面进入设置，不要直接访问 `/api/dsh-email/settings`。
- **收发失败**：先在设置页「测试账号」确认 IMAP / SMTP 与授权码；插件只把真实协议错误原样上报。
