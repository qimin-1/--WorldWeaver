/**
 * Built-in region templates (WH-SPEC-001 §49).
 *
 * These are the initial region *directory*: declarative descriptions, not privileged plugins.
 * An instance can tighten permissions, change capacity and replace providers; nothing here grants
 * a device or a secret. Keeping them as data means the "create a region" flow can start from a
 * template without a core code branch per region (§53.4 "新增一个区域不再修改核心").
 *
 * The capabilities listed are catalogue names, not implementations. A template is deployable only
 * after a bundle supplies an adapter that passes the capability contract tests (§45.11).
 */

export interface RegionTemplate {
  readonly template_id: string;
  readonly name: string;
  readonly objective: string;
  readonly roles: readonly string[];
  readonly capabilities: readonly string[];
  /** Things this template must never be allowed to do, even if a capability exists. */
  readonly forbidden: readonly string[];
  readonly memory: string;
  readonly ui: readonly string[];
  readonly acceptance: string;
}

export const REGION_TEMPLATES: readonly RegionTemplate[] = [
  {
    template_id: 'central-management',
    name: '中央管理区',
    objective: '维护用户长期目标、全局任务视图、跨区协调和通知摘要。',
    roles: ['general_manager', 'user_assistant', 'global_scheduler'],
    capabilities: [
      'task.propose.v1',
      'region.summary.read.v1',
      'budget.read.v1',
      'notification.request.v1',
      'task.cross_region.request.v1',
    ],
    forbidden: ['业务执行工具', '读取全部原始敏感档案', '获取保险柜明文'],
    memory: '全局偏好、目标、承诺和区域摘要；来源必须可追踪。',
    ui: ['世界概览', '当前目标', '待办审批', '重大异常', '费用', '跨区任务'],
    acceptance: '总管理 AI 尝试直接重启服务器或充值时，因无能力权限被拒绝。',
  },
  {
    template_id: 'environmental-perception',
    name: '环境感知区',
    objective: '汇聚标准化 Observation、维护数字镜像、发现候选事项。',
    roles: ['perception_agent', 'rule_processor', 'candidate_deduper'],
    capabilities: [
      'observation.write.v1',
      'observation.read.v1',
      'digital_twin.update.v1',
      'action_candidate.create.v1',
    ],
    forbidden: ['业务执行工具'],
    memory: '以来源处理规则和近期候选为主；长期事实进入档案或授权记忆。',
    ui: ['实时数据源', '新鲜度', '冲突', '候选', '未决异常'],
    acceptance: '旧数据和重复数据不会被当成新的实时任务。',
  },
  {
    template_id: 'runtime-perception',
    name: '运行感知区',
    objective: '观察 Agent、模型、任务、租约和区域自身运行；与环境感知分开授权。',
    roles: ['runtime_observer', 'health_analyst'],
    capabilities: [
      'event.read.v1',
      'heartbeat.read.v1',
      'operation.read.v1',
      'metrics.read.v1',
      'health_candidate.create.v1',
    ],
    forbidden: ['业务执行工具', '读取环境感知的原始个人数据'],
    memory: '只保留运行诊断经验和已确认的故障模式。',
    ui: ['世界实时状态', '卡死任务', '投影落后', '事件缺口', '心跳异常'],
    acceptance:
      '即使一个 Agent 长时间没有工具调用，也能通过心跳和最后进展判断它是在推理、等待还是停滞。',
  },
  {
    template_id: 'archive',
    name: '档案馆',
    objective: '保存事件、观察、任务、审批、模型与工具元数据、Artifact 索引。',
    roles: ['archivist', 'retrieval_agent', 'retention_executor'],
    capabilities: [
      'archive.append.v1',
      'archive.search.v1',
      'replay.create.v1',
      'retention.apply.v1',
    ],
    forbidden: ['修改原始事实', '根据 Agent 汇报删除失败证据'],
    memory: '档案区自身不写业务记忆；检索结果由调用方按权限处理。',
    ui: ['全局时间线', '关联检索', '回放', '保留和删除证明'],
    acceptance: '所有成功、失败、取消和未知结果均可按关联 ID 查询。',
  },
  {
    template_id: 'knowledge-base',
    name: '知识库',
    objective: '管理经过确认的说明书、SOP、规则、项目文档和稳定经验。',
    roles: ['knowledge_editor', 'reviewer'],
    capabilities: [
      'knowledge.draft.v1',
      'knowledge.publish.v1',
      'knowledge.expire.v1',
      'knowledge.search.v1',
    ],
    forbidden: ['把未经核验的推测发布为知识', '删除负面证据'],
    memory: '知识条目本身即长期记忆；来源、版本和适用范围必须可追踪。',
    ui: ['知识条目', '来源', '版本', '适用区域', '失效和待复核'],
    acceptance: '提供方升级后，相关过期知识不会继续作为默认操作依据。',
  },
  {
    template_id: 'memory-management',
    name: '记忆管理区',
    objective: '处理不同范围的 MemoryRecord、冲突、过期、纠错和索引。',
    roles: ['memory_manager', 'privacy_reviewer'],
    capabilities: [
      'memory.propose.v1',
      'memory.approve.v1',
      'memory.correct.v1',
      'memory.delete.v1',
      'memory.index.rebuild.v1',
    ],
    forbidden: ['把一次任务推断直接升级为永久用户授权'],
    memory: '按 Agent 和区域查看授权记忆、来源、版本和使用记录。',
    ui: ['授权记忆', '来源', '版本', '使用记录', '冲突和过期'],
    acceptance: '工作 Agent 无法通过检索接口绕过范围限制。',
  },
  {
    template_id: 'vault',
    name: '密钥保险柜',
    objective: '管理 SecretProvider、SecretGrant、轮换和使用审计。',
    roles: ['vault_service'],
    capabilities: [
      'secret.metadata.read.v1',
      'secret.grant.create.v1',
      'secret.rotate.v1',
      'secret.revoke.v1',
    ],
    forbidden: ['向 AI 返回秘密原文', '无审批的长期授权'],
    memory: '只记录密钥用途、授权和轮换元数据，不记录材料。',
    ui: ['密钥名称', '用途', '所属区域', '过期', '授权和异常（均不显示原文）'],
    acceptance: '模型上下文、实时事件、前端响应和普通日志均无秘密原文。',
  },
  {
    template_id: 'task-hall',
    name: '任务大厅',
    objective: '统一排队、依赖、分派、重试、取消、预算和容量协调。',
    roles: ['deterministic_scheduler', 'task_manager'],
    capabilities: [
      'task.queue.v1',
      'task.dispatch.v1',
      'task.cancel.v1',
      'task.retry.v1',
      'capacity.read.v1',
    ],
    forbidden: ['绕过容量和权限直接执行任务'],
    memory: '保留调度策略、阻塞原因和重试历史。',
    ui: ['队列', '优先级', '阻塞', '资源锁', '重试和未知结果'],
    acceptance: '任务管理 AI 的建议不能突破确定性容量与权限限制。',
  },
  {
    template_id: 'approval-communication',
    name: '审批与通信区',
    objective: '集中用户消息、审批、通知、提醒和反馈。',
    roles: ['communication_agent', 'approval_coordinator'],
    capabilities: [
      'approval.preview.v1',
      'notification.send.v1',
      'approval.receive.v1',
      'quiet_hours.manage.v1',
      'feedback.receive.v1',
    ],
    forbidden: ['代替用户批准', '绕过审批参数校验'],
    memory: '保留通知偏好、静默时段和审批历史；不保存完整敏感正文。',
    ui: ['按风险和时间排列的待办', '关键参数', '结果状态'],
    acceptance: '审批参数变化后必须重新预览；通知发送本身也有权限与审计。',
  },
  {
    template_id: 'coding-workspace',
    name: '编程工作区',
    objective: '通过统一任务协议使用当前真实 Pi 样板与通用 FakeProvider。',
    roles: ['coding_manager', 'worker', 'code_verifier'],
    capabilities: [
      'code.task.execute.v1',
      'repo.read.v1',
      'test.run.v1',
      'artifact.read.v1',
      'task.cancel.v1',
    ],
    forbidden: ['向工作 Agent 暴露长期仓库密钥', '跳过独立核验'],
    memory: '项目 SOP、历史失败和测试经验；不保存无关用户私密内容。',
    ui: ['当前子运行时', '任务', '差异', '测试', '产物', '版本和费用'],
    acceptance: '至少两个提供方或一个真实提供一个 FakeProvider 使用同一契约。',
  },
  {
    template_id: 'server-management',
    name: '服务器管理区',
    objective: '管理一台或一组明确服务器的观察、诊断和授权操作。',
    roles: ['server_observer', 'server_operator'],
    capabilities: [
      'server.metrics.read.v1',
      'server.service.status.read.v1',
      'server.logs.read.v1',
      'server.config.preview.v1',
      'server.service.restart.v1',
    ],
    forbidden: ['读取宿主机全部目录', '无审批重启', '任意 Shell'],
    memory: '服务器用途、维护窗口、已知问题和已验证 SOP。',
    ui: ['节点在线', '资源', '服务', '数据新鲜度', '诊断和维护记录'],
    acceptance: '只读管理 AI 无法执行写操作，重启后必须独立健康核验。',
  },
  {
    template_id: 'phone',
    name: '手机区域',
    objective:
      '通过宿主机的只读 ADB 桥接读取已连接手机的电量与资源状态；短信、通知等数据源仍需逐项授权。',
    roles: ['phone_assistant', 'privacy_reviewer'],
    capabilities: [
      'device.state.read.v1',
      'device.notification.read.v1',
      'device.status.read.v1',
      'device.sms.read.v1',
      'device.calendar.read.v1',
      'device.adb.command.v1',
    ],
    forbidden: ['未逐项授权的数据源采集', 'ADB 任意命令'],
    memory: '设备别名、授权范围、处理过的账期或提醒；敏感原文以档案权限控制。',
    ui: ['App 与 ADB 通道', '权限', '最后同步', '候选事项和操作记录'],
    acceptance: '撤销短信权限后，历史权限范围内数据可按策略查看，新短信不再采集。',
  },
  {
    template_id: 'news',
    name: '新闻区',
    objective: '定时采集、去重、摘要和提醒。',
    roles: ['news_editor', 'source_monitor'],
    capabilities: [
      'news.source.read.v1',
      'news.article.extract.v1',
      'news.digest.create.v1',
      'notification.request.v1',
    ],
    forbidden: ['在来源失效时生成虚构新闻', '无限速抓取'],
    memory: '主题偏好、来源质量和已合并的重复条目。',
    ui: ['主题', '来源', '更新时间', '每日摘要', '失败源和重复合并'],
    acceptance: '每条摘要可回到来源，来源失效不会生成虚构新闻。',
  },
  {
    template_id: 'open-source-discovery',
    name: '开源项目发现区',
    objective: '发现、评估和上报项目，不具备安装权限。',
    roles: ['project_scout', 'license_reviewer'],
    capabilities: [
      'repo.metadata.read.v1',
      'license.read.v1',
      'project.score.v1',
      'project_proposal.create.v1',
    ],
    forbidden: ['安装或部署项目', '未经用户批准调用区域部署'],
    memory: '已评估项目、评分证据和重复区域提示。',
    ui: ['推荐', '评分证据', '重复区域', '风险', '提交创建评估'],
    acceptance: '未经用户批准不能调用区域部署。',
  },
  {
    template_id: 'region-creator',
    name: '区域创造区',
    objective: '把用户想法或项目提案转为蓝图、区域包、测试和 UI。',
    roles: ['region_creator', 'bundle_builder', 'sandbox_reviewer'],
    capabilities: [
      'blueprint.create.v1',
      'package.build.v1',
      'sandbox.run.v1',
      'test.run.v1',
      'region.publish.request.v1',
    ],
    forbidden: ['直接生产发布', '读取无关生产密钥', '跳过契约测试'],
    memory: '蓝图模板、失败原因和已通过的沙箱报告。',
    ui: ['需求', '蓝图', '生成物', '测试', '预览', '审批和发布状态'],
    acceptance: '创建新区域主要是新增包和配置，核心代码无业务分支。',
  },
  {
    template_id: 'isolated-sandbox',
    name: '隔离试验区',
    objective: '为不可信适配器、区域和优化提供模拟数据与受限运行环境。',
    roles: ['sandbox_operator', 'security_reviewer'],
    capabilities: [
      'sandbox.create.v1',
      'fixture.inject.v1',
      'fault.inject.v1',
      'sandbox.destroy.v1',
      'sandbox.report.read.v1',
    ],
    forbidden: ['使用生产 SecretGrant', '访问生产数据'],
    memory: '测试配置、失败注入记录和报告，明确标记为测试。',
    ui: ['测试环境', '网络', '数据', '资源', '失败和安全报告'],
    acceptance: '测试环境无法使用生产 SecretGrant，测试 Artifact 明确标记。',
  },
  {
    template_id: 'replica',
    name: '复刻区',
    objective: '在合法和必要情况下实现兼容能力或替代项目。',
    roles: ['replica_engineer', 'license_reviewer'],
    capabilities: [
      'spec.read.v1',
      'compat.fixture.create.v1',
      'code.generate.v1',
      'compat.test.run.v1',
      'difference.report.create.v1',
    ],
    forbidden: ['未经许可复制源码', '把未通过契约的复刻投入生产'],
    memory: '目标能力、原提供方差异、许可证和测试结论。',
    ui: ['目标能力', '原提供方差异', '许可证', '测试和灰度提案'],
    acceptance: '未通过相同能力契约的复刻不能成为生产 Provider。',
  },
  {
    template_id: 'review-optimization',
    name: '审核优化区',
    objective: '审查任务质量、性能、费用、用户反馈和重复错误。',
    roles: ['quality_reviewer', 'optimisation_planner'],
    capabilities: [
      'archive.search.v1',
      'replay.create.v1',
      'metrics.analyze.v1',
      'optimization.propose.v1',
      'regression.test.run.v1',
    ],
    forbidden: ['自我审批', '直接修改生产权限', '删除负面证据'],
    memory: '失败样本、根因、优化提案和回归结果。',
    ui: ['问题排行', '反馈', '根因', '提案', '回归和发布效果'],
    acceptance: '每个优化有关联失败样本和防复发测试。',
  },
  {
    template_id: 'quant-research',
    name: '量化研究区',
    objective: '数据研究、策略回测和报告，默认不实盘。',
    roles: ['quant_researcher', 'backtest_verifier'],
    capabilities: [
      'market.data.read.v1',
      'strategy.backtest.v1',
      'parameter.sweep.v1',
      'artifact.read.v1',
      'statistics.verify.v1',
    ],
    forbidden: ['默认实盘交易', '修改历史回测结果'],
    memory: '数据版本、策略版本、参数和可复现报告；不保存交易凭据。',
    ui: ['数据版本', '策略版本', '参数', '回测', '报告和风险提示'],
    acceptance: '相同数据、代码和参数可复现；实盘能力完全独立。',
  },
  {
    template_id: 'commerce',
    name: '电商区域',
    objective: '默认从订单和商品只读开始，逐步增加授权操作。',
    roles: ['commerce_operator', 'order_analyst'],
    capabilities: [
      'commerce.orders.read.v1',
      'commerce.products.read.v1',
      'commerce.inventory.read.v1',
      'commerce.change.preview.v1',
      'commerce.change.execute.v1',
    ],
    forbidden: ['无审批的价格或库存写入', '绕过店铺资源锁并发写'],
    memory: '店铺健康、账期、回执和已核验的操作。',
    ui: ['店铺健康', '订单', '商品', '任务', '审批和回执'],
    acceptance: '同一店铺写操作不能因多 Agent 产生竞争，外部结果可对账。',
  },
  {
    template_id: 'media-editing',
    name: '剪辑与媒体区',
    objective: '运行媒体处理开源项目、管理长任务和产物。',
    roles: ['media_operator', 'media_verifier'],
    capabilities: [
      'media.asset.read.v1',
      'media.render.v1',
      'media.progress.read.v1',
      'media.cancel.v1',
      'media.verify.v1',
    ],
    forbidden: ['未验证的输出直接发布', '覆盖原始素材'],
    memory: '渲染参数、失败日志和已验证的输出规格。',
    ui: ['队列', '资源', '时间线', '预览', '输出规格和失败日志'],
    acceptance: '中心重启后可查询 operation_id；输出通过技术验证后才可发布。',
  },
];

const OUT_OF_SCOPE_TEMPLATE_IDS = new Set(['news', 'quant-research', 'commerce', 'media-editing']);

/** v1.1.0 retains historical implementations but does not present them as new active templates. */
export const CURRENT_REGION_TEMPLATES = REGION_TEMPLATES.filter(
  (template) => !OUT_OF_SCOPE_TEMPLATE_IDS.has(template.template_id),
);
export const RETAINED_REGION_TEMPLATES = REGION_TEMPLATES.filter((template) =>
  OUT_OF_SCOPE_TEMPLATE_IDS.has(template.template_id),
);

const IDS = /^[a-z][a-z0-9-]{2,47}$/;

/** Validate the directory itself; called by the API and the test suite. */
export function validateRegionTemplates(
  templates: readonly RegionTemplate[] = REGION_TEMPLATES,
): readonly string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const template of templates) {
    if (!IDS.test(template.template_id)) {
      problems.push(`${template.template_id}: template_id must be lower-kebab-case`);
    }
    if (seen.has(template.template_id)) {
      problems.push(`${template.template_id}: duplicate template_id`);
    }
    seen.add(template.template_id);
    if (template.capabilities.length === 0) {
      problems.push(`${template.template_id}: a template without capabilities does nothing`);
    }
    if (template.roles.length === 0) {
      problems.push(`${template.template_id}: a template needs at least one role`);
    }
    if (template.acceptance.trim().length === 0) {
      problems.push(`${template.template_id}: a template needs an acceptance statement`);
    }
  }
  return problems;
}

export function findRegionTemplate(templateId: string): RegionTemplate | null {
  return REGION_TEMPLATES.find((template) => template.template_id === templateId) ?? null;
}
