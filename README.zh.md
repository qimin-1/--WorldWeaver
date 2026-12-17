# WorldWeaver

[English](README.md) · [参与开发](CONTRIBUTING.md) · [架构](ARCHITECTURE.md) · [安全](SECURITY.md)

一个模型无关的 AI 世界运行时：区域、智能体、任务、工具租约、事件、记忆与审计，全部统一在一套协议之下。它实现一份内部设计规范（WH-SPEC-001）；本仓库是该规范的实现，下面的验收矩阵是它已证明内容的公开记录。

这是 **Product 级**（§17.0）：运行在服务器上，带 CI、版本化迁移和单一聚合验证门禁。

当前范围遵循规范 **v1.1.0**：世界内核、核心区域、主动发现、创造器、副本、评审、专用 Pi worker 和一个真实 Pi 样例。种子会为 §49 中的 **17 个当前模板**各建一个区域；**4 个旧版保留模板**仍留在目录中但不激活。世界布局按租户持久化并带乐观版本号；账号删除与跨区域产物转移受治理与审计。发现功能保存查询，搜索 GitHub/Gitee/npm，按仓库去重候选，相对查询排序，锁定提交并用带时间戳的证据评分；调用方自带的评分没有 API。历史新闻、量化、电商与媒体实现作为 `legacy-retained` 留在树中，不是当前扩展目标。Pi 是唯一真实的第三方运行时适配器。Android/ADB 和真实厂商连接器仍未验证。

## 它提供什么

把它想成一个面向 **world（世界）** 而不是聊天会话的操作系统：智能体住在区域里，持有工具租约、领取任务、记住事情，并接受审计。关键不在于智能体能调用工具，而在于它们行为不端时系统仍保持正确。

下面每一条都对应本仓库中的一个自动化测试（见[验收矩阵](docs/acceptance-matrix.md)，54 个用例全部 `verified`）。

**智能体与模型**

- 一个智能体可以在生命周期中切换模型配置而不丢失身份或版本；下一次调用由另一个提供方完成。
- 提供方故障会在 3 提供方链上故障转移，列出尝试过的提供方，并因隐私、预算或请求原因拒绝，而不是静默降级。
- 空闲智能体发起 **零** 次模型调用（在 240 次心跳/定时器 tick 中验证）。角色站着不动不花钱。
- 崩溃的智能体由过期心跳检测并恢复；仍在线的智能体会被拒绝。

**区域与工具**

- 区域外的智能体看不到也调用不了该区域的工具——可见性由网关过滤，而不是靠约定。
- 两个任务想用同一把独占工具时会拿到租约；断线后返回的陈旧租约持有者会被 fencing token 拒绝。
- 区域可以被暂停、排空、隔离或标记失败，每种状态以不同方式拒绝工作（`degraded` 仍接收）。
- 一个区域 = manifest + 适配器，因此契约运行失败的适配器永远不会被提升。

**记忆与感知**

- 两个来源说法不一致时两者都保留并带出处——不会静默覆盖。
- 对私有区域记忆的查询在查询语句本身做范围过滤。
- 向量索引失败时降级为扫描，重建后修复，而不是静默丢失召回。
- 离线设备会带时间戳报告为 stale，绝不报告为“live”。
- 删除记忆会清除索引项和指针，陈旧条目无法重新浮现。

**高风险操作与密钥**

- Vault 材料除非通过授权，否则永远不会离开 Vault；会扫描表中的行和事件来证明没有泄漏。
- 审批后修改参数会使审批失效（`approval_changed`）；同一审批不能消费两次。
- 执行器不能给自己审批。
- 支付提供方超时会对账，绝不重复扣款；待处理对账能挺过灾难恢复。
- 灾难恢复演练会检查备份和日志中的凭据材料，而不是靠断言相信。

## 环境前置条件

| 项目       | 验证时使用版本                                            | 说明                                             |
| ---------- | --------------------------------------------------------- | ------------------------------------------------ |
| Node.js    | **24.19.0**（`.node-version`）                            | 要求 `>=24.19.0`；pnpm 11 依赖它                 |
| pnpm       | **11.7.0**（`packageManager`）                            | `corepack enable` 后执行 `pnpm -v`               |
| PostgreSQL | **18.6**                                                  | 核心事实层；16+ 应该可用但未验证                 |
| 操作系统   | 服务端 Linux；本地开发 Windows/macOS                      |                                                  |

## 安装、运行、验证

```bash
pnpm install
cp .env.example .env          # then fill in the database password
pnpm check                    # typecheck + lint + format + full PostgreSQL tests
pnpm test:unit                # explicit quick unit-only run (integration tests skip)

# apply every migration in order (the init migration plus any incremental ones)
for migration in packages/events/migrations/*.sql; do
  psql "$WH_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done
```

`pnpm check` 是唯一的聚合门禁。它要求 `WH_TEST_DATABASE_URL` 指向一个专用的、已迁移的测试数据库，如果集成测试会被跳过则拒绝启动。`pnpm test:unit` 是显式的快速纯单测命令；它跳过的集成测试不算完整通过。一次变更在完整门禁通过前不算“已验证”。

`pnpm build` 会把 3D 控制台（`apps/console`）编译到 `apps/console/dist`，由中心服务在 `/` 提供。做前端开发时，让 Vite 通过代理连到 API，而不是反复构建：

```bash
pnpm --dir apps/console dev                                  # proxy target 127.0.0.1:18095 (SSH tunnel)
WH_DEV_PROXY=http://127.0.0.1:8095 pnpm --dir apps/console dev  # or a local centre on 8095
```

## 配置

所有配置都来自环境变量；每个键都在 `.env.example` 中有说明。配置模块之外没有任何地方读取 `process.env`——这样保持单一真相源（C19）。缺少必需密钥或仍在使用弱默认值时，生产环境拒绝启动。

## 目录地图

| 路径                     | 里面是什么                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `apps/server`            | 中心 API 与控制平面（HTTP 表面）                                                           |
| `apps/worker`            | Outbox/保留期扫描，以及独立 Pi 代码任务 worker                                             |
| `apps/console`           | 3D 微缩城市操作控制台（Three.js）——对外提供的前端                                         |
| `apps/web`               | 早期 2D 控制台（历史参考；仅在 `apps/console` 未构建时提供）                              |
| `apps/node-agent`        | 跨平台节点 agent（server/PC/phone 网关）                                                   |
| `packages/protocol`      | **单一真相源**：ids、时间、错误、事件信封                                                  |
| `packages/kernel`        | 模块生命周期与装配                                                                         |
| `packages/events`        | 事件存储、outbox、投影、回放、**数据库 schema**                                           |
| `packages/identity`      | 租户、主体、会话、认证                                                                     |
| `packages/agents`        | 智能体定义、实例、上下文组装                                                               |
| `packages/models`        | 模型网关：提供方、配置、并发、预算                                                         |
| `packages/regions`       | 区域目录、在场会话、容量、排空                                                             |
| `packages/capabilities`  | 能力目录与工具网关                                                                         |
| `packages/tasks`         | 任务规格、状态机、取消、汇总、幂等                                                         |
| `packages/observations`  | 观测接入、去重、数字孪生                                                                   |
| `packages/memories`      | 记忆写入治理、范围检索、搜索索引                                                           |
| `packages/knowledge`     | 知识发布与过期                                                                             |
| `packages/artifacts`     | 产物元数据与授权下载                                                                       |
| `packages/policies`      | RBAC/ABAC 决策、风险、审批规则                                                             |
| `packages/vault`         | SecretProvider 接口（数据库只存元数据）                                                    |
| `packages/verification`  | 证据等级与独立验证                                                                         |
| `packages/nodes`         | 节点登记、心跳、重连补发                                                                   |
| `packages/continuity`    | 区域导出/导入、回放证明、节点替换、隔离                                                    |
| `packages/simulations`   | 高风险循环与模拟提供方                                                                     |
| `packages/ui-projection` | 世界投影：每个前端消费的读模型                                                             |
| `regions/*`              | 当前编码/发现/副本/创造区域，加上保留的历史实现                                           |
| `deploy/`                | 迁移、备份、灾难恢复以及锁定版本的 Pi 运行时样例                                           |
| `tests/`                 | 验收矩阵与全局设置（集成测试在代码旁边）                                                   |
| `docs/`                  | 验收矩阵、性能基线、浏览器证据                                                             |

依赖方向 **向下**：`apps/*` → `packages/*`；`protocol` 不依赖它上面的任何东西。没有模块导入另一个模块的内部实现。

## 迁移

有一个不可变的初始迁移 `packages/events/migrations/0000_init_core.sql`，以及从 `packages/events/src/schema.ts` 生成的有编号增量迁移：

```bash
cd packages/events && npx drizzle-kit generate --name=describe_the_change
```

按**文件名顺序**把它们应用到空数据库（上面的 README 命令）。已应用的迁移不可变：对已有数据的库重跑初始迁移会在第一条 `CREATE TABLE` 失败，而不是半应用。schema 变化时生成新的编号迁移——永远不要编辑已应用的迁移。

## 密钥

绝不进仓库，绝不进日志，绝不进模型请求（§4.7）。本地开发用 `.env`（git 忽略）。服务器用 PostgreSQL `.pgpass`（权限 0600）加上一个受限凭据文件，两者都在仓库之外。`.env.example` 记录每个键。

## 模型连接

控制台的 **接入** 面板是操作员配置模型 API 的路径。它接受显示名、slug、OpenAI 兼容 base URL、模型名和 API key。key 写入配置的 `SecretProvider`；数据库只存 `secret:<id>` 和提供方元数据。重复保存同一个 slug 会轮换密钥。**测试** 调用提供方的 `GET /models` 且不消耗 token；默认配置在同一事务中指向新提供方，所以下一次智能体对话无需重启即可使用。

HTTP：`POST /api/v1/models/providers`（owner）、`POST /api/v1/models/providers/:slug/test`（owner）、`POST /api/v1/models/providers/:slug/disable`（owner）、`GET /api/v1/models/providers` 和 `GET /api/v1/models/profiles`（operator）。任何响应都不包含凭据材料。

## 部署

部署步骤、干净安装迁移证明和灾难恢复演练位于 `deploy/`。它们假设有 Linux 主机和 PostgreSQL 18；所有凭据都从环境或仓库外的 `.pgpass` 读取。

加密备份：在主机上安装 `deploy/world-harness-backup.service` 和 `.timer`，并在本仓库外创建 `WH_BACKUP_PASSPHRASE_FILE`（默认 `/root/.world-harness/backup-passphrase`，权限 0600）。该定时器把 PostgreSQL dump 与产物字节写成 AES-256-GPG 包放到 `/var/backups/world-harness`；脚本会解密并逐字节比对，然后打印 `BACKUP_OK`。它有意不自动清理旧备份。

## 真实 Pi RPC 样例

样例把 `@earendil-works/pi-coding-agent` 锁定在 **1.7.0** 和上游提交 `fb0fe823539f6d04850f6e34748c01f01f212e1f`（MIT）。它使用官方 `RpcClient`、持久化操作记录、真实取消和工作区哈希。生产级的 `DatabasePiOperationStore` 可以把这些记录放进中心 `tool_operations` 表，并绑定到正在运行的 `task_attempt`；操作元数据仍然不包含任务目标。模型端点是确定性的回环 fixture：Pi 及其工具真实运行，但不使用外部模型或真实仓库。

```bash
pnpm build
npm --prefix deploy/pi-runtime ci --ignore-scripts
node deploy/pi-runtime/verify-sample.mjs
```

生产组合的边界是一个使用最小化环境的专用 worker。上游 `RpcClient` 会继承父进程环境，所以绝不能带着中心凭据在中心进程内启动它。

## Pi 代码任务 worker

`apps/worker/src/pi-main.ts` 是独立的组合入口。除非 `WH_PI_WORKER_ENABLED=true`，否则禁用；`WH_PI_WORKER_TENANT_ID` 固定它唯一能服务的租户，`WH_PI_WORKER_ALLOWED_ROOT` 是一个绝对工作区根目录，`WH_PI_WORKER_CLI_PATH`、`WH_PI_WORKER_AGENT_DIR`、`WH_PI_WORKER_SESSION_DIR` 和 `WH_PI_WORKER_MODEL` 指向锁定的 Pi 运行时。数据库访问使用普通的 `WH_DB_*` 键。worker 只消费 spec 声明了 `data_scope.code_task` 的运行中 attempt，把工作区名称限定在根目录内，写入绑定到该 attempt 的中心 `tool_operations` 行，并确认取消而不是重启任务。

```bash
pnpm build
node apps/worker/dist/pi-main.js
```

在一个不包含中心会话密钥、vault 材料或无关模型凭据的独立进程环境中运行它。循环会在关闭连接池后响应 `SIGINT`/`SIGTERM` 退出。

## 智能体运行时

`apps/server/src/agent-runtime/` 让智能体真正行动。除非 `WH_AGENTS_ENABLED=true`，否则关闭；关闭时聊天消息得到消息路由一直提供的单次回复。它需要一个已连接的模型提供方——`WH_MODEL_*` 设置或控制台的连接面板（key 存在 vault 中）。一个都没连上时只在启动日志中报告、不拒绝启动：产品的其余部分继续服务，智能体在连上一个之前用失败通知回复。

两种回合都跑在服务器进程内：

- **对话。** 自由智能体回复来自收件箱的消息。它没有任务也没有区域，所以只能看到 `create_task` 和 `list_tasks`；需要真实数据或改动的请求会变成排队任务。
- **任务。** 被派发的任务（spec 未声明 `data_scope.code_task`，那是 Pi worker 负责的）会运行到完成。智能体从所有区域之外启动，只有 `enter_region`；进入后获得该区域的能力，`leave_region` 收回。每次能力调用都经过 `invokeTool`，它每次调用都会对照数据库重新检查任务额度、在场会话、审批和租约。

完成的任务回合在成功前会经验证：答案必须存在且完整；任务允许能力时至少一次能力调用必须成功；网关自己的操作行必须与回合声明一致。启用 `WH_AGENTS_JUDGE_ENABLED` 时，在 `verifier:centre` 主体下、只拿到工具输出和答案的独立模型调用也要判断答案有依据。验证失败或无法运行时任务标为 `failed`；达到步数上限或被停止的回合停为 `blocked`；取消请求确认后为 `cancelled`。不会有任何工作无人看管地留在 `running`，包括重启之后：启动时运行时会把我放下的工作改回 `blocked`，把回合进行中的智能体改回 `idle`。

中心自己执行的能力在 `executors.ts` 注册，只在已实现且在该租户目录中时提供。目前是 `server.metrics.read.v1`，读取每个节点上报的最新心跳。设置：`WH_AGENTS_POLL_MS`、`WH_AGENTS_MAX_STEPS`、`WH_AGENTS_MAX_OUTPUT_TOKENS`、`WH_AGENTS_STEP_TIMEOUT_MS`、`WH_AGENTS_MAX_CONCURRENT_TURNS`。

## 节点 agent

`apps/node-agent` 向中心上报机器并运行该机器的只读能力。在机器上以 root 从安装树运行：`node scripts/enrol-node.mjs` 登录一次，声明安装构建所实现的能力，并写入 `/etc/world-harness-node.env`（权限 600）。之后 `deploy/world-harness-node-agent.service` 以无特权临时用户运行 agent（`systemctl enable --now world-harness-node-agent`）。它只向外拨号——每 15 秒发一次带数字的心跳，从不带日志行或命令行——不需要入站端口。

不应拿到整个 checkout 的机器改跑单文件 bundle：`pnpm --dir apps/node-agent bundle` 写出 `dist/agent.mjs`（Node 20+，自包含）；把它拷到 `/opt/world-harness-node/agent.mjs` 并使用 `deploy/world-harness-node-agent-bundle.service`。入口守卫比较解析后的路径，所以同一个 bundle 无论叫 `main.js` 还是 `agent.mjs` 都能启动。

## 布局与数据治理

`GET /api/v1/world/layout` 单独于世界投影返回租户的视觉布局；`PUT /api/v1/world/layout` 要求 `expected_version`，如果会覆盖更新的布局则返回 `VERSION_CONFLICT`。`DELETE /api/v1/world/layout` 只删除视觉布局。`POST /api/v1/data/deletion-requests` 返回绑定哈希的预览；`POST /api/v1/data/deletion-requests/:id/execute` 要求该哈希；最后一个活跃 owner 仍在或任务仍在运行会被拒绝。区域间的产物移动走 `POST /api/v1/data/transfers`，私有/敏感内容需要不同的审批人，完成时以带审计事件的 artifact 引用落盘。

## 真实主动发现证据

`scripts/discovery-pi-real.mjs` 保存查询，运行真实 GitHub/npm 搜索连接器，记录 `discovery_search_run`（包括每个源的失败），去重跨源候选，相对查询排序，在锁定的提交上读取真实仓库元数据，并产出带评分的提案。它断言证据带时间戳、未知维度分数为 null，并检查官方 Pi 仓库；它从不安装或执行候选代码。`pnpm build` 并设置 `WH_TEST_DATABASE_URL` 后运行。

## 验证

- `pnpm check` — **79 个测试文件 / 874 个测试**，零跳过；typecheck、lint、format、服务和 3D 控制台构建（1,716 个模块）当前全部通过。其中 17 个测试覆盖控制台的标签映射、格式化辅助函数和确定性 RNG。
- `scripts/console-smoke.e2e.mjs` — 已部署控制台的冒烟：登录、`/api/*` 状态码、`/ws` 投递、非空 WebGL 帧、时间预设，以及从命令面板打开实时检查器（环境中的 `WH_BASE_URL`、`WH_USER`、`WH_PASS`）。
- `docs/acceptance-matrix.md` — 全部 54 个全局验收用例及证明它们的测试，外加 v1.1.0 的发现、副本、Pi、布局、治理和模型连接证据。
- `docs/performance-report.md` — append/投影延迟基线（回归参考，不是容量保证）。
- `scripts/layout-persistence.e2e.mjs` — 真实浏览器拖拽、版本化保存与刷新恢复。
- `scripts/connections-ui.e2e.mjs` 和 `scripts/model-connection-ui.e2e.mjs` — 已部署控制台的目录/入口检查，以及隔离租户中通过合成 OpenAI 兼容提供方的保存 → 健康探测 → 智能体回复。
- `packages/kernel/src/data-lifecycle.integration.test.ts` 和 `apps/server/src/read-api.integration.test.ts` — 删除/转移行为与路由守卫。
- `deploy/dr-drill.sh` — dump、隔离恢复、26 张表比较、事件/outbox 指纹和凭据扫描。
- `docs/evidence/` — 真实浏览器检查的截图（`pnpm test:e2e`、`pnpm test:e2e:agents`、`pnpm test:e2e:webgl`、`scripts/layout-persistence.e2e.mjs`、`scripts/connections-ui.e2e.mjs`、`scripts/model-connection-ui.e2e.mjs`）。

`pnpm check` 是每次变更的权威门禁。
