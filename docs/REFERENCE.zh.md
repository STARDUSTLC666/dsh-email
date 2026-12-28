> 完整使用说明。首页已按用途、安装和操作流程重新整理；这里保留详细参数、限制、更新规则与历史验证链接。

# dsh-email

[English](./REFERENCE.en.md)

![dsh-email 鲸鱼娘插件封面](https://raw.githubusercontent.com/STARDUSTLC666/dsh-email/main/assets/cover-whale-girl.png)

在 DSH 邮件工作台管理 IMAP / POP3 / SMTP、AgentMail 与公司自建 Exchange（EWS）多账号。查看收件箱和已发送、搜索邮件、下载附件，并先保存与检查草稿，再明确确认发送。

[![npm](https://img.shields.io/npm/v/dsh-email)](https://www.npmjs.com/package/dsh-email) [![downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-email-downloads.svg)](https://www.npmjs.com/package/dsh-email) [![total downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-email-total-downloads.svg)](https://www.npmjs.com/package/dsh-email)

[下载统计说明](https://github.com/STARDUSTLC666/dsh-suite/blob/npm-downloads/README.md)

欢迎使用，遇到问题或有改进建议，请提交 [issues](https://github.com/STARDUSTLC666/dsh-email/issues) 和 [PR](https://github.com/STARDUSTLC666/dsh-email/pulls)。

从 DSH 原生侧栏打开工作台；配置与操作边界见[工作台说明](WORKBENCH.md)。

## 功能

- 通过 IMAP / SMTP 收发、回复和转发邮件。
- 支持内置服务商、`serverPresets` 自定义服务商预设，以及「自定义服务器（手动填写）」：内网 / 自建邮件服务器可直接在账号卡片填 IMAP 收信与 SMTP 发信端点。
- 通过邮箱地址与 API Key 添加 AgentMail US / EU 账号，无需配置 IMAP / SMTP。
- 公司自建 Exchange Server（2013 SP1 及以上）通过 EWS 收发，用域账号密码登录，无需开启 IMAP / SMTP，见 [Exchange 说明](EXCHANGE.md)。
- 在「收发邮件」页浏览收件箱与已发送，搜索、翻页、阅读正文、下载附件、标记已读和星标。
- 管理附件、搜索结果与邮箱整理操作。
- 搜索无可信服务端结果时，分批检查邮件信封，并说明覆盖范围；可继续查更早邮件。
- 多账号设置，支持 Outlook OAuth2、Windows 登录令牌加密和发信审批。
- 新邮件弹窗可在设置中关闭，保存后重启仍生效。
- 准备和编辑本地草稿，核对发件人、To/Cc、正文与附件预览后再确认发送。
- 按账号管理可信与禁止收件人，预览规则如何匹配地址、地址组和抄送。

## 安装

桌面版可在「插件」面板按包名 `dsh-email` 安装。已配置 dsh 命令时也可使用：

```bash
dsh plugin --profile desktop add dsh-email
```

网页版把命令中的 `desktop` 改为 `web`。安装后重启 DSH。

## 开始使用

需要 POP3 的账号，可在「邮箱设置」选择收信协议并测试连接。支持读信、范围明确的本地搜索、附件和 SMTP 回复草稿；服务器状态与协议限制见 [POP3 使用流程](POP3.md)。

1. 打开“邮件”的账号设置，选择自己的 IMAP/SMTP、OAuth 或 AgentMail 账号并填写授权信息。
2. 测试连接，选择要使用的账号，再从“收发邮件”读取收件箱和已发送。
3. 搜索并打开邮件，核对正文与附件；可让助手“准备回复，先不要发送”。
4. 到“草稿”编辑、保存和检查预览，核对 To/Cc、附件和发信账号后再确认发送。
5. 在已发送或原邮件线程中核对结果；收件人禁止规则始终优先。

## 依赖与配置

普通邮箱需要授权码、应用专用密码或对应 OAuth 授权；AgentMail 需要对应区域的邮箱与 API Key，见 [AgentMail 配置](AGENTMAIL.md)；公司自建 Exchange 需要服务器地址与域账号密码，见 [Exchange 说明](EXCHANGE.md)。DSH 的模型 API Key 与邮箱登录分别配置。

账号的连接端点有三种选法：内置服务商、`serverPresets` 里自定义的预设，以及账号卡片里的「自定义服务器（手动填写）」。选最后一项时直接填 IMAP 收信服务器与 SMTP 发信服务器：发信主机留空沿用收信主机，端口留空按 993（IMAP）/ 465（SMTP）处理。这类账号在 `accountsYaml` 里不写 `provider`，端点写在账号的 `imap` / `smtp` 段（POP3 收信账号则写在 `pop3` / `smtp` 段）；原有的「服务器预设（自定义服务商，高级）」继续保留，多个账号复用同一组服务器时可继续用预设。

详细配置、工具参数与排错见[使用说明](USAGE.md)。从源码独立开发时，Node 要求以 [package.json](../package.json) 为准。

## 文档

- [使用与排错](USAGE.md)
- [更新记录](../CHANGELOG.md)
- [验证范围与历史记录](VALIDATION.md)
- [问题反馈与功能建议](https://github.com/STARDUSTLC666/dsh-email/issues)

## 插件更新

需要 DSH 0.2.2-rc.1 或更新版本。更新控件直接位于原有工作台内容末尾；没有工作台的插件，位于原生插件详情页底部。检查、更新记录和偏好在原地展开，不增加独立更新页面或设置菜单。自动检查默认开启；**自动安装默认关闭**，明确授权后才会在空闲且没有未保存修改时安装兼容的稳定更新（默认允许兼容的次版本与补丁，也可限定为仅补丁）。开关按插件独立保存，可关闭、推迟或忽略提醒；不会强制重启 DSH、升级 DSH 本体或替换本地源码安装。Suite 组件在当前页面底部明确说明并操作 Suite 整包更新。

旧版用户先在官方插件管理中手动更新一次，之后才会获得此入口。发布到 npm 不会直接替换用户已经安装的版本。

## 从其他插件预览邮件

在用户点击「打开邮件」时，可以在 `window` 上派发可取消的 `dsh-email:jump` 事件。邮件插件先请用户确认账号、文件夹和编号。用户同意后才进入邮件工作台。预览正文不会自动标记已读，也不会将邮件详情中的收件人添加到通讯录。加载列表时仍按原有规则记录发件人。

```js
window.dispatchEvent(new CustomEvent('dsh-email:jump', {
  cancelable: true,
  detail: { account: 'work', folder: 'INBOX', uid: 2002, uidValidity: 42, subject: 'Project update' },
}))
```

- `uid` 必填。IMAP 使用正整数或对应的十进制字符串，POP3 和 AgentMail 使用列表返回的字符串标识。
- 省略 `account` 时使用默认账号，省略 `folder` 时使用该账号配置的收件箱。目标账号或目录不存在时，插件会停止跳转。
- 对于 IMAP，请尽量保存并传入原始 `uidValidity` 正整数。可选的 `subject` 用于核对主题，最多保留前 200 个字符。检测到编号已重置或主题不符时不会显示正文。只提供 UID 时，服务器重新分配编号后可能指向另一封邮件。
- `source` 无法证明调用方身份。窗口中的其他脚本能看到事件内容，请勿传入密码、令牌、正文或敏感主题。插件不会通过事件返回邮件数据。
- `dispatchEvent` 返回 `false` 表示请求已处理，也可能是用户取消了预览。返回 `true` 时调用方可提示用户手动打开邮件。宿主不支持确认框时不会自动打开。

## License

[MIT](../LICENSE)
