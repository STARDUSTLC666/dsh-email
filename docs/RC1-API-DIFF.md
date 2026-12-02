# rc.1 vs rc.3 关键 API 差异清单

对照方式：`npm pack @deepseek-ai/<pkg>@0.2.2-rc.1` 与 `@0.2.2-rc.3` 解包后逐文件 diff（`.d.ts` + `.js`）。
**本插件实际调用到的 Host API 在两版之间没有破坏性变化。**

## 1. 工具层 `@deepseek-ai/dsh-tools`（8 文件 / 228 行，全部向后兼容）

rc.3 新增：

```ts
class ToolContextUnavailableError extends HarnessError {}
interface ToolGuardDenial { reason: string; info?: ToolErrorInfo }
// ToolGuard 的返回类型放宽：
type ToolGuard = (exec) => string | ToolGuardDenial | undefined   // rc.1 为 string | undefined
// PostToolDecision.block 增加可选 info?
```

rc.3 `ToolsService.checkGuards` 内部：`typeof denial === 'string' ? { reason: denial } : denial`。
→ 插件（以及任何返回 `string` 的守卫）在 rc.3 上仍然合法；rc.1 上本来就只接受 `string`。**插件无改动。**

## 2. 设置层 `@deepseek-ai/dsh-settings`

差异文件 0，差异行 0。`register`/`describe`/`configure`/`writable`/`revision` 语义完全一致。

## 3. 应用启动 `@deepseek-ai/dsh-app-boot`（3 文件 / 62 行）

仅：`dsh.bundle.platforms` 增加 `"wsl"`；新增 `HOME_LAYER_ENDPOINT_NAMES`（`DEEPSEEK_BASE_URL`/`DEEPSEEK_SEARCH_BASE_URL`）；代理名大小写放宽。
→ 与邮件插件无关。

## 4. 版本闸门（插件安装路径）

`evaluatePluginCompatibility(manifest, exemptions = {}, runtimeVersion = getDshRuntimeVersion())`
- 存在 `engines.dsh` 时：**只用它裁决**（peerDependencies 不参与）。
- 插件级：不满足 → 该行 `disabled`；bundle 级：不满足且未豁免 → 整包跳过。
- 两版实现一致，差异只在包内其他功能。→ 所以**唯一需要改的是声明**。

## 5. 客户端槽位

| 槽位 | 提供方（rc.1 安装运行时均有） | 本插件用途 |
| --- | --- | --- |
| `main` | `@deepseek-ai/dsh-client-ui-layout` | 工作台整页 |
| `sidebar.panellist` | `@deepseek-ai/dsh-client-ui-sidebar` | 侧栏「邮件」 |
| `settings.section` / `.icon` | `@deepseek-ai/dsh-client-ui-settings`（general） | 设置页「邮件功能」 |
| `plugins.detail.section` | `@deepseek-ai/dsh-client-ui-plugin-manager` | 插件详情内的更新卡片 |

## 6. `@deepseek-ai/dsh-client-ui-primitives`

- 独立版本线（0.0.1-rc.1 … 0.1.5-alpha.2），**rc.1 的运行时依赖里没有它**。
- 插件 `lib/client.js` 内 `resolveHostPrimitives(React, require)`：先 `require('@deepseek-ai/dsh-client-ui-primitives')`，抛错则使用内置 fallback（Button/Input/Checkbox/Switch/Tabs/Menu/Dialog 全套 + 样式同步）。
- → rc.1 走 fallback，功能完整；rc.3 走原生原语。**无需改动。**

## 7. 网关与客户端模块

`dsh-api-gateway`（1 文件 / 2186 行新增）、`dsh-client-modules`（3 / 1026）、`dsh-web`（3 / 431）、`dsh-client-ui-settings`（2 / 1514）、`-layout`（1 / 802）、`-sidebar`（5 / 875）：均为新增能力/内部重构，插件用到的接口签名未变。
