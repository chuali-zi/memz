# CVE 模块状态

核对日期：2026-12-05（Asia/Shanghai）。[当前产品需求](../docs/cve-product-direction.md)以不完整的软件资产描述、相关历史公告和版本证据为首要用例。调用方仍可使用现有[结构化与树形接口](README.md)。

## 2026-12-05 模糊输入的本地检索与模型对照

`POST /api/cve/search` 在本地读官方已发布公告，最多返回五个 CVE，每条附匹配原因与可回查的来源。普通文字可查公告描述。组件及版本查询以服务启动时加载的维护清单为准。验证使用 Node 24.15.0、PostgreSQL 18.4 和临时数据库，CVE 回归 **166/166 通过，0 跳过**。

对照从官方快照 `1a94c9aa74fbdc2a41e532a2e4dc145c81e89239` 选出 11 条容易混淆的真实公告。100 条中英文查询由公开材料改写，其中 88 条有参考答案，12 条在这 11 份文档中无答案。走真实 HTTP 入口时，首位命中 69/88，前五命中 85/88，无答案题正确返回空 7/12。清单行与零散 JSON 两种写法在同一临时库找到了相同的公告。这里的质量指标只衡量固定集合和改写问题，真实维护者工单和生产全库性能待测。

预先选定的 13 题中，本地 HTTP 返回 38 个候选位置。将同一批公开标题与摘录交给百炼 `decision-model`，11 道有答案题由首位 10/11 提升到 11/11，前五仍为 11/11。两道无答案题，两组均答对 1 道。本次交互式对照合并为一次请求，客户端 439 毫秒，计 4,027 个输入 token。接口未提供实付金额。另一轮使用改写摘要，不经过 SQL，首位由 9/11 提升到 11/11。两轮结果分别记录。[HTTP 逐题对照](evidence/bulletin-http-decision-pilot.json) · [改写摘要对照](evidence/bulletin-decision-pilot.json) · [固定题集](evaluation/bulletin-cases.json)

执行 `node scripts/cve_bulletin_eval.js --official-repo <本地官方Git仓库>` 可复查 HTTP 结果。配置能创建测试库的 `CVE_TEST_DATABASE_URL`，使用 `--pilot` 可复查子集的排序和出处。省略 `--official-repo` 时评估公开的改写摘要。读服务默认全程本地处理。此次交互使用了本机套餐密钥，套餐适用于编程工具内发起的交互调用。[百炼决策模型](https://help.aliyun.com/zh/model-studio/token-plan-decision-model) · [套餐使用范围](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage)

## 2026-12-05 多维公告分类验收

HTTP、CLI、Node 客户端和 MCP 已接入多维分类。服务、CWE、技术栈均可直接作为第一入口。CVE 回归在 WSL 原生文件系统、Node 24.15.0 和 PostgreSQL 18.4 上 **145/145 通过，0 跳过**。用例覆盖双向选择、同一 CVE 经多来源去重、原文范围指针、多组件歧义、CNA 与 ADP 隔离、补充源、分页、更新、撤回和重复迁移。[接口及使用示例](README.md#从任一维度浏览公告分类)

另用官方固定提交 `1a94c9aa74fbdc2a41e532a2e4dc145c81e89239` 在临时 PG18.4 中重建仓库版本 `65f724d` 的旧结构。旧库共有 421,868 条记录，升级时执行当前 `db/cve_schema.sql`，耗时 123.2 秒。迁移后运行 `ANALYZE`，使用只读角色调用分类查询及 CLI。下表来自这份仅含 CVE Program 的 11 月 10 日快照。

| 已发布公告的分类覆盖 | 不同 CVE 数 |
| --- | ---: |
| 全目录（含标签信息不足的公告） | 402,712 |
| 有可辨识服务标签 | 262,648 |
| 有 CWE 标签 | 220,173 |
| 有来源支持的服务与 CWE 组合 | 150,667 |

复核覆盖时，对 `cve.catalog_memberships()` 中 `state='PUBLISHED'` 的行按 `kind` 计算 `count(DISTINCT cve_id)`，服务项另要求 `service IS NOT NULL`。服务标签共 98,649 个，CWE 标签共 820 个。按 `CWE-79` 浏览得到 31,986 条独立公告，选取服务分页第一项，从该服务和从该 CWE 两侧分别定位交叉分支，得到的完整叶子集合、证据和计数一致。

单客户端在同一临时库中依次读取根目录、技术栈、服务、CWE 和 CVE 的第一页，实测分别为 690、1,553、1,428、1,017、1,163 毫秒。它们是一次本地调用的观测值，高并发分位延迟尚未测量。测试结束后临时数据库已关闭和清理，本机持久库未执行此次升级。

## 2026-12-05 产品与运行状态

| 能力 | 已实现或已验证的边界 |
| --- | --- |
| 模糊软件描述与版本判断 | 首要用例已写入 PRD。现有查询按 CVE-ID 排序；版本随请求回显，natural_language 返回 501。真实语料相关性、发行版补丁适用性与并发性能指标均待验收。 |
| 自有软件清单补丁复核 | 本地 CLI 支持简短软件清单和 CycloneDX 1.5/1.6 的组件与已有告警。核对指定 CVE 的公开产品身份与版本声明，返回固定 observation、适用条件和修复来源。普通检索的版本排序另行验收。 |
| 官方主源持续更新 | 独立 Node 进程定期调用托管同步入口。失败有日志和有界退避；有 pending 时先完成固定提交再追新。状态可分别读取上游提交、本地抓取和完成核验时间。 |
| 读取过载 | 本机 HTTP 与可控连接池已验证四个读取占满后的 503、Retry-After、断连中事务的处理和恢复。未测生产吞吐。 |
| Windows 用户登录后拉起 | 提供可选任务注册脚本；PowerShell 5.1 已完成任务定义内存解析、预览和合成子进程的退出码及日志轮转检查。本次未注册用户任务，也未验证实际重启登录。 |

本地隔离验证使用 WSL 原生文件系统、Node 24.15.0 和 PostgreSQL 18.4。CVE 回归共 **108/108 通过，0 失败、0 跳过**，包括从清单文件经 CLI 到 PostgreSQL 和固定证据的检查。Windows 宿主的更新器测试另行覆盖强制退出外层进程后的子进程树清理。PG16 的 CI 与本地 PG18 是不同环境。

另取官方固定提交 `1a94c9aa74fbdc2a41e532a2e4dc145c81e89239` 中一份维护者指定的公告 `CVE-2022-41741` 导入临时库。清单写 `nginx 1.24.0` 时得到 `unknown / vendor_required`；补上 F5 后，公告含当前比较器无法解释的版本下界，得到 `unknown / unsupported_version_entry`。两次回查均与同一份原文、SHA-256、固定来源链接及三条引用一致。复验此例可将同一固定版本导入隔离库，按[清单命令](README.md#自有软件清单的补丁核查)提交上述两条输入及公告编号。该用例验证了诚实返回未知与证据回查，尚未测量真实召回率。

本次未在持久主库执行抓取或迁移。下文的 421,868 条及其提交仅对应 11 月 10 日的核验。长期运行、真实上游传播滞后、备份恢复仍需独立的运行证据。部署和故障信号见[持续更新与故障恢复](../docs/cve-persistent-runtime.md#持续更新与故障恢复)。

### 清单组件与补丁引用的证据归属

在临时 PostgreSQL 库中导入上述固定公告，用只读角色运行 `patch-review`。输入文件中两个同名同版本的组件分别有 `installation-a`、`installation-b` 两个 `bom-ref`，都已关联同一公告。用报告中的 `input_sha256` 重算文件摘要一致，组件指针分别还原到 `/components/0`、`/components/1`。删除第二个组件的公告关联后，只有该组件返回 `advisory_ids_required`。

两项复核均指向同一份官方原文，因发布者使用发行通道作为版本下界，结论保留 `unknown / unsupported_version_entry`。在 8 条符合归属的引用中，前三条预览均来自保留了产品声明的 CNA。报告的 JSON 指针在固定原文中分别指向 `references` 的第 1、2、3 号下标，逐条还原所得 URL 与预览一致。针对另一厂商链接占满预览、发行版回移以及同名组件归属的回归使用独立合成数据。[清单命令与结果字段](README.md#自有软件清单的补丁核查)

另在隔离的 PostgreSQL 18.4 中按正式 schema 装入 50,000 条合成当前记录和 50,000 条观测，原文 JSONB 平均 394 字节，装入后执行 `ANALYZE`。通过实际 `reviewInventory` 让 200 个组件各复核 5 个公告，合计 1,000 对组件与公告，共涉及 8 个不同编号。只执行了一次公告读取 SQL，返回 8 行，然后分别填回各组件。对该 SQL 运行 `EXPLAIN (ANALYZE, BUFFERS)`，1 个及 8 个编号分别用 `cve_records_id` 定位 1 行、8 行，再用 `observations_pkey` 读取对应原文。单次执行耗时分别为 0.043 ms、0.093 ms，重复相同 8 个编号为 0.062 ms。三次均为单连接热缓存，有 6、48、48 次共享缓冲区命中，`shared read` 均为 0。该测量只覆盖已点名公告的数据库读取，线上延迟和真实宽公告的开销仍待测量。

定稿在 WSL 原生 ext4、Node 24.15.0 与 PostgreSQL 18.4 上完成全部 **132/132** 项测试，0 项跳过。首次从 WSL 的 Windows 挂载盘运行时，私有目录权限检查失败，随后保留原检查并在 ext4 复跑。Windows 原生另有 **80 项通过、8 项因未配置测试数据库而跳过、0 项失败**。

## 2026-12-05 本机隔离故障演练

通过真实 CLI 启动更新器，在临时 PostgreSQL 18.4 创建独立 reader 和 ingester，用本地 Git 上游发布两次合成提交。移走上游后，更新器记录 `SOURCE_GIT_FAILED`，读者仍能查到已核验的提交 A。恢复上游后，从 `sync_retry` 到同一进程下一次 `sync_started` 实测 **30,009 毫秒**。更新器核验了提交 B 的两条记录，接到 SIGTERM 后输出 `watch_stopped` 并正常退出。自动回归另核对了 Git 对象、数据库中的原始记录、历史证据、清单哈希，以及重复处理 B 时的幂等性。测试结束后已关闭临时库和进程，未注册 Windows 服务或登录任务。

另复现了首次初始化缓存时进程退出会留下空目录、下次因 `UNOWNED_SOURCE_CACHE` 无法继续的问题。支持硬链接的卷现先写所有权标记，再原子发布 Git 指针。回归测试在三个初始化阶段实际终止子进程，并检查下一次运行能继续。无硬链接卷的回退条件与恢复限制见[首次建立来源缓存](../docs/cve-persistent-runtime.md#首次建立来源缓存)。

本次定稿在 WSL 原生文件系统、Node 24.15.0、PostgreSQL 18.4 运行 CVE 全套回归，**118/118 通过**。Windows 原生运行另有 **67 项通过、7 项因未配置测试数据库而跳过、0 项失败**。这些数字描述本次测试环境和数据，不代表生产负载或实际部署结果。

### 慢速传输和首次浅抓取中断

隔离环境中使用真实 Git 传输，把无进展预算缩短到 2.4 秒。持续约 7.96 秒的限速抓取记录 44 次进度并成功；传输途中停止发送数据，约 3.94 秒后返回 `SOURCE_FETCH_STALLED`，恢复上游后同一裸缓存约 8.00 秒完成重试。另一轮确认 Git 正持有 `shallow.lock` 且临时包已超过 512 KiB 时，对整个进程组发出 SIGKILL。重试在约 8.01 秒后取回与上游一致的提交。主缓存没有被遗留锁堵住；被强杀的一轮留下约 516 KiB 的专用下载目录，测试结束后清理。运行条件与文件系统限制见[持续更新与故障恢复](../docs/cve-persistent-runtime.md#持续更新与故障恢复)。

受更新器监控的标准 `sync-now` CLI 在 6.8 秒无进展预算下，通过约 11.43 秒完成了一次限速抓取、入库和完整核验。此项使用本地 Git 上游及一条合成数据。加入慢传与浅抓取回归后，WSL、Node 24.15.0、PostgreSQL 18.4 的 CVE 全套为 **126/126 通过，0 跳过**；Windows 原生另有 **75 项通过、7 项因未配置测试数据库而跳过、0 项失败**。

### 官方公共源复验（仅临时 Git 缓存）

从 11 月 10 日已核验基线 `1a94c9aa` 单独抓取它在官方历史中的直接子提交，耗时 2.88 秒。核对父提交、整树清单和变更文件的 Git blob 后，两个提交的 CVE 文件总数均为 **421,868**，其中 **1 条修改、0 条删除**。子提交的清单 SHA-256 为 `e9c39aa608870736f17906d9f87d4c4ffb92b74bf6a18a9f51dcd2063ddad9cd`。固定文件的内部 CVE 编号及 blob SHA 均与官方记录一致。本次只验证来源读取和增量识别，未写入 PostgreSQL。[官方固定提交](https://github.com/CVEProject/cvelistV5/commit/14b74f9eb2db677ceb2f38638de1cdbc4c683548)

另从同一历史基线试拉 12 月 5 日的官方 `main`。第一轮约 12 分钟后报 `SOURCE_GIT_FAILED`。新版在持续接收数据时越过 20 分钟。约 21 分钟后按测试范围主动取消，已接收约 3.81 MB。随后离线重算旧基线全部 421,868 条，清单 SHA-256 仍为 `48daa9e3932885c548e6d5ce4534476ca39b261a25895f08c656af56a7792d28`。两份临时测试缓存均已清理。这两次抓取均未完成当日快照核验。本机持久库的最后一次核验仍是 11 月 10 日。

### 12 月 5 日官方文件清单与隔离库增量复验

固定官方提交 `1fbbcfadc3ebe616d37f070d1a49634ae27456ea`（2026-12-05 07:38:34 UTC），按 Git 对象格式重算新增目录树的 SHA-1，与 11 月 10 日基线相同的子树复用原对象。根树为 `eb72530c766e9ecbf18697ad6f50cfa1d82ad05c`，`cves` 子树为 `9f68a6303c923ecca7455ce715de0f4465610e15`。按项目的 `hashInventory` 对路径、blob OID 和 CVE 编号计算清单 SHA-256，得 `a745f3a3762a0b575dc7af1c5495bf0f11559913c55f79d34b894800100cb78f`。[官方固定提交](https://github.com/CVEProject/cvelistV5/commit/1fbbcfadc3ebe616d37f070d1a49634ae27456ea)

| 11 月 10 日基线文件数 | 新增 | 修改 | 删除 | 路径及内容标识均相同 | 12 月 5 日文件数 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 421,868 | 16,933 | 8,870 | 0 | 412,998 | **438,801** |

在隔离 Git 仓库中，`git merge-base --is-ancestor` 验证 11 月 10 日基线是目标提交的祖先。两端独有提交数分别为 0 和 3,092。以上文件数由两份清单逐项比较，并用 Git 树差异独立复核。在 WSL 中调用项目的 `enumerateSource(repo, target, {baseCommit})`，得到同一清单摘要、25,803 条待导入路径和 0 条删除。文件清单提供校验公告原始字节所需的对象标识。发布状态取自公告正文，数据库在完整核验后更新 `completed` 断点。

另在临时 PostgreSQL 18.4 中，以本机缓存的 11 月 10 日固定提交从空库运行 `syncManaged`。844 个批次在约 397 秒内导入 421,868 条记录，其中 PUBLISHED 402,712 条、REJECTED 19,156 条。随后在独立只读事务中重跑 `verifySnapshot`，清单与历史摘要一致，当前记录均能定位对应观测，`pending` 为空。此步骤验证了从旧来源缓存重建基线的能力。

这次跨月复验在临时缓存中单独取得固定提交、目录树与缺失的公告对象。测试中的整包传输在约 16 分钟后只收到 2,627 个对象，从其前缀成功校验并保留了 2,500 个完整 blob。其余 23,303 个按组取得，每份都用原始字节重算 Git blob SHA-1，并核对文件内的 CVE 编号。分组中一次 Git 传输失败，重试时复用了此前校验的对象。两组 OID 的交集为空，并集与目标清单所缺的 25,803 个 OID 完全相同。随后逐份复读全部 **438,801** 个 blob，原始内容合计 **3,666,972,147 字节**，约 160 秒完成，每份的 Git SHA-1 均与固定树相符。分组下载仅用于本次隔离复验，正式更新器仍使用自己的 Git 抓取和重试逻辑。

将固定源交给原有 `syncManaged` 后，`enumerateSource` 与 `readSourceEntries` 读取真实 Git 对象，52 个事务批次完成跨月增量。用时约 60 秒，新增 16,933 条、更新 8,870 条，`stale`、`skipped` 均为 0。独立只读事务随后用约 7 秒复验完整清单和当前观测，`completed.verified=true`、`pending=null`。记录共 **438,801** 条，其中 **PUBLISHED 419,335** 条、**REJECTED 19,466** 条，累计保留 **447,671** 条历史观测。另取两份有修改的公告和一份内容相同的公告，分别比较数据库原文与固定 Git 原文的项目摘要。五次比对全部一致，旧观测仍能定位旧提交中的原文。

最后用正式 `prepareSource` 在独立受管缓存中联网抓取常规增量。首次准备的测试缓存缺少旧提交的 `deltaLog.json` 对象，抓取报 `SOURCE_GIT_FAILED`。从官方补齐原始对象并按 Git 哈希校验后重试成功。此次上游提交为 `29f65fd866618c96ba5b243f4718e4a877c01959`（2026-12-05 08:31:18 UTC），较上一快照多 6 次提交。联网拉取、重开缓存和读取 28 个变更公告约用 9.7 秒。随后在 WSL 中从该固定缓存运行增量导入，18 秒内完成新增 23 条和更新 5 条。独立只读事务复验后，总数为 **438,824**（PUBLISHED 419,358，REJECTED 19,466），历史观测为 **447,699**，清单 SHA-256 为 `f5126ec78f4b0e09486e97615c3fc9a03d332957b2103b28c873d733c4d64d6e`，`pending` 为空。这些时间分别对应固定测试环境中的一次抓取和一次导入。持久库未参与本轮测试。[官方固定提交](https://github.com/CVEProject/cvelistV5/commit/29f65fd866618c96ba5b243f4718e4a877c01959)

### Git 自动维护与抓取退出

一次 Linux CI 在清理中断恢复测试的 `cache.git/objects` 时收到 `ENOTEMPTY`。在 WSL ext4、Node 24.15.0 与 Git 2.53.0 中复跑原用例，默认配置下 100 次均通过，但 Git Trace2 记录到其中 23 次自动维护在父 `fetch` 退出后仍运行。降低测试仓库的 GC 阈值后，40 次中有 10 次失败，失败现场可见自动维护生成的 `info/refs`。这复现了后台维护与清理的竞争，原 CI 日志没有记录写入 `objects` 的进程。

受管抓取现让 Git 在前台完成已触发的自动维护。相同环境中，修复后默认配置 100 次、低 GC 阈值 40 次全部通过。低阈值测试的 Trace2 记录中，200 个维护相关子进程均先于父 `fetch` 结束。测试用的独立仓库在准备合成提交时也关闭了这一步的后台维护。[Git 自动维护进程设置](https://git-scm.com/docs/git-maintenance)

## 2026-11-09～10 持久全量主库实现

- 增加独立 `memz-cve` Compose 项目、PG16 `memz_cve` 库及 `127.0.0.1:5433` 入口。PGDATA 绑定 `D:\race\shujuku\data\cve\postgres`，来源缓存与私有随机凭据保存在被忽略的 `data/cve/`；不把数据、缓存或凭据纳入代码提交。reader / ingester / owner 分离，读取智能体使用 reader；reader 可读同步元数据，ingester 可追加 observations、维护 records/facets/source_files，但不能 UPDATE/DELETE 历史 observations。
- 增加托管 `full` / `sync-now`：自动获取官方 CVE Program bare 仓库，首次浅 fetch、后续增量 fetch，持续 `git cat-file` 读取固定 commit 的对象。默认500文件一个事务，原子写 observations、records、facets、source_files 与批次断点。pending 优先离线恢复原固定目标，完成后再执行一次 `sync-now` 追新。
- 增加完整 manifest 和当前证据一致性核验，核对数量、CVE/路径/blob 清单 hash、台账与 observation hash、records 与 observation normalized 一致性；成功后才前移 completed。删除、非祖先历史/历史回退和来源日期回退明确停止，`full` 不清库。
- 增加 HTTP `/api/cve/sync-status`、Node `readSyncStatus` 与第五个只读 MCP 工具 `cve_sync_status`。覆盖状态区分 `not_verified`、`partial_update`、`verified_at_last_completed_sync`；pending 时读取可能跨 commit，完成标记仅说明上次完成时的固定快照。树与同步状态计数复用 facets 的当前投影，避免为计数扫描宽来源 JSON；性能结论限于实际报告。
- 实际导入出现过 Docker/数据库中断，批次恢复保留已提交数据并继续固定目标；也出现过管理员批次命中15秒 SQL 限时。托管批次与完整校验改用事务内120秒预算，读取路径仍保留15秒预算；后续管理批次回归单独记录，未将先前失败报告当作通过。

## 持久全量主库的实际结果

首次官方公共全量基线已于 **2026-11-09 14:18:57.391 +08:00** 完成并核验。依据[归档全量结果](evidence/full-2026-11-09/full-result.json)（本机原始文件为 `artifacts/cve-full-work/full-complete-result.json`），`status=complete`、`mode=full`、`resumed=true`、`snapshot.verified=true`：

| 固定快照项目 | 实际结果 |
| --- | --- |
| 上游 | CVE Program 官方 cvelistV5；公开 CVE JSON，包含 REJECTED |
| Git commit | `4acc5defac150feb879b4f6200a66121deb4c76d` |
| 完整清单/当前记录总数 | **421,286** |
| PUBLISHED | **402,145** |
| REJECTED | **19,141** |
| inventory hash | `92bfb747e03317353390bda5637e5cfb8604470155c4b53292566740d723679f` |
| 完成时间 UTC | `2026-11-09T06:18:57.391Z` |
| 累计导入 | inserted/files 各421,286；updated/unchanged/stale/skipped 各0 |

最终 run_id=4 的单次运行计数为25,786项，表示最后恢复段；不能把这一段当作全库数量。首次进度日志最后输出218,500项后中断，数据库已提交批次恢复点为220,000，恢复日志随后从220,500继续；后续还有超时失败与固定目标续跑，最终以上述 completed 校验结果为准。此证据确认固定公开快照的本地覆盖，不包括未公开 RESERVED 详情，也不证明 NVD/GHSA/KEV/CIRCL 全量、实时上游最新或真实召回质量。

**2026-11-10 11:26:00.200 +08:00，真实 `sync-now` 已完成增量更新并重新核验全库。** [实际增量结果](evidence/full-2026-11-09/sync-now-result.json) 为 run_id=5、`status=complete`、`mode=incremental`、`resumed=false`、`snapshot.verified=true`；下表为 11 月 10 日当时最新的已完成快照，首次全量基线保留在上表：

| 增量后的固定快照项目 | 实际结果 |
| --- | --- |
| Git commit | `1a94c9aa74fbdc2a41e532a2e4dc145c81e89239` |
| 完整清单/当前记录总数 | **421,868** |
| PUBLISHED | **402,712** |
| REJECTED | **19,156** |
| inventory hash | `48daa9e3932885c548e6d5ce4534476ca39b261a25895f08c656af56a7792d28` |
| 完成时间 UTC | `2026-11-10T03:26:00.200Z` |
| 本次变更 | **新增582、更新807，共处理1,389个文件**；unchanged/stale/skipped均0 |

增量数量描述本次修改范围，421,868描述重新核验的完整快照；它比首次基线净增582个CVE。完成标记固定到上述commit与时间，不构成对其后上游提交的实时保证。

| 检查 | 当前结果 | 证据 |
| --- | --- | --- |
| 单元/PG/HTTP/MCP/托管源回归 | Node22.23.4、24.22.2、25.6.1各 **81/81通过，0失败/跳过/取消** | [Node22 TAP](evidence/full-2026-11-09/tests-node22.tap)、[Node24 TAP](evidence/full-2026-11-09/tests-node24.tap)、[Node25 TAP](evidence/full-2026-11-09/tests-node25.tap) |
| 管理批次预算调整后的定向回归 | **11/11通过，0失败/跳过/取消**；在上述81项报告后调整管理员超时并单独重跑，不把三版本报告说成调整后的全套重跑 | [实际TAP](evidence/full-2026-11-09/tests-admin-budget.tap) |
| 合成候选契约评测 | **16/16通过**；3条原创合成CVE、6条来源记录 | [候选评测](evidence/full-2026-11-09/evaluation.json) |
| 合成树/HTTP规模检查 | **4/4通过**；2000条原创合成CVE，单持有只读连接，每组1次热身+20次串行测量 | [树报告](evidence/full-2026-11-09/tree-evaluation.json)；不是421,286条真实全库性能测量 |
| 真实固定快照全量导入与校验 | **421,286/421,286，verified=true** | 上述实际完成结果；[本轮证据范围](evidence/full-2026-11-09/README.md) |
| 真实 `sync-now` 立即同步 | **complete，新增582/更新807，完整421,868项重新verified** | [实际增量结果](evidence/full-2026-11-09/sync-now-result.json)；commit与时间见上表 |
| Docker profile恢复、启停与持久读取 | **2026-11-10恢复原profile，CVE PG与原shujuku容器healthy，独立CVE容器stop/start成功；重启后421,868项、1999～2026共28年，8项HTTP及1项完整observation检查通过** | [实际重启后验证](evidence/full-2026-11-09/live-verification.json)；HTTP3100已运行，单次功能检查不是负载测试 |
| 本轮提交/推送与CI | **本机检查已完成；实际提交、推送及CI结果见Git日志和最终交付** | 不沿用历史提交和CI成功作为本轮结果 |

本轮 evidence 的归档范围和已知限制见 [full-2026-11-09](evidence/full-2026-11-09/README.md)。本轮跨版本回归、合成评测与真实全量完成是不同证据：前两者验证所列工程契约，后者验证固定上游快照的数量与当前证据一致性。

重启后实际验证生成于 `2026-11-10T03:28:44.317Z`，记录库大小 **4,348,476,439 bytes**；年份分组共28年（1999～2026），合计421,868项，与最新completed快照一致。8个HTTP请求均返回200，覆盖ready、同步状态、树根、ngix产品别名及1999/2014/2021/2026跨年份精确上下文；另读取并校验固定observation `334911`（CVE-2026-0001）的完整证据与hash。报告保留单次耗时；其中树根约9.51秒，不能把这些单次结果当作p50/p95、并发吞吐或生产SLA。

## 2026-11-10 的边界与未完成项

已建立上述固定提交的持久全量 CVE Program 主库，真实立即同步已完成并更新到421,868项；原Docker profile及基础服务已恢复，独立CVE容器stop/start后的跨年份、HTTP与完整observation持久读取已通过单次功能检查。没有完成生产部署、所有补充来源全量、备份恢复演练、长期自动调度或真实语料检索质量评测。合成正确性、固定规模延迟及本次真实全库单次功能检查不代表真实 Recall/Precision、全库并发性能或智能体任务效果；真实资料和问题集应冻结版本，测量召回/精确率、证据完整性、零结果、调用次数、响应字节与p50/p95。

未在 pentest-tools 注册或联调真实智能体任务；没有自动执行漏洞测试。目标产品/版本/配置仍由调用方读完整 observation 核实。自然语言模糊检索、embedding 与生态版本比较器尚未实现。旧实现和既有用户数据保留；恢复profile后原shujuku容器已正常启动。本次重启读取证明所列快照和功能当时可用，不能替代长期监控、故障恢复与备份恢复验收。

## 2026-11-09 检索树历史实现

以下为持久全量任务之前的检索树第一版记录；其中“本轮”仅指当时的树功能，不代表本次全量任务的实现或成绩。

- 增加无参数 capabilities，说明领域、可用/保留模式、调用顺序、例子与限制；CLI capabilities 不需要数据库连接。
- 增加按本地当前资料浏览的 stack → service → CWE 检索树，再用节点 context_query 取 CVE 候选。service 是 vendor/product/ecosystem 组合的不透明64字符十六进制键（SHA-256），区分同名服务；树支持绑定范围的游标、默认10/最多50和明确空结果指引。
- stack 下精确 product 筛选仅明确支持 ngix → nginx 别名；SQL 数据库与 CWE-89 SQL 注入分开。缺产品/缺 CWE 的来源保留 other/占位服务/unclassified 路径，不能把预设分类当作存在 CVE 的证据。
- 新增含 state 的 cve.facets、导航/产品/CWE 索引、records 同事务触发器和既有当前记录回填。已有无 state 投影可加列回填；树直接读 facets 并检查权威源状态，避免重复 JOIN 扫描。原始 observations 保持不变。升级必须重新 migrate 并补 reader SELECT facets、ingester SELECT/INSERT/DELETE facets，详见 README。
- context 增加 stack/service/mode，保留同一来源记录与服务投影的组合匹配；match 明确候选性质和命中来源；investigation 分开列出确定规则的核查建议与各来源信息缺口。来源引用保持固定 observation 身份。
- MCP 提供 cve_capabilities、cve_browse_tree、cve_read_context、cve_read_observation 四个只读工具；Node 客户端与 HTTP/CLI 覆盖对应流程。
- natural_language 仅保留接口，返回501 RETRIEVAL_MODE_NOT_IMPLEMENTED；没有 embedding、自然语言规划或通用版本受影响判定。CWE 提示是通用核查线索，不是 CVE 复现步骤。

## 2026-11-09 检索树历史验证记录

本轮跨 Node 完整回归、合成候选评测和树规模检查已取得下列实际结果。专用ingester角色已按README列出的权限实际验证导入成功。下方2026-11-08结果只属于树实现之前的历史基线，不能直接视作新增能力通过。文档调用示例也不构成真实目标智能体联调。

| 检查 | 本轮状态 | 证据要求 |
| --- | --- | --- |
| 单元/PG/HTTP/MCP 回归 | Node22.23.4、24.22.2、25.6.1各38/38通过，0失败/跳过/取消 | `node --test cve/test/*.test.js`；[Node22 TAP](evidence/tree-2026-11-09/tests-tree-node22.tap)、[Node24 TAP](evidence/tree-2026-11-09/tests-tree-node24.tap)、[Node25 TAP](evidence/tree-2026-11-09/tests-tree-node25.tap) |
| 文档示例与格式核对 | 3个PowerShell代码块解析通过；嵌入Node SDK代码语法通过；5份文档本地链接目标与定向diff检查通过 | PowerShell Parser、`node --check`、本地链接核对、`git diff --check`；未将语法检查称为真实目标智能体联调 |
| 合成候选评测 | 16/16通过 | `node scripts/cve_evaluate.js`，[实际候选评测](evidence/tree-2026-11-09/evaluation.json)；3条原创合成CVE、6条来源记录 |
| 树与HTTP规模检查 | 4/4查询结果检查通过；实际延迟如下 | `node scripts/cve_tree_evaluate.js`，[实际树报告](evidence/tree-2026-11-09/tree-evaluation.json)；含EXPLAIN ANALYZE/BUFFERS JSON |
| 真实公开来源联网 smoke | 本轮尚无新增运行证据 | 不把历史5来源样例当成本轮重新抓取 |
| Git提交/推送与CI | 提交前验证完成；提交/推送结果见最终交付和Git日志，尚不将CI标为通过 | 仅本轮变更、实际提交号、已授权目标和真实结果 |

树规模测量环境：Node v25.6.1、PostgreSQL 16.15（本机容器）、Windows x64、Intel Core Ultra 7 155H；2000条原创合成CVE/来源记录（100 web、1900 other），专用SELECT-only角色，串行并发1、持有读取连接1，每个查询1次热身加20次测量。结果是本轮本机热身后的HTTP延迟，不是冷缓存、并发或真实全库性能承诺。

| HTTP查询 | p50 ms | p95 ms | 最大响应bytes |
| --- | --- | --- | --- |
| root_counts | 21.558 | 22.827 | 484 |
| web_services | 4.905 | 5.624 | 696 |
| service_weaknesses | 4.355 | 5.17 | 767 |
| cwe_context | 6.238 | 6.95 | 30958 |

量测期间发现 JOIN 的 records 基数估计为1、实际为2000，导致 nested-loop 将 facets 全表扫描2000次；权威状态子查询自身约20ms，非主要瓶颈。修复为同步投影 state 并从 facets 直接计数，避免该 JOIN，当前表格对应修复后的报告。该诊断过程不能推导生产环境加速比例。原始报告含逐轮样本、根/服务弱点/上下文执行计划及量测源码SHA-256，已保存于 [本轮树报告](evidence/tree-2026-11-09/tree-evaluation.json)，证据范围见 [本轮归档说明](evidence/tree-2026-11-09/README.md)。

本轮结束后的只读清理检查：0个临时测试数据库、0个临时测试角色；原有 memz 数据库中没有创建 cve schema。

## 检索树第一版结束时的历史边界

当时尚无持久全量 CVE 库、生产部署、全量覆盖率结论或真实语料检索质量评测。其中持久主库状态已由本文上方的真实固定快照完成结果更新；本节仅保留历史背景。合成正确性与固定规模延迟只验证对应工程行为，不能代表全球 CVE 规模、真实 Recall/Precision 或智能体任务效果。

未在 pentest-tools 注册或联调真实智能体任务；没有自动执行漏洞测试。目标产品/版本/配置仍由调用方读完整 observation 核实。自然语言模糊检索、生态版本比较器、长期同步覆盖与恢复演练仍待独立任务。旧实现和既有用户数据保留，不能以方向转变为理由删除或混入其他任务变更。

## 2026-11-08 历史基线

以下内容保留当时已经发生的实现、运行与同步记录；“本次/本轮”均指2026-11-08任务。历史版本当时只有单一 cve_read_context 工具，其成绩与提交号不描述2026-11-09的新树/MCP流程。

### 历史实现范围

- 独立 PostgreSQL `cve` schema 与幂等事务迁移；原 Memz 项目表、审批/修订/权限和网页入口未接入 CVE 写路径。
- CVE JSON 5.x（CNA+ADP）、NVD 2.0、GHSA/OSV、KEV 和可识别 CVE5/NVD 形状的 CIRCL 规范化；保存原始 JSON、来源标识、更新时间、抓取时间、内容 hash。
- 独立来源当前指针与追加 observation，重复导入去重、旧更新时间拒收、CVE REJECTED 默认排除、GHSA alias 移除水位、KEV membership 移出与历史保留。
- 本地 JSON 文件/目录导入；固定 Git commit 的全量首次扫描和后续 diff；NVD 有界窗口、限流/重试、每页事务断点与失败恢复；可选 KEV 全快照/CIRCL 单条补查。
- CVE-ID、厂商/产品、包生态、CWE、完整 CPE、KEV 与英文词项检索，CVE-ID 游标分页；参数化 SQL、只读事务、来源摘要及完整 observation 回查。
- 独立本机 HTTP API、Node 客户端、`cve_read_context` MCP stdio 工具；明确的候选/版本未判定语义、输出预算、无命中和错误状态。
- 原创合成 fixture、真实 PostgreSQL/HTTP/MCP 回归、16个合成检索预期用例与独立 Node22/24+PG16 CI 配置。

### 历史实际验证

本机 Node **v22.23.4 / v24.22.2 / v25.6.1**、PostgreSQL **16.15**（本机现有 PG16 容器）。三个 Node 版本分别执行相同回归，各20/20通过。Node22/24通过 npm cache 中独立运行时执行，没有更换系统 Node 或修改项目依赖。所有数据库检查在显式测试管理员连接创建的随机临时库执行，并清理临时库/角色；没有在现有 Memz 数据库执行本模块迁移或导入。

| 检查 | 实际结果 | 证据 |
| --- | --- | --- |
| 单元 + PG/HTTP/MCP 回归 | **Node22/24/25各20/20通过，0失败，0跳过**；包括并发更新、Git 删除拒绝、输出预算和断点不允许跳窗 | `node --test cve/test/*.test.js`；[Node22 TAP](evidence/tests-node22-2026-11-08.tap)、[Node24 TAP](evidence/tests-node24-2026-11-08.tap)、[Node25 TAP](evidence/tests-node25-2026-11-08.tap) |
| 合成候选集合评测 | **16/16 通过**；3条合成 CVE、6条来源记录，含无命中/撤回/跨产品不匹配/未评估版本 | `artifacts/cve/evaluation.json`，`node scripts/cve_evaluate.js` |
| 真实公开来源联网 smoke | **5/5 来源成功**；CVE Program、NVD、GHSA、KEV、CIRCL 各导入同一已知 CVE 的一条记录 | `artifacts/cve/live-smoke.json`，`node scripts/cve_live_smoke.js --allow-network` |
| 真实记录上下文大小 | `CVE-2021-44228`，**5个来源引用，15,575 bytes**，小于64KiB预算 | 联网 smoke 报告，不含第三方原文 |
| 原 Memz 全量测试 | **未运行**；本模块独立，原仓库有既存未提交变更，且其完整套件需要额外隔离/种子前提 | 本轮仅运行与新增 CVE 模块相称的检查 |
| GitHub CVE CI | **success**，实现提交 `87a381b` 的 Node22/24 两组检查均通过 | [实际运行42495382499](https://github.com/chuali-zi/memz/actions/runs/42495382499)，`.github/workflows/cve.yml` |

复跑生成TAP时曾出现一次临时库清理阶段的异步连接错误，退出码1；没有将该次报告作为通过证据。原因是 `pg-pool.end()` 与 idle socket 实际关闭存在时序差异。已让测试清理等待各连接的 `end` 事件，并去掉强制删库；表中的通过结果对应修复后重新运行的报告。

联网 smoke 抓取的固定上游提交：

- cvelistV5：`eb6ee303699384fcf39a3ba036045f3af7ed8f92`
- GitHub Advisory Database：`01ec58531afd348d4b06ae0c9c8487d539e27693`

运行生成报告位于 Git 忽略的 `artifacts/cve/`，可按命令重新生成。本次已核实的脱敏报告另保存于 [evidence/](evidence/README.md) 供提交后回查。联网只下载公开资料；报告记录 URL/hash/状态，原始 JSON 只进入临时库，未纳入提交。KEV 下载完整 feed 以核实格式，实际仅选择 smoke CVE 入临时库。

### 历史边界与未完成项

1. **没有持久全量 CVE 库，也未进行生产部署。** 已提供全量/增量入口；本次真实联网验证只有一个 CVE 的五个来源。未把下载成功解释为上游全历史完整、实时同步或全库性能通过。
2. **没有 embedding 或模型生成链。** 当前是结构化 + PostgreSQL 全文候选检索和带引用的上下文输出；合成16题不证明真实语义检索/模型效果。中文分词、同义词和相关度重排未实现。
3. **没有通用版本受影响判定器。** `version` 只携带查询上下文，显式标记需生态专用评估；完整 CPE 条件和各类版本区间原样回查，不根据字符串大小比较或向量相似度给安全结论。
4. **未修改/联调 pentest-tools。** 只读核对了 `D:\projects2\pentest-tools` 当前 TypeScript 工作台的资料与工具入口，并提供 HTTP/Node/MCP 契约。未注册到其 agent、未跑真实渗透任务、未把检索候选变成自动执行动作。
5. **未修改 `D:\race\sql`。** 本轮代码和文档全部位于 Memz 仓库。
6. Git 大快照的首次逐文件读取、NVD 大规模回填、跨来源覆盖率、恢复演练和长期调度需要单独验收。上游删除/历史断裂显式停止；没有自动丢数据的修复命令。独立 HTTP 服务仅用于本机公开资料读取。

### 历史 Git 范围与同步

起始分支 `main`，起始 HEAD `ee1f1f21ad29fa9a93011b31fd50759dd88f52b7`，已有远端 `origin=https://github.com/chuali-zi/memz.git`，起始远端 `main` 与本地 HEAD 一致。已有大量 Memz 改动未提交；本任务只暂存新增 `cve/`、`db/cve_schema.sql`、`scripts/cve_*` 和 `.github/workflows/cve.yml`，不撤销或混入原改动。

实现提交：`87a381b6affe336f4f807ae697cb1ea5ee9074e5`（`Add isolated CVE knowledge ingestion and read-only retrieval`）。已成功推送到已有 `origin/main`，并通过 `git ls-remote` 确认远端 SHA 与该实现提交一致；该提交的 CVE CI 已核实为 success。原有工作区改动与起始状态一致，暂存区为空，临时测试库/角色已清理，原 Memz 库中未创建 `cve` schema。

本文件随后仅补记上述已发生的提交、推送与 CI 结果；补记提交自身的 SHA 见最终交付与 Git 日志。推送仅面向已有 `origin/main`，不改身份、不 force push、不夹带额外已有提交。
