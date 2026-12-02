# 安装、回滚与故障排查（DSH 0.2.2-rc.1）

包：`dsh-email-1.1.0.tgz`（本兼容分支构建；**运行时与上游 1.1.0 完全一致**，仅放宽 `engines.dsh` 声明）

## 一、安装

```bash
# 1) 安装到目标 profile（把 <profile> 换成你的 profile 名，例如 web / desktop / rc1mail）
dsh plugin --profile <profile> add "<path>/dsh-email-1.1.0.tgz"

# 2) 确认已进入插件树（应出现 dsh-email）
#    ~/.dsh/profiles/<profile>/package.json 的 dsh.profile.bundles

# 3) 启动
dsh --profile <profile>              # Web/桌面按你平时的方式启动
```

安装成功后：侧栏出现「邮件」，设置页出现「邮件功能」，对话中获得 16 个 `email_*` 工具。

> 若你坚持用上游尚未放宽声明的包（例如 `dsh-email@1.0.4`），rc.1 会拒绝安装，需要精确版本豁免：
> ```bash
> dsh plugin --profile <profile> allow-version dsh-email@1.0.4 --dsh-version 0.2.2-rc.1 --accept-risk
> dsh plugin --profile <profile> add dsh-email@1.0.4
> ```
> 豁免写进 `~/.dsh/profiles/<profile>/compatibility.json`，只对本机该 profile 生效；本构建不需要它。

## 二、首次配置

1. 打开 设置 → 邮件功能，或侧栏「邮件」→ 邮箱账号。
2. `+ 添加账号`：选服务商（qq / exmail / 163 / 126 / sina / aliyun / gmail / outlook / icloud，或自定义 IMAP/SMTP），填邮箱与授权码。
   - 授权码不是登录密码：QQ/163 等在邮箱网页版「设置 → 账户」里单独开启并获取。
   - 也可用环境变量 `DSH_EMAIL_PASSWORD` 提供密码，配置里留空即可。
3. 点「测试账号」确认 IMAP/SMTP 连通，再保存。
4. 需要模型自动发信时，到「收件人规则」里显式启用可信收件人；默认每次发信都要人工确认。

### 多账号 YAML 形态（实机踩过的坑）

`accountsYaml` 必须是 **账号名 → 账号配置** 的对象映射，`defaultAccount` 是顶层键：

```yaml
default:
  provider: qq
  user: 1148792406@qq.com
  password: <授权码>
defaultAccount: default
```

- 若把 `provider/user/password` 直接写在顶层，账号名会被解析成顶层键名，导致账号为空。
- 保存后凭据由后端 `seal` 加密落盘（`dsh-email-sealed:v1:…`），前端读不到明文，这是预期行为。

## 三、回滚

```bash
# 卸载插件（会自动从 dsh.profile.bundles 移除）
dsh plugin --profile <profile> remove dsh-email

# 若之前给上游原包做过版本豁免，再撤销
dsh plugin --profile <profile> revoke-version dsh-email@1.0.4 --dsh-version 0.2.2-rc.1

# 回到上游版本（在 rc.3+ 上）
dsh plugin --profile <profile> add dsh-email@1.1.0
```

邮件账号配置保存在 profile 的 settings 存储里，卸载插件不会删数据；如需彻底清理，删除该 profile 下与 `dsh-email` / `tool-email` 相关的设置项。

## 四、故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `installation rejected: Plugin dsh-email@… is incompatible with dsh 0.2.2-rc.1` | manifest 的 `engines.dsh` 高于当前运行时 | 装本构建；或按上面的 `allow-version` 精确豁免 |
| 侧栏没有「邮件」 | bundle 未进入 `dsh.profile.bundles`，或客户端模块缺失 | 检查 profile 的 package.json；浏览器控制台若报模块不存在，确认 `dsh.client.inject` 的三个 `@deepseek-ai/dsh-client-*` 在运行时存在（rc.1 均有） |
| 设置页可开但接口 403 `Open settings from DSH` | 插件的同源守卫：需要 `x-dsh-email-settings: 1` 且 `sec-fetch-site: same-origin` | 从 DSH 界面进入设置，不要直接开 `/api/dsh-email/settings` |
| 保存设置报 `界面语言请选择 auto、zh 或 en` | 值校验（`uiLocale` 只接受 auto/zh/en） | 用设置页下拉选择，不要手填 `zh-CN` |
| 保存报 `settings provider is read-only` | 宿主设置源只读 | 换可写 profile，或用 `cordis.patch.yml` 里的静态配置 |
| 提示"邮件账号配置不完整：账号 … 的邮箱地址未填写" | 账号未配全，或 YAML 形态写错（见上文） | 点「检查账号设置」补齐邮箱/授权码，再「重试」 |
| 收发失败 | IMAP/SMTP 或授权码问题 | 插件会原样上报服务器错误；先用「测试账号」定位是连接还是认证 |
| 界面按钮/弹窗样式与 DSH 不完全一致 | rc.1 没有 `@deepseek-ai/dsh-client-ui-primitives`，走插件自带实现 | 正常降级；升级到 rc.3 后自动使用原生原语 |

## 五、验证清单（装完自查）

1. 侧栏有「邮件」，点开工作台 6 个标签都能渲染。
2. 设置 → 邮件功能能打开，保存后刷新仍在。
3. 对话里 `email_*` 工具可用（共 16 个）。
4. `/api/dsh-email/whale` 返回 200 PNG（说明 apply 完整执行）。
