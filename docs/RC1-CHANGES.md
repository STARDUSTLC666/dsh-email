# 修改文件清单（相对上游 main / dsh-email 1.1.0）

工作方式：在上游仓库的独立副本上开分支 `feat/dsh-0.2.2-rc1-support` 修改，**业务运行时零改动**：`src/`、`lib/` 下的邮件逻辑、配置结构、交互、UI 一行未改。

| 文件 | 修改 | 原因 |
| --- | --- | --- |
| `package.json` | `engines.dsh`: `>=0.2.2-rc.3` → `>=0.2.2-rc.1` | rc.1 安装闸门只认这一条；rc.3 仍满足该范围，同一包在 rc.3 上也合法 |
| `README.md` | 第 91 行「宿主要求」同步为 `>=0.2.2-rc.1` | 与 manifest 保持一致，避免用户按旧下限判断 |
| `README.en.md` | 第 91 行 `Requires DSH >=0.2.2-rc.1` | 同上 |
| `docs/REFERENCE.zh.md` | 「插件更新」小节：需要 DSH 0.2.2-rc.1 或更新版本 | 更新控件依赖的宿主能力在 rc.1 已具备 |
| `docs/REFERENCE.en.md` | 同上（英文） | 同上 |
| `docs/WORKBENCH.md` | 改为「优先使用 rc.3 起提供的 ui-primitives，宿主未提供时自动回落自带实现」 | 如实描述 rc.1 下的实际降级路径 |
| `test/theme-motion-adaptation.test.mjs` | 第 147-148 行断言由 `>=0.2.2-rc.3` 改为 `>=0.2.2-rc.1`（用例标题同步） | 该用例断言的正是本次有意调整的声明；其余断言（`dsh.client.inject`、更新页脚、窗口外框变量、拖拽排除属性）原样保留 |
| `CHANGELOG.md` | 顶部新增「未发布 Unreleased」条目 | 说明放宽下限的依据与「运行时代码未改动」 |
| `templates/style-switcher.js` | 第 2 行头注释 `>=0.2.2-rc.3` → `>=0.2.2-rc.1` | 头注释是对宿主版本下限的对外声明，与 manifest 下限矛盾；改为 rc.1 后与 `package.json` 一致（只改注释，不改任何逻辑） |
| `templates/themes-and-motion.css` | 第 2 行头注释同上 | 同上 |
| `docs/VALIDATION.md` | 顶部索引新增「未发布 / DSH 0.2.2-rc.1 兼容验收」条目 | 上游惯例是每个版本一条验收索引，本次兼容改动需要可追溯的验收记录 |
| `docs/validation/unreleased-rc1-compat.md` | 新增 | 本次 rc.1 兼容改动的验收记录：安装闸门、实机加载、UI 原语降级、设置读写、离线测试，以及明确列出未验证项 |
| `docs/RC1-COMPAT.md` | 新增 | 兼容矩阵 + 安装 / 回滚 / 排障 |
| `docs/RC1-AUDIT.md`、`docs/RC1-API-DIFF.md`、`docs/RC1-CHANGES.md`、`docs/RC1-INSTALL.md`、`docs/RC1-TEST-REPORT.md` | 新增 | 审计报告、API 差异清单、修改清单、安装回滚排障说明、分级测试报告 |
| `test/rc1-compat.test.mjs` | 新增（7 条用例） | 回归护栏：① manifest 下限用与宿主闸门同一套 `semver.satisfies(..., { includePrerelease: true })` 判定，承认 `0.2.2-rc.1`/`rc.3`/`0.2.2`/`0.3.0` 且拒绝 `0.2.2-rc.0`；② README（中/英）、REFERENCE（中/英）、WORKBENCH、CHANGELOG Unreleased 的版本表述必须与 manifest 一致，改回 rc.3 会失败；③ templates 两个源文件头注释不得再宣称 rc.3 下限；④ bundle patch 必须声明 `tool-email`/`dsh-email`；⑤ `dsh.client.inject` 不得硬依赖可选的 `ui-primitives`；⑥⑦ 在「无 ui-primitives 的宿主」下加载 `lib/client.js`，断言走自带兜底且 7 个控件齐备；在「有 ui-primitives 的宿主」下断言宿主原语优先 —— 兼容层本身因此有自动化回归守护 |

## 未改动的部分（有意保留）

- `src/**`、`lib/**`：全部邮件业务、协议、OAuth、AgentMail、任务、草稿、通讯录、规则、UI。
- `cordis.patch.yml`：插件树插入方式不变。
- `package.json` 的 `version`：不改（上游发布脚本不接受 build metadata，且版本号属于上游发布决策）。
- `LICENSE`、作者版权声明、README 双语其余内容、`docs/` 原有文档。
- 上游 `test/loopback-oauth.test.mjs` 两条失败用例：在**未改动的上游基线**上同样失败，属上游 OAuth 时序问题，与 rc.1 无关，未擅自改动。
