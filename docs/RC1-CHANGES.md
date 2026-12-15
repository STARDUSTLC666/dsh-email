# 1.3.5 贡献范围

本次贡献以 upstream/main d9d6137（上游 1.1.4）为集成基线，汇总此前本地 1.2.0 与 1.3.0–1.3.5 的产品修改。rc.1 支持已在上游发布，本次继续保留。

## 模块职责

- providers / autodiscover：集中服务商预设与无凭据服务器发现。
- network / proxy：统一 IMAP、SMTP、POP3、OAuth、Graph 和 AgentMail 的账号路线选择；只在认证前的连接就绪阶段考虑回退。
- file-access：允许目录、文件身份复核、单句柄读取与不可变字节快照；独立下载路径避免同名覆盖。
- approval / outgoing-coordinator / draft-store：统一认证调用、一次性许可、收件人策略、持久 requestId 和 uncertain 去重。
- microsoft-graph / oauth2 / runtime：可选 Outlook Graph 发信、独立登录身份、加密存储、轮换刷新与提交前复核。
- tools / draft-web / schedule-tool / mail-tasks：工具、回复、草稿、定时和邮件任务共用发送链。
- settings / web / templates：网络继承、允许文件根、能力状态、独立 Graph 授权、中性提交提示和折叠追踪详情。
- skills：随包注册 send-email / check-email，并保留可选技能服务缺失时的工具降级。
- lib：由构建命令生成并提交，与源码和模板对应。

## 保留的上游改进

保留 markRead:false、POSIX 可选 AES-256-GCM 与离线迁移、Windows DPAPI 不重复写盘、Outlook 登录方式选择、更新依赖 0.2.12，以及原锁文件和发布流程。上游仍开放的 EWS / Exchange Graph 分支不属于此次主线集成。

## 验证与交接

完整 1205 项测试通过。安装、回退、配置与历史实机边界见 [安装说明](RC1-INSTALL.md)、[Graph 配置](GRAPH-1.3.0.md) 和 [验证记录](RC1-TEST-REPORT.md)。原主题、字体、六标签工作台和受保护 OAuth 测试保持上游行为。
