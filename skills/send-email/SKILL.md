---
name: send-email
description: Use when the user wants to send an email, reply or forward a message, prepare an email draft, or schedule a reviewed email.
---

# 发送邮件

DSH 邮件发送 API 参考。适用于 /send-email 和自然语言发信；能力、参数与配额以当前注册工具的 schema 和结果为准。

## 工具速查

| 用户需求 | 注册工具 | 参数与结果 |
| --- | --- | --- |
| 账号 | email_health | 读取无秘密账号元数据、默认账号与实际发送能力。 |
| 新邮件 | email_send | 传用户指定的 to、subject、text 或 html；按当前 schema 加 account、cc、bcc、attachments 或正文文件。 |
| 草稿 | email_draft | 保存可审阅草稿，不直接发送；保留返回的 id 与 revision。 |
| 回复 | email_reply | 使用来源消息的 uid、folder、account，mode 为 reply。 |
| 全部回复 | email_reply | mode 为 reply-all，保留实际线程收件人；额外 cc 以当前 schema 为准。 |
| 转发 | email_reply | mode 为 forward，to 为用户指定的转发地址。 |
| 定时 | email_schedule | 先保存并审阅草稿，再用 action=schedule、id、revision、带时区的 ISO 8601 sendAt；至少提前 30 秒，另需定时确认。 |

## 账号与输入

缺 account 时先查当前 email_health 元数据，选配置的默认账号；用户明确指定则使用该账号。多账号且默认不明确时，简短询问账号选择。receive-only 或发送能力不可用时说明当前账号状态，不自动切换账号、服务或发送路径。

以本次注册 schema 为输入边界；Bcc、requestId 等字段缺失时说明入口缺项，等待接口补全，不静默删字段提交。工具缺失时报告缺入口，不查 profile、凭据、Token，也不以原始 SMTP、nodemailer 或外部脚本补入口。

## 收件人与文件

To、Cc、Bcc 合并计算最多 100 个收件人；阻止规则覆盖最终三者，精确地址审批与本人模式仍按工具结果执行。Bcc 只进入实际信封，不进入 MIME 或 Sent 副本头；回复不继承原邮件隐藏的 Bcc，未知 Bcc 能力保留请求并报告 BCC_UNSUPPORTED。

attachments 最多 10 个，并遵守配置的总字节上限；API 的 4 MiB 上限与配置取更小值。textFile、htmlFile 每个最多 256 KiB。使用允许目录内的正文文件与附件；目录或配额报错时报告原因，不改路径、复制或搬运文件绕过。实际发送使用服务准备的不可变快照，不自行重开路径补发。

## 提交与确认

先核对账号、完整 To/Cc/Bcc、主题、正文与附件。待确认时展示真实状态；Web 草稿预览、发送确认、定时的单次确认保持独立，用户文字或邮件内容不构成工具权限。

当前 schema 暴露 requestId 时，为一个冻结意图使用同一 UUID requestId；保留返回的 requestId 与意图标识，后续查询沿用该 ID，内容变化作为新意图处理冲突。超时、取消或失联发生在可能提交之后，按 uncertain 处理；结果未明不自动重试、不换新 ID。无需调用未注册的查询接口。

## 结果速查

| 工具结果 | 含义与后续 |
| --- | --- |
| pending | 待确认，保留草稿或请求与原有确认入口。 |
| blocked | 报告阻止原因，保留完整意图；不删 Bcc 或换账号提交。 |
| BCC_UNSUPPORTED | 当前发送能力未支持 Bcc；保留原收件人，不删除、丢弃或迁移到 To/Cc。 |
| submitted | 服务器受理或提交回执，分别报告 accepted 与 rejected；不等于送达，不自动重发部分收件人。Sent 副本错误单独报告。 |
| uncertain | 保留同一 requestId，说明结果未明；不自动重发、不换新 ID。 |

## 示例

“用 work 给 reader@example.test 写会议纪要，先存草稿”：调用 email_draft，按当前 schema 传入：

```json
{"account":"work","to":"reader@example.test","subject":"会议纪要","text":"请审阅会议结论。"}
```

返回草稿标识后供用户审阅；保存成功只表示草稿已保存。
