# 公司自建 Exchange（EWS）

[English](EXCHANGE.en.md) · [使用说明](USAGE.md)

公司自己部署的 Exchange Server 常常关闭了 IMAP/POP3，网页版 Outlook（OWA）却能用。「Exchange（公司自建，EWS）」账号通过 OWA 所在服务器上的 Exchange Web Services（EWS）收发邮件，用登录公司电脑的域账号密码登录，不需要管理员另外开启 IMAP/SMTP。

## 适用范围

- Exchange Server 2013 SP1 及以上版本（含 2016、2019 与 Subscription Edition）。
- Microsoft 365（Exchange Online）邮箱请选 **Outlook**。微软正在对第三方应用关闭 Exchange Online 的 EWS；Outlook 账号使用 OAuth 登录 IMAP/SMTP。`office365.com`、`outlook.com` 等地址会被拒绝。
- 服务器需要接受 NTLM（Windows 集成身份验证）或管理员开启的 Basic 认证。只接受 Kerberos、智能卡或 ADFS 表单登录的服务器无法使用。

## 添加账号

1. 打开「设置 → 邮件 → 邮箱账号」，添加账号，「服务商」选「Exchange（公司自建，EWS）」。
2. 邮箱地址：公司邮箱，例如 `zhang@corp.example`。
3. Exchange 服务器地址：网页版 Outlook 的网址或服务器名，例如 `mail.corp.example` 或 `https://mail.corp.example/owa/`。插件会把它改成 `https://mail.corp.example/EWS/Exchange.asmx`；以 `.asmx` 结尾的地址原样使用。
4. Windows 登录名（可选）：留空时用邮箱地址登录。登录失败时改填「域\用户名」（如 `CORP\zhang`）或 UPN，与登录公司电脑的账号相同。
5. 域账号密码：登录公司电脑的密码。
6. 点「测试连接」。成功时显示收件箱的邮件数和未读数。

高级设置里的「Exchange 登录方式」默认为自动：服务器提供 NTLM 就用 NTLM，否则在 https 地址上用 Basic。只有管理员开启了 Basic、NTLM 又登录不上时，才需要改成 Basic。

## 配置文件写法

Exchange 账号写在 `accounts`（或设置页写入的 `accountsYaml`）里：

```yaml
- id: tool-email
  config:
    accounts:
      corp:
        provider: exchange
        user: zhang@corp.example
        authUser: CORP\zhang      # 可选，默认用 user 登录
        password: 域账号密码        # 建议在设置页填写
        ewsUrl: mail.corp.example
        ewsAuth: auto             # auto | ntlm | basic
    defaultAccount: corp
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `ewsUrl` | 必填 | 服务器名、OWA 网址或完整 EWS 地址。只允许 https（本机地址除外），不能包含用户名或密码 |
| `ewsAuth` | `auto` | `auto` 在服务器提供 NTLM 时用 NTLM，否则用 Basic；`ntlm`、`basic` 固定一种 |
| `authUser` | = `user` | Windows 登录名：`域\用户名` 或 UPN |
| `password` / `authPassword` | 必填 | 域账号密码；两者都填时 `authPassword` 优先 |
| `proxy` | 无 | 与其他账号相同，见[代理](USAGE.md#代理) |

`saveSent`、`sentFolder`、`imap`、`smtp`、`pop3` 对 Exchange 账号不起作用，发出的邮件由 Exchange 存进「已发送邮件」。如果 `serverPresets` 里已有名为 `exchange` 的预设，没有 `ewsUrl` 的账号继续按该预设走 IMAP/SMTP；新建预设请换一个名字。

## 支持的操作

- 收件箱、已发送和其他邮件文件夹，不含日历、联系人等非邮件文件夹。文件夹名里的 `/` 显示为全角 `／`。
- 列表按接收时间从新到旧分页，总数精确；可筛选未读和日期范围。
- 搜索主题、发件人姓名和地址（含公司内部同事）由服务器完成；没有结果时，再搜最近 `bodySearchLimit` 封（默认 30）的正文。
- 读信（默认标记已读，不发已读回执）、下载附件、显示内嵌图片。
- 已读/未读、星标（Exchange 的「标记」）、移动到其他文件夹。`Trash`、`Sent`、`Junk` 等名字指已删除邮件、已发送邮件和垃圾邮件。Exchange 移动邮件后 uid 会变，`email_mark` 返回新的 uid。
- 发信、回复、转发、草稿与定时发送。MIME 与 SMTP 账号相同，经 EWS 提交，由 Exchange 存入「已发送邮件」。收件人禁止规则和发信审批照常生效。此 EWS 通道不支持密送（Bcc），填写密送地址的邮件会在提交前被拒绝。
- 新邮件提醒（`email_watch` 与网页弹窗）。
- 工作台的删除按钮：核对后把邮件移到「已删除邮件」，5 分钟内可以撤销。

文件夹管理（新建、改名、删除、清空）目前只支持 IMAP 账号。不处理日历、联系人和会议邀请。

## 安全

- 只连接填写的地址。服务器返回跳转时不跟随，提示跳转目标，请改填最终的 EWS 地址。
- 服务器证书按系统证书库校验，公司自签根证书需先装入系统证书库。
- NTLMv2 带消息完整性校验（MIC）和 TLS 通道绑定，适用于开启了扩展保护（Extended Protection，Exchange 2019 CU14 起默认开启）的服务器。
- Basic 认证只用于 https 地址。
- 服务器拒绝密码后，5 分钟内不再自动登录，以免后台查新邮件锁定域账号。修改密码或点「测试连接」会立即重试。
- 发信请求发出后连接中断时，插件不会自动重发，会提示先查看「已发送邮件」。
- 发信前按 Exchange 的 MailTips 配置检查公司的邮件大小上限，超过时不上传；Exchange 限流时按它要求的时间暂停请求。

## 常见问题

| 提示 | 处理 |
|---|---|
| 拒绝登录（HTTP 401） | 核对密码；用邮箱地址登录失败时，提示里会给出服务器所在的域，把 Windows 登录名改成「域\用户名」或 UPN。密码确认无误仍失败时，检查杀毒软件或代理是否在解密 HTTPS |
| 经代理连接 Exchange 失败 | 系统代理（如 `HTTPS_PROXY`）多半连不到公司内网：账号「高级设置 → 连接方式」选「直接连接」，或把服务器加入 `NO_PROXY` |
| 无法连接 Exchange 服务器 | 核对服务器地址；内网服务器要先连上公司网络或 VPN |
| 拒绝访问 EWS（HTTP 403） | 管理员可能为你的邮箱关闭了 EWS（`Set-CASMailbox -EwsEnabled`） |
| EWS 地址不存在（HTTP 404） | 核对服务器地址，通常是 `https://邮件服务器/EWS/Exchange.asmx` |
| 返回了跳转 | 改填提示里的跳转目标，或向管理员要 EWS 地址 |
| 证书不受信任 | 地址要与证书上的名字一致；公司自签证书需装入系统证书库 |
| 要求 Kerberos 登录 | 请管理员为 EWS 启用 NTLM |
| Exchange 要求暂停请求 | Exchange 正在限流，按提示的秒数后再试 |
| 邮件超过 Exchange 允许的大小 | 公司默认上限常为 10 MB，附件编码后约大三分之一；减小附件，这时邮件没有发出 |

## 验证范围

上面的操作都在本地模拟 EWS 服务器上测试过，NTLMv2 计算与 MS-NLMP 规范的测试向量一致，独立审查时也和 Windows 自带的 NTLM 逐字节对照过，但**还没有连接真实 Exchange 服务器验证**，见[验证记录](validation/1.2.0-exchange-ews.md)。遇到问题请在 [issues](https://github.com/STARDUSTLC666/dsh-email/issues) 反馈 Exchange 版本和提示内容，不要贴密码。
