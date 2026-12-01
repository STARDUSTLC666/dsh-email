相关更新流程：[HTML、Gmail、定时发送与可选邮件任务](OUTGOING-AUTOMATION.md)。

# dsh-email 使用说明

[返回简介](../README.md) · [更新记录](../CHANGELOG.md) · [验证记录](VALIDATION.md)

## 本次改进

0.22.0 的[图文阅读、接续回复与废纸篓操作](MAILBOX.md)包含具体流程、隐私选项、协议支持和恢复边界。

「收发邮件」页默认提供**「信桌」实体航空书信分拣台**（顶部紧凑检索条含账号/文件夹层级下拉与未读数、搜索、未读/附件筛选、待阅计数与「信桌 / 三栏」1 键切换；3 层实体信纸支持左拖跳过、右拖展开、「翻面看信封头」3D 查看元数据与「展开信纸全文」阅读图文正文与附件），随时 1 键切回经典三栏视图；顶栏内置 13 套明亮风格、8 套中英双层字体（默认「跟随风格专属字」）、互动鲸鱼娘「信使」与 `? 引导`。支持普通 IMAP / SMTP、POP3 与 AgentMail US / EU 多账号；[AgentMail 配置与边界](AGENTMAIL.md)单独说明 API 字符串 UID、相关性搜索、附件上限与模拟验收范围。下文的信封扫描与数字 UID 说明适用于 IMAP。

`email_search` 先复核服务端候选；QQ 等服务器返回空集、报错或无可信命中时，分批扫描信封（From / To / Cc / Subject），默认最近 5000 封、每批 500 封，不下载正文或附件。可用 `headerScanLimit` 调整到 1–20000；按 `headerScan.nextScanOffset` 设置 `headerScanOffset` 继续查更早的信封。`offset` 仍是当前结果窗口内跳过的匹配数，两种 offset 不同。

返回 `searchSource`、`serverMatchCount`、`serverSearchFailed`、`headerScan`（实际扫描数、文件夹总数、命中数、是否完整、下一窗口）和可选 `bodyScan`。信封无匹配且从最新窗口开始时，才按 `bodySearchFallback` / `bodySearchLimit` 检查最近正文。`bodySearchFallback:false` 只关闭正文扫描；部分扫描或正文窗口零命中不能断言邮箱里不存在目标邮件。

切换到下一信封窗口时保留查询词、文件夹、日期条件与窗口大小，并把匹配 `offset` 归零。窗口对应实时邮箱，不是冻结快照；期间新增或删除邮件后，需要严格一致结果时请从 `headerScanOffset:0` 重新开始。

结果按 UID 到达序倒排，不按发件 Date 头或 INTERNALDATE 排序；批量导入的旧邮件可能排在前面。`since` / `until` 使用接收 INTERNALDATE 过滤，缺失时退到 Date 头。

`email_mark(action:"move")` 要求服务器支持 MOVE 或 UIDPLUS；两者均无时会拒绝移动，保持源邮件不变，避免全局 EXPUNGE 误删其他已标记删除的邮件。请改用邮箱原生客户端或升级服务器。

`email_send` 和 `email_draft` 的相对附件路径以当前会话工作区为基准，避免切换工作区后误读 DSH 启动目录的同名文件；绝对路径保持原样，没有会话上下文时仍使用启动目录。

在「收件人规则」页按账号设置禁止地址与域名；配置文本的字段为 `denyAddresses` / `denyDomains`。禁止规则覆盖 To、Cc，即使关闭发信确认也生效。域名按完整域名匹配，不自动包含子域名。移除被禁止的收件人并重新预览后才能确认发送；只有全部 To/Cc 匹配且主动开启的可信规则才会跳过 `email_send` 插件确认，宿主权限仍生效。

## 工具一览

可编辑草稿和按账号的可信收件人规则见[草稿工作台](DRAFTS.md)。新工作台已用官方 Harness 0.2.0-rc.2 验收。

| 工具 | 作用 |
|---|---|
| `email_list` | 列出文件夹里最新的邮件（未读过滤、分页、只看摘要不带正文） |
| `email_read` | 按 uid 读取一封邮件的全文（HTML 邮件自动转纯文本，超长截断）；读完按 `markReadOnOpen` 置为已读 |
| `email_search` | 按关键词搜索主题/发件人/收件人/抄送，复核服务端候选，无可信结果时分批扫描信封（默认 5000 封）；返回覆盖范围和更早窗口游标，可选正文兜底仍限于最近的小窗口 |
| `email_send` | 代发邮件（支持带附件）。**默认发信前会弹确认**，显示收件人、主题和附件数，由你批准后才发出 |
| `email_draft` | 准备本地草稿，不发送；用户在「设置 → 邮件 → 草稿」编辑、保存、检查预览后手动确认发送 |
| `email_schedule` | 管理当前 DSH 主机上的确认定时发信（`schedule` / `list` / `cancel`）：先准备草稿再按显式时区 ISO 8601 时间预约，`schedule` 始终走发信审批门，DSH 须保持运行 |
| `email_folders` | 列出邮箱的文件夹（INBOX/已发送/垃圾邮件/自定义…），拿 path 喂给其他工具 |
| `email_attachment` | 按序号下载邮件附件（默认存到会话工作区，模型可直接读取；大小受 maxAttachmentBytes 限制） |
| `email_health` | 离线检查账号配置及 IMAP/SMTP 主机信息；不建立网络连接，实际 IMAP 连通性使用设置页的“测试连接” |
| `email_watch` | 增量检查新邮件：首次调用建立基线，之后每次只报告比上次多出来的未读邮件，适合定时任务做新邮件提醒 |
| `email_mark` | 修改邮件状态：标记已读/未读、加/取消星标，或移动到别的文件夹（归档、丢回收站），收发闭环的「收完之后」那一半 |
| `email_reply` | 回复/回复全部/转发已有邮件：自动带上 In-Reply-To/References 线程头与原文引文，收件人自动排除自己，主题不重复叠 Re:/Fwd:；同样走发信审批门 |
| `email_folder_create` | 在邮箱服务器上新建文件夹（仅 IMAP 账号；路径分隔符按服务器约定，如 `其他文件夹/新文件夹`） |
| `email_folder_rename` | 重命名文件夹（仅 IMAP 账号；INBOX/已发送等系统文件夹不可重命名） |
| `email_folder_purge` | 清空文件夹：把该文件夹内的全部邮件标记删除并从服务器移除，**不可恢复** |
| `email_folder_delete` | 删除文件夹及其全部邮件，**不可恢复**（INBOX/已发送等系统文件夹不可删除） |

### 新邮件提醒（Web 端）

配置好账号后，主界面右下角会出现「鲸鱼娘递信」小弹窗：每 30 秒检查一次新邮件，有新邮件时弹出卡片（发件人 + 主题），12 秒自动消失。弹窗与 `email_watch` 工具共用同一套游标逻辑但各自独立计数，互不抢占。

在「设置 → 邮件 → 邮箱账号」取消勾选「显示新邮件弹窗」，立即隐藏当前弹窗并停止自动检查；设置会自动保存，重启后仍生效。默认开启。再次开启时先建立新的基线，不补弹关闭期间的旧邮件。页面隐藏时暂停检查；另一个页面保存的开关在下一次本地设置刷新时生效。对话中的 `email_watch` 等邮件工具照常可用。

弹窗形象优先使用本地安装的 [dsh-deep-whale](https://github.com/Small-tailqwq/dsh-deep-whale) 鲸鱼娘皮肤素材（**不打包分发**，运行时从你自己的安装目录读取）：该素材为一创 [上善](https://www.pixiv.net/users/62155430) 鲸鱼娘形象的衍生创作（二创 Small-tailqwq），以 CC BY-NC-SA 4.0（署名-非商业性使用-相同方式共享）发布，弹窗内附完整署名链。未安装皮肤时使用内置的原创鲸鱼娘信使插画（含递信、摸摸头开心、查信三组表情），可在工作台右上角点「信使」随时召唤，并支持摸摸头互动、查收新信与一键打开收发邮件页。

示例对话：

> 帮我看下 QQ 邮箱最新的 10 封未读，把要回复的列出来。

## 安装

```sh
dsh plugin --profile web add dsh-email
```

（或从 GitHub 安装指定提交：`dsh plugin --profile web add github:STARDUSTLC666/dsh-email#<commit>`。仓库已包含 `lib/` 构建产物，无需 `prepare` 构建。）

装好后重启 `dsh web`。插件自带空配置，**不会弄崩启动**；配置前调用任何 email 工具都会返回明确的配置提示。

**配置方式有两种（任选其一）：**

1. **网页设置（推荐）**：重启后打开 **设置 → 邮件 (dsh-email)**，在账号卡片里填邮箱地址和授权码——改动即自动保存，无需再点按钮；每张卡片还能单独「测试连接」。零 YAML、零重启。
2. **YAML**：按下面的 cordis.patch.yml 模板手写 `accounts` 映射。设置页的 `accountsYaml` 由卡片编辑器写入（非空时覆盖 `accounts`），面板本身不再提供 YAML 原文文本框；卡片不建模的字段（如 `socketTimeoutMs`、`connectionTimeoutMs`）仍可在 YAML 里手写，保存卡片时会原地保留。认证方式（`authKind`）已在卡片上提供选择器，无需手写。

设置页整体跟随 DSH 的深浅主题：面板样式全部引用官方 `--dsw-alias-*` 设计变量、不写死颜色，切换浅色/深色即时生效（0.10.8 曾引用一个并不存在的边框变量，暗色下会出现刺眼的浅灰边框，已修掉）。

多账号可以在设置页可视化编辑：账号卡片支持增删改账号、改名、设默认、按账号名单独「测试连接」；没填完的账号不阻断保存，只标一个「未完成」。卡片改动即时防抖落盘，不再有"先写 YAML 文本、再点一次保存"这一步；版本冲突（别处也改了设置）会自动重基后重存一次，而不是拿旧版本号反复失败。保存卡片时，已存的授权码默认保持（密码栏留空 = 不变，填内容 = 覆盖）；YAML 里的注释尽量原地保留，实在保不住时会明确提示。改名走的是原地改键，授权码与高级键一并保留，且不允许改成已有账号名（那会顶掉另一个账号）。账号自己手写的 imap/smtp 端点只在**服务商真的换了**时才清洗——运行时以账号自己的 host 优先，普通保存不会悄悄改动连接目标。

设置接口中的 `accountsYaml` 与凭据字段返回不透明会话引用，页面将引用原样交回后端进行账号序列化、保存或连接测试，不读取已存凭据原文。宿主或插件模块重启后，旧页面保存会提示重新加载邮件设置。手写本机配置仍使用正常 YAML 文本；引用不会写入配置文件。

Harness 0.1.7 中，设置页直接保存到当前 profile 的 `tool-email` 配置行，修改立即生效。使用默认插件行的旧安装会自动导入 `settings.yaml` 或 `settings.yaml.imported` 中的 `dsh-email` 设置；已有 profile 配置优先，原文件保留且只迁移一次，无需重新输入账号。旧版宿主仍使用原 settings 存储。授权码字段标记为 secret，但填写后保存仍会写入本机配置文件。单账号如需避免保存授权码，可设置 `DSH_EMAIL_PASSWORD` 并将授权码栏留空；环境变量不会被复制进设置文件。

## 卸载

```bash
dsh plugin --profile web remove dsh-email
```

卸载后重启 Web 服务。如需彻底清理，可再手动删除自己 profile `cordis.patch.yml` 中覆盖的插件行。

## 配置

在你 profile 的 `cordis.patch.yml` 里覆盖 `tool-email` 行（在 `$DSH_HOME/profiles/<name>/` 下），然后重启：

```yaml
- id: tool-email
  config:
    provider: qq          # qq | exmail | 163 | 126 | sina | aliyun | gmail | outlook | icloud
    user: you@qq.com
    password: 你的授权码   # 强烈建议改用环境变量 DSH_EMAIL_PASSWORD，见下
```

不需要预设？手填任意 IMAP/SMTP 服务器即可：

```yaml
- id: tool-email
  config:
    user: you@corp.example
    password: 你的授权码
    imap: { host: imap.corp.example, port: 993, secure: true }
    smtp: { host: smtp.corp.example, port: 465, secure: true }
    inboxFolder: INBOX
```

多账号：一个 `tool-email` 行可以配多个邮箱，工具调用时用 `account` 参数选择：

```yaml
- id: tool-email
  config:
    accounts:
      work: { provider: qq, user: work@qq.com, password: 授权码1 }
      home: { provider: '163', user: home@163.com, password: 授权码2 }
    defaultAccount: work        # 省略 account 参数时用这个
    downloadDir: E:/attachments # 可选，默认 $DSH_HOME/email-downloads
```

顶层的 `provider`/`user`/`password`/`imap`/`smtp`/`inboxFolder` 仍兼容旧单账号写法。具名账号声明自己的 `provider` 时，服务器取该预设，账号自己的 `imap`/`smtp` 显式覆盖优先；未声明服务商的账号继续继承顶层服务器。共享连接超时仍可生效。

想在多个账号之间复用同一套连接端点，可以用 `serverPresets` 自定义服务商预设（YAML 映射，键 = 预设名，值含可选的 `label` 与 `imap`/`smtp`）：

```yaml
- id: tool-email
  config:
    serverPresets: |
      corp:
        label: 公司邮箱
        imap: { host: imap.corp.example, port: 993, secure: true }
        smtp: { host: smtp.corp.example, port: 465, secure: true }
```

设置页的「服务器预设」折叠区能可视化增删改这些预设，账号卡片的服务商下拉里会自动多出预设名，选中即把端点预填进账号。预设只记连接参数，**不含邮箱地址和授权码**；`port`/`secure` 可省略（默认 993/465 与 SSL）。

### 自定义服务器（手动填写）

内网或自建邮件服务器不在内置服务商和服务器预设里时，在「设置 → 邮件 → 邮箱账号」的账号卡片里，把「服务商」下拉选为「自定义服务器（手动填写）」。

- 选中后直接在卡片里填 IMAP 收信服务器（主机、端口、SSL/TLS）和 SMTP 发信服务器（主机、端口、SSL/TLS）。
- 发信服务器主机留空时沿用收信服务器主机；端口留空分别按 993（IMAP）/ 465（SMTP）处理。
- 主机只填服务器地址（如 `mail.corp.example`）。即使粘贴的是服务商文档里的 `https://mail.corp.example/imap` 或带 `:993` 的地址，也会自动去掉协议、路径与内嵌端口再连接。企业私有 CA 签发的证书按操作系统信任库校验，通常无需再把根证书导入 Node。
- 账号仍然只需要「邮箱地址 + 授权码 / 应用密码」，填好后点该卡片的「测试连接」验证。
- 这类账号在 `accountsYaml` 里不写 `provider`，端点直接写在账号的 `imap` / `smtp` 段；如果收信协议选的是 POP3，端点写在 `pop3` / `smtp` 段（发信服务器可以留空，只收信也能用）：

```yaml
work:
  user: someone@corp.example
  imap: { host: imap.corp.example, port: 993, secure: true }
  smtp: { host: smtp.corp.example, port: 465, secure: true }
```

原有的「服务器预设（自定义服务商，高级）」保持不变：多个账号复用同一组服务器时继续用预设更省事，只有单个账号需要手填端点时用「自定义服务器（手动填写）」。两者互不冲突，账号自己写的 `imap`/`smtp` 仍优先于所选预设。

### 邮箱服务器自动识别

在「设置 → 邮件 → 邮箱账号」卡片里填完邮箱地址后，可点击输入框右侧的 **「自动识别」**，按以下分层顺序探测服务器参数：

1. **内置服务商域名**（离线秒出）：QQ / Foxmail / 163 / 126 / 新浪 / 阿里 / Gmail / Outlook / iCloud / AgentMail。
2. **内置离线扩展库**（离线秒出）：常见国内外个人与企业邮箱（如 139 / 189 / 沃邮箱 / 搜狐 / Yeah / 188 / 飞书 / Yahoo / Fastmail / Zoho / Yandex / GMX / WEB.DE / Mail.ru / Naver / Daum / mailbox.org / Posteo 等）。
3. **DNS MX 反查**：针对使用自定义域名的企业/高校邮箱，自动识别腾讯企业邮、阿里企业邮、网易企业邮（含免费企业邮）、飞书企业邮、263 企业邮、Google Workspace、Microsoft 365、Zoho、Fastmail、iCloud+ 等托管服务商。
4. **DNS SRV（RFC 6186 / RFC 8314）**：查询 `_imaps._tcp` / `_submissions._tcp` / `_pop3s._tcp` 等标准记录（内网域名也会仅在本地 DNS 中查询）。
5. **域名 Autoconfig XML & Thunderbird ISPDB（HTTPS）**：仅在公网域名未命中前四层时，通过公网防 SSRF 下载器查询域名自有 `config-v1.1.xml` 与 Mozilla Thunderbird ISPDB（完全免费、无需 API Key）。

安全与隐私边界：
- **不发送用户名与密码**：点击前即剥离 `@` 之前的部分，仅按域名查询；接口不读取授权码、密码或 OAuth 令牌。
- **内网域名不外泄**：`.local` / `.internal` / `.lan` / 私网 IP 等内网域名不会向公网 Autoconfig 或 Thunderbird ISPDB 发起请求。
- **拒绝明文配置**：自动过滤 `socketType: plain` 与 POP3 `STARTTLS`，优先选择隐式 SSL/TLS，且公网 XML/SRV 不允许指向 `localhost` 或私网地址。
- **先预览再应用**：探测结果只做卡片内预览，**不会自动保存或自动发凭据测试**；确认应用且目标服务器发生变化时，会自动清空旧授权码，防止旧密码发往新服务器。

### 常用邮箱预设

| provider | IMAP | SMTP |
|---|---|---|
| `qq` | imap.qq.com:993 (SSL) | smtp.qq.com:465 (SSL) |
| `exmail` | imap.exmail.qq.com:993 (SSL) | smtp.exmail.qq.com:465 (SSL) |
| `163` | imap.163.com:993 | smtp.163.com:465 |
| `126` | imap.126.com:993 | smtp.126.com:465 |
| `sina` | imap.sina.com:993 | smtp.sina.com:465 |
| `aliyun` | imap.aliyun.com:993 | smtp.aliyun.com:465 |
| `gmail` | imap.gmail.com:993 | smtp.gmail.com:465 |
| `outlook` | outlook.office365.com:993 | smtp.office365.com:587 (STARTTLS) |
| `icloud` | imap.mail.me.com:993 | smtp.mail.me.com:587 (STARTTLS) |

### 完整配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `provider` | 无 | 服务商预设名（内置或 `serverPresets`），自动填 imap/smtp 地址；手填端点时不写，显式写的 host/port/secure 始终优先 |
| `user` | 必填 | 登录邮箱地址 |
| `password` | 必填* | 授权码/应用专用密码；*也可用环境变量 `DSH_EMAIL_PASSWORD` |
| `senderName` | 无 | 发件显示名：只改收件人看到的名称，发件地址仍是 `user` |
| `authUser` | = `user` | 登录账号。别名 / SMTP 中继场景：`user` 是发件地址，这里填真正用于 IMAP/SMTP 认证的账号 |
| `authPassword` | = `password` | `authUser` 对应的密码；只有登录账号与 `user` 不同、且密码也不一样时才需要 |
| `imap.host/port/secure` | 按预设 | 收信服务器；无预设（自定义服务器）时直接填写（另有 connectionTimeoutMs/socketTimeoutMs 可调超时） |
| `smtp.host/port/secure` | 按预设 | 发信服务器；无预设时直接填写，设置页里主机留空沿用收信服务器主机 |
| `inboxFolder` | `INBOX` | 收发工具默认使用的文件夹 |
| `sendApproval` | `true` | 发信前弹确认（强烈建议保留） |
| `markReadOnOpen` | `true` | 打开邮件（网页读信或 `email_read`）后向服务器写已读；POP3 账号没有该状态，不受影响 |
| `maxBodyChars` | `20000` | email_read 正文截断上限（1000–200000） |
| `accounts` | 无 | 具名账号表；账号级字段覆盖顶层简写 |
| `accountsYaml` | 无 | 账号映射的 YAML 文本，由设置页的卡片编辑器写入；非空时覆盖 accounts |
| `clientId` | 内置社区应用（见下） | OAuth2 账号的应用（客户端）ID：留空即用插件内置的公共客户端，填了则覆盖内置值（账号级也可覆盖顶层简写） |
| `oauthFlow` | `device` | OAuth2 账号的登录方式：`device` 正常登录（Outlook 设备码；Gmail 用自己的 Desktop app 客户端），`thunderbird` Thunderbird 兼容模式（借用 Mozilla 的应用身份，Outlook 与 Gmail 均可；仅当正常登录被学校或公司拦截时才用，见下文） |
| `authKind` | 按 provider 派生 | 认证方式覆盖，取值 `oauth2` / `password`。缺省时按 provider 与 IMAP 主机派生；仍能用应用密码连 Exchange Online 的混合或本地租户可钉 `password`。设置页卡片的「认证方式」选择器即写此键 |
| `serverPresets` | 无 | 自定义服务商预设的 YAML 文本（键=预设名，值含 `label?`/`imap`/`smtp`）；只存端点、不含凭证，设置页下拉会列出预设名并把端点预填进账号卡片，改预设不会重连已建立的连接 |
| `defaultAccount` | 单账号时自动 | 工具省略 account 参数时使用的账号（多账号必填） |
| `downloadDir` | 会话工作区下 .dsh-email-downloads（回退 $DSH_HOME/email-downloads） | email_attachment 的落盘目录；显式设置后固定 |
| `maxAttachmentBytes` | 20 MiB | 原始发信附件合计与下载单附件的大小上限（1 KiB–512 MiB）。可在「邮箱账号 → 附件大小上限」设置。[草稿和服务商限制](DRAFTS.md#存储与范围)也适用 |
| `idleTimeoutMs` | `60000` | IMAP 空闲连接回收时间（连接复用，连续操作更快） |
| `bodySearchFallback` | `true` | 服务器搜索无结果时，回退到客户端扫描最近邮件的正文 |
| `bodySearchLimit` | `30` | 正文回退扫描的邮件数量（5-200） |
| `proxy` | 无 | 连接代理，如 `http://127.0.0.1:7897`；省略时按 `HTTPS_PROXY`/`ALL_PROXY` 与 `NO_PROXY` 判断，见下文「代理」 |

### 代理

网络必须经代理才能连上邮箱服务器时（例如 Gmail 在部分网络下直连不通），在账号上写 `proxy`：

```yaml
- id: tool-email
  config:
    provider: gmail
    user: you@gmail.com
    password: 应用专用密码
    proxy: http://127.0.0.1:7897   # 省略协议即按 http CONNECT 处理
```

- 支持 `http`（CONNECT）、`https`、`socks4`、`socks4a`、`socks5`、`socks5h`；账号级 `proxy` 覆盖顶层简写，多个账号可以各不相同。
- 不写 `proxy` 时依次读取环境变量 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`（大小写皆可），并遵守 `NO_PROXY`；都没有就是直连。
- IMAP 交给 imapflow 自带的代理实现，SMTP 由插件先建立 CONNECT / SOCKS 隧道、再由 nodemailer 起 TLS；证书校验始终针对真实邮箱主机，而不是代理。
- 只影响本插件的连接，不动系统代理；POP3 收信暂不支持代理。

## 第一步：拿到授权码

各邮箱都要求用「授权码/应用专用密码」而不是登录密码：

- **QQ 邮箱**：设置 → 账户 → 开启 IMAP/SMTP 服务 → 生成授权码
- **163/126**：设置 → POP3/SMTP/IMAP → 开启 → 新增授权码
- **Gmail**：开启两步验证 → 安全 → 应用专用密码
- **Outlook**：Microsoft 账户安全 → 应用密码（部分账号需先开两步验证）

## 安全须知

- **授权码就是你的邮箱钥匙**。它写在本机（profile 的 `cordis.patch.yml` 或 `settings.yaml`），请勿提交到任何 Git 仓库；更推荐用环境变量 `DSH_EMAIL_PASSWORD`。
- `email_send` 默认走 DSH 审批通道，没有审批界面时拒绝发信。主动启用且保存的可信规则仅在全部 To/Cc 匹配时跳过插件确认，详见[收件人规则](DRAFTS.md)；宿主的其他权限仍生效。
- **Full Access** 模式的宿主审批策略为 never。需要逐次审批的旧发信路径仍会被拦截；可切换访问模式，或使用新草稿页手动核对并确认。`sendApproval: false` 是关闭所有插件发信确认的全局选项。
- 本插件不做任何联网上报，凭证只在内存中用于连接你的邮箱服务器。

## Outlook OAuth2（设备码登录）

微软已经对 Exchange Online 关闭了用户名+密码的 basic auth：个人 outlook.com 与绝大多数租户现在只能用 OAuth2。本插件支持设备码（device code）流程，IMAP 与 SMTP 双端共用同一份 token，过期自动刷新。

**内置的应用 ID 是哪来的**：设备码登录必须先有一个"应用注册"，而让每个用户自己注册一次实在太麻烦——所以插件内置了一份：`15dcd5aa-00dd-487f-82d7-1d2b2c299e14`，由贡献者 [gurio-wine](https://github.com/gurio-wine) 在 [PR #13](https://github.com/STARDUSTLC666/dsh-email/pull/13) 注册，并授权本项目内置使用，在此致谢。代价也要说清楚：微软同意屏上显示的是**他的应用名**（企业安全团队可能因此拒绝授权），登录日志与 telemetry 会归到**他的租户**（含你的 UPN）；哪天他删掉这个应用，所有没填自己 ID 的账号会同时登不上，报错还只是一句"clientId 可能填错了"。**想完全自主就注册一个自己的（免费，约 10 分钟）填进卡片覆盖内置值；留空则一直用内置的。**

**换成自己的应用（可选，免费，约 10 分钟）**：

1. 打开 [Entra 管理中心](https://entra.microsoft.com/) → **应用注册（App registrations）** → **新注册**。
2. **受支持的账户类型**选「任何组织目录中的账户 **以及** 个人 Microsoft 账户」——这一项决定了个人 outlook.com 能不能登录，选错会报 `AADSTS700016` 或 `AADSTS50020`。
3. **重定向 URI** 留空（设备码流程不需要）。点注册。
4. 在概览页复制 **应用程序(客户端) ID**，这就是要填的 `clientId`。
5. 左侧 **身份验证** → 页面最下方 **允许公共客户端流** 设为 **是** 并保存。不开这一项，登录会报 `AADSTS700028` 之类的"未开启设备码流"错误。
6. 左侧 **API 权限** → 添加权限 → Microsoft Graph → **委托的权限**，勾上 `IMAP.AccessAsUser.All`、`SMTP.Send`、`offline_access`（最后这个是拿到 refresh token 的关键，少了它每次过期都要重新登录）。个人租户一般无需管理员同意；企业租户可能需要管理员点一次「授予同意」。

**填进插件（覆盖内置值）**：设置页 → 邮件 (dsh-email) → 该账号卡片的「应用（客户端）ID」栏（卡片会显示当前生效的是哪个应用；留空即继续用内置的社区应用）；或者写在 YAML 里（账号级 `clientId`，也可写在顶层作为所有账号的默认）。

**登录**：卡片上点「登录 Microsoft 账号」→ 面板给出一个 `microsoft.com/devicelogin` 链接和一段代码 → 在浏览器打开链接、输入代码、完成授权 → 面板轮询到成功后即显示「已登录：你的地址」。之后收信与发信都用这份 token。

**注意事项**：

- 企业租户可能还需要管理员在 Exchange 管理中心开启该邮箱的 **IMAP** 与 **SMTP AUTH**。没开 SMTP AUTH 时的典型症状是：收信一切正常，发信被拒。
- token 与签发它的应用 ID 绑定：换了 `clientId` 会被判为"换了应用"，需要重新登录（这是有意的，避免拿旧应用的凭据去撞新应用）。内置应用是所有没填 `clientId` 的账号共用的一份：将来某个版本把它换成项目自己的注册时，这些账号也会需要重新登录一次。
- 如果你的租户是混合或本地部署、SMTP AUTH 仍然开着，用应用密码也能连：在卡片的「认证方式」里选「密码 / 授权码」即可，不必走 OAuth2。

### Thunderbird 兼容模式（仅当正常登录被拦截时）

**什么时候才开**：仅当正常登录被学校或公司拦截时——例如提示需要管理员批准、应用未获授权。部分组织只允许同意已验证发布者或管理员预先批准的应用，Thunderbird 往往已在其中获批，这时插件内置的社区应用（或你自己注册、未经批准的应用）会被拒绝，而 Thunderbird 兼容模式可能可以通过。正常登录能用时不要开：它借用 Mozilla Thunderbird 的应用身份，可能违反服务商条款，随时可能失效（见下方「风险与合规」）。

**怎么开**：

- 界面：设置页 → 邮件 (dsh-email) → OAuth 账号卡片（Outlook 或 Gmail）→ 展开「高级设置」→ 勾选「Thunderbird 兼容模式」。开关只在 OAuth 卡片上出现；开启后登录面板会显示一行「当前使用 Thunderbird 兼容模式（可在高级设置中关闭）」，高级设置默认展开。切换后需要重新登录。
- YAML：账号级写 `oauthFlow: thunderbird`；也可以写在顶层，作为所有账号的默认值。关闭即删掉该键（或写 `device`）。

```yaml
- id: tool-email
  config:
    provider: outlook
    user: you@yourcompany.com
    oauthFlow: thunderbird
    # 或多账号时写在某个账号上：accounts: { work: { provider: outlook, user: …, oauthFlow: thunderbird } }
```

**Outlook 账号：它做了什么**：

1. 插件使用 Mozilla 为 Thunderbird 注册的公共客户端 ID `9e5f94bc-e8a4-4e73-b8be-63364c29d753`。
2. 点击登录后，面板给出一条微软授权链接（插件不会替你打开浏览器）；在浏览器里打开它完成登录，同意页显示的应用名是 **Thunderbird**。
3. 授权完成后，浏览器回调到 `http://localhost:<随机端口>`（与 Thunderbird 相同；插件在同一端口同时监听 `127.0.0.1` 和 `::1`，本机没有 IPv6 时只用 `127.0.0.1`）；浏览器和 DSH 在同一台机器时，插件在本机接收回调，换取 access token 和 refresh token，面板自动更新。浏览器在另一台机器上时见下方「浏览器不在 DSH 本机时」。
4. token 存入原来的 `oauth2-tokens.json`，IMAP / SMTP 共用，过期后靠 refresh token 自动续期。

**Gmail 账号**：

- 开启后无需填写自己的 Google 客户端 ID：插件使用 Mozilla 为 Thunderbird 注册的 Google 桌面应用客户端（ID `406964657835-aq8lmia8j95dhl1a2bvharmfk3t1hgqj.apps.googleusercontent.com`，连同 Mozilla 源码里公开的客户端密钥），授权码 + PKCE，授权页显示的应用名是 **Thunderbird**。
- 回调地址为 `http://127.0.0.1:<随机端口>`（与 Thunderbird 相同，按 Google 建议用 IPv4 回环地址）；浏览器不在本机时同样可以粘贴回调地址。
- 卡片里已填了自己的 Google 客户端 ID 时，它优先于 Thunderbird 的内置 ID（与 Outlook 相同）；清空后才会使用内置 ID。
- 用自己客户端登录得到的令牌和 Thunderbird 兼容模式登录得到的令牌互不通用：切换开关后需要重新登录。

**与设备码模式的差异**：

- **登录在浏览器里完成，浏览器须能直连服务商**：浏览器必须能直接访问 `login.microsoftonline.com`（Gmail 为 `accounts.google.com`）。账号的 `proxy` 只作用于插件自己的连接，**不作用于浏览器**；只能通过代理上网时，需要让浏览器本身能访问微软登录页。
- **租户审计日志显示为 Thunderbird**：这次登录在同意页和租户审计日志里归属 Thunderbird，而不是插件或社区应用。
- **切换开关或改 `clientId` 都需重新登录**：token 绑定应用 ID。切换 `oauthFlow`，或改动 `clientId`，都要重新登录一次。

#### 浏览器不在 DSH 本机时

回调地址 `http://localhost:<端口>`（Google 登录为 `http://127.0.0.1:<端口>/oauth/google/callback`，Gmail 的 Thunderbird 兼容模式为 `http://127.0.0.1:<端口>`）指向的是**打开浏览器的那台机器**。DSH 跑在服务器 / 另一台电脑上时，授权完成后浏览器会显示「无法连接」/「拒绝连接」之类的错误页——这是正常的，授权码已经在地址栏里了：

1. 复制浏览器地址栏里的**完整地址**（形如 `http://localhost:53682/?code=…&state=…`，微软有时会显示成 `https://localhost/?code=…`）。
2. 回到 DSH 设置页，粘贴到登录面板的输入框，点「提交回调地址」。
3. 插件用地址里的 `state` 核对它确实属于这次登录（主机名、端口、http/https 不做比对，微软改写成 `https://localhost` 也能用），再在本机兑换令牌。地址不对、`state` 不匹配或缺授权码时面板就地提示，登录继续等待，可重新粘贴。
4. 一次登录 10 分钟内有效，过期需重新发起。

该地址含一次性授权码，受 PKCE 绑定（只有发起这次登录的 DSH 能兑换），但仍请勿分享或贴到别处。

**已知限制**：插件不额外核对「浏览器里登录的是不是卡片里填的那个地址」（设备码模式同样不核对）。如果浏览器里登录的是另一个账号，地址不一致会在 IMAP 登录阶段失败。Gmail 登录（含 Thunderbird 兼容模式）会核对 Google 返回的已验证邮箱，不一致时不保存令牌。

**风险与合规**：

- 这是**借用 Mozilla 为 Thunderbird 注册的应用身份**（Microsoft 与 Google 两份），不是插件自己的注册，可能违反服务商条款。Thunderbird 的源码（`mailnews/base/src/OAuth2Providers.sys.mjs`）在注册表注释里明确写着：`Don't copy these values for your own application - register one for yourself!` 本功能与该注释的意图相悖，请自行评估是否在合规上可接受。
- 若 Mozilla 注销或变更该注册，此模式会立即失效，需要改用其他登录方式。同一段注释也说这份硬编码注册（甚至注册本身）将来会被动态注册取代而消失，所以它不是一个可以长期依赖的稳定身份。
- 若组织的安全团队要求可审计的自家应用，应改用自备应用：Outlook 填自备 Entra 应用 ID（见上文「换成自己的应用」），Gmail 填自建的 Google Desktop app 客户端。
- 请只在你自己有权访问的邮箱上使用。

**仍然失败怎么办**：

1. 先确认不是组织专门封禁了 Thunderbird；可请管理员在 Entra 中检查企业应用与同意策略。
2. 有些租户需要管理员对该应用授予同意（admin consent），这种情况只能由管理员处理。
3. 确认浏览器里登录的账号就是卡片里填的地址。
4. 仍不行，退回自备已获批准的 Entra 应用 ID：把 `oauthFlow` 改回 `device`（或不写），并填入管理员批准的 `clientId`；该应用须在「身份验证」里开启「允许公共客户端流」（设备码流程恰恰依赖这一项，否则报 `AADSTS7000218`）。若想用自己的应用走浏览器登录（`oauthFlow: thunderbird` + 自填 `clientId`），还需为「移动和桌面应用程序」平台登记重定向 URI `http://localhost`，否则报 `AADSTS50011`。

## 已知限制

- **OAuth2 支持 Outlook / Exchange Online 与 Gmail**：Outlook 可使用内置社区应用或自己的公共客户端；Gmail 需创建自己的 Google Desktop app 客户端，详见新增功能说明（仅当正常登录被拦截时，可在高级设置里开 Thunderbird 兼容模式）。既有应用密码账号保持兼容，是否可用取决于账号政策。
- **搜索的匹配数**：`searchSource: "server"` 时，`count` 表示服务端候选数，显示的每封都经过信封复核。`hasMore` 为 `true` 表示已核实下一页至少有一封，`false` 表示候选已核完。达到核验上限且未找到下一页匹配时省略此字段。正文回退只检查最近 `bodySearchLimit` 封，`bodyScan` 记录实际覆盖范围。
- **正文搜索**：服务器端只搜 subject / from / to / cc；多数服务器（如 QQ）的 IMAP `TEXT` / `HEADER` 搜索不可靠，无结果时回退到最近 `bodySearchLimit` 封的正文扫描（较慢，可用 `bodySearchFallback` 关闭）。
- **附件**：内嵌图片暂不支持单独下载；附件定位失败会直接报错而不是下载错误文件（安全默认）。
- **密码落盘**：设置页保存的授权码以明文写在本机 `settings.yaml`（secret 标记只保证它不进日志 / 导出 / 诊断，不做磁盘加密）。请勿把 `settings.yaml` 交给不信任的人。
- **OAuth2 token 落盘**：文件为 `$DSH_HOME/data/dsh-email/oauth2-tokens.json`，不随设置导出。0.16.2 起，**Windows 使用当前用户的 DPAPI 加密**，无需设置额外密码；首次读取旧的有效登录数据时自动原位迁移，不留下明文备份。系统 PowerShell / DPAPI 不可用时不会回退写明文；损坏、未知格式或无法解锁的文件保留，并提示恢复操作。macOS / Linux 仍使用明文 JSON，写入以权限 `0600` 的临时文件原子替换，不把这等同于磁盘加密。DPAPI 不隔离同一 Windows 用户运行的其他程序；换设备 / 系统账号需要重新登录，旧版插件也无法读取新的加密格式。遇到解锁问题时，先妥善保留并移走旧文件，再重新登录；请勿分享令牌文件。token 与应用 ID 绑定，换 `clientId` 需重新登录；删除账号只清理该账号的 token。
- **本地改动会被 `pnpm install` 还原**：如果你是直接改 `node_modules/dsh-email/` 里的文件做本地部署，任何一次 `pnpm install` 都会把它还原成 registry 上的版本（例如 0.10.7）；要长期保留请改成从本地路径或 Git 提交安装。

## 开发

```sh
pnpm install
pnpm run build   # tsc → lib/
pnpm test        # 构建 + 离线测试，无需真实邮箱
```

`src/index.ts` 只负责组合插件。`runtime.ts` 管理动态设置、账号连接池和网页/工具各自的监视游标；`tools.ts` 接线十个工具的执行逻辑；`tool-contract.ts` 集中维护参数、输出 schema 和中文渲染；`approval.ts` 管理发信审批。IMAP/SMTP 传输仍由 `mail-client.ts` 负责，网页路由由 `web.ts` 负责——设置页的账号卡片编辑器要的解析、序列化（保留注释、保住已存授权码）和自定义预设快照也在这里。

测试覆盖动态配置换池、卸载释放、取消信号与工作区透传、工具/网页游标隔离、账号卡片序列化与预设解析，以及审批拒绝时不会进入发送执行。测试用内存客户端替代邮箱连接。

## 协议

MIT。这是一个社区插件，与 DeepSeek 官方无关；`@deepseek-ai/*` 为官方保留命名空间。

## 相关插件

- [dsh-slack](https://github.com/STARDUSTLC666/dsh-slack) — Slack 通知/收件箱
- [dsh-dingtalk](https://github.com/STARDUSTLC666/dsh-dingtalk) — 钉钉群通知（零依赖）
- [dsh-email](https://github.com/STARDUSTLC666/dsh-email) — 邮件八件套 + Web 设置页 + 新邮件弹窗

### 在界面选择代理

打开“邮箱账号”的连接方式：跟随全局或环境设置、直接连接、自定义代理。直接连接会忽略代理环境变量；自定义代理地址支持 http/https/SOCKS，保存后不回显，留空可保留已有值。YAML 中 `proxy: direct` 同样表示直连，清除账号 proxy 覆盖则重新继承。POP3 收信不经过这个代理；AgentMail 使用自己的 HTTP API。

可信回复免审默认关闭；只有主动开启 allowTrustedReply 且全部实际 To/Cc 匹配可信免审规则时才跳过插件确认。禁止规则和宿主权限仍生效；也可使用草稿页手动预览发送。

## 局域网与远程设置

DSH 已绑定局域网地址时，在浏览器中完成 DSH 登录，再打开「设置 → 邮件」即可添加、编辑和测试账号。无需放开旧接口，也无需额外开启不安全的远程开关。公网或不可信网络部署请使用 HTTPS。

页面使用 DSH 官方连接服务的 `/api/dsh-email/settings` 接口；宿主负责会话认证，插件保留同源与请求类型检查。旧的 `/_dsh/dsh-email/settings` 和 `/_dsh/dsh-email/assets/whale` 接口已移除，鲸鱼图片通过认证接口 `/api/dsh-email/whale` 加载。手工调用设置接口也需要有效的 DSH 会话和 `x-dsh-email-settings: 1` 请求头；该请求头本身不提供登录权限。

## 账号保护与文件夹管理

当前原生宿主会把 accounts 映射投影为完整账号卡片，可继续编辑和删除；保存时保留全部已投影账号。旧宿主若只能显示空表单，则列出配置文件管理的账号名称、保留账号和继承凭据，只允许保存通用选项。新增卡片不能悄悄覆盖未显示的原账号；这类账号请在原 accounts 配置中编辑，先备份并核对共享服务器、凭据及 OAuth 配置。

在收发邮件页选择 IMAP 账号，打开“管理文件夹”，可以创建、重命名自建文件夹。清空先显示账号、路径及邮件数量，再单独确认；仅处理当时确认的 UID，新到邮件不包含在本次清空。需要 UIDPLUS，单次最多 2000 封。删除只支持空的自建叶子文件夹；系统文件夹和父目录受保护。模型调用四个 email_folder_* 工具也单独确认，不由 sendApproval:false 免除；无法确认时不执行。永久操作结果不确定时先在邮箱核对，不自动重试。真实远程服务器的并发行为仍需实号验收。
