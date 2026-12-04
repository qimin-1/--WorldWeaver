/**
 * Chinese labels for the console.
 *
 * The API and the event log keep their stable English enum values — those are contract, and
 * translating them at the source would break every client. This module is the presentation layer
 * that turns those values into what an operator reads. Unknown values fall back to the raw string
 * on purpose: a new enum member shows up as `some_new_state` instead of silently rendering blank.
 */

const ZH: Readonly<Record<string, string>> = {
  // Agent status / activity
  draft: '草稿',
  active: '活跃',
  sleeping: '休眠',
  activating: '唤醒中',
  idle: '空闲',
  queued: '排队',
  reasoning: '思考中',
  waiting_tool: '等待工具',
  executing: '执行中',
  verifying: '核验中',
  waiting_approval: '等待审批',
  waiting_input: '等待输入',
  blocked: '受阻',
  paused: '已暂停',
  failed: '失败',
  terminated: '已终止',
  archived: '已归档',

  // Task status
  proposed: '已提议',
  awaiting_approval: '待审批',
  dispatching: '派发中',
  running: '运行中',
  retry_wait: '重试等待',
  succeeded: '成功',
  cancel_requested: '取消请求中',
  cancelled: '已取消',
  partially_succeeded: '部分成功',
  result_unknown: '结果未知',
  superseded: '已被替代',

  // Region state / kind / health
  designing: '设计中',
  provisioning: '开通中',
  testing: '测试中',
  quarantined: '隔离中',
  ready: '就绪',
  degraded: '降级',
  draining: '排空中',
  migrating: '迁移中',
  updating: '更新中',
  rolling_back: '回滚中',
  retired: '已退役',
  service: '服务',
  device: '设备',
  virtual: '虚拟',
  information: '信息',
  coding: '编码',
  server: '服务器',
  news: '新闻',
  file: '文件',
  healthy: '健康',
  unhealthy: '异常',
  unknown: '未知',

  // Roles
  general_manager: '总管',
  region_manager: '区域经理',
  worker: '执行者',
  npc: 'NPC',
  observer: '观察者',
  verifier: '核验员',
  archivist: '档案员',
  region_creator: '区域创建者',
  optimizer: '优化师',

  // Inbox / message kinds
  query: '询问',
  suggestion: '建议',
  change_request: '变更请求',
  control: '控制指令',
  new_task: '新任务',

  // Approvals
  previewed: '已预览',
  requested: '已请求',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
  revoked: '已撤销',
  consumed: '已消费',

  // Devices
  android: '安卓',
  ios: 'iOS',
  linux: 'Linux',
  windows: 'Windows',
  macos: 'macOS',
  app: '应用通道',
  adb: 'ADB 通道',
  online: '在线',
  offline: '离线',
  pending: '待处理',

  // Creator / sandbox / optimisation / verification
  passed: '通过',
  inconclusive: '无法定论',
  not_required: '无需核验',
  canary: '灰度',
  packaged: '已打包',
  tested: '已测试',
  applied: '已应用',
  rolled_back: '已回滚',
  reviewed: '已安全审查',
  sandboxed: '已隔离生成',
  compared: '已双向对比',
  verified: '已独立核验',
  direct: '可直接接入',
  needs_adapter: '需要适配器',
  partial: '部分满足',
  replica: '建议复刻',
  clean_room_public_contract: '公开行为契约 · 净室实现',
  review: '安全审查',
  sandbox: '隔离生成',
  compare: '双向契约',
  verify: '独立核验',
  approve: '批准',
  apply: '应用',
  rollback: '回滚',
  refresh: '刷新',
  draft_blueprint: '草稿',

  // Feedback kinds
  bug: '缺陷',
  feature: '功能建议',
  praise: '好评',
  other: '其他',
  incorrect: '结果不正确',
  slow: '太慢',
  too_expensive: '成本过高',
  unsafe: '不安全',
  missing_evidence: '缺少证据',
  linked: '已关联',
  open: '待处理',

  // Discovery dimensions (keys from the scoring config)
  goal_fit: '目标契合度',
  maintenance: '维护活跃度',
  release: '发行与提交',
  community: '社区信号',
  license: '许可证清晰度',
  security: '安全',
  dependency: '依赖与安装',
  interface: '接口可用性',
  resource_fit: '资源占用',
  data_risk: '数据外流风险',
  overlap: '与现有区域重叠',
  adaptation_cost: '适配成本',
  replica_cost: '复刻成本',

  // Optimisation areas / root causes
  verification_missing: '缺少核验',
  contract_drift: '契约漂移',
  prompt_drift: '提示词漂移',
  tool_failure: '工具故障',

  // Declarative UI component types (§50.2)
  status_card: '状态卡',
  metric_chart: '指标图',
  task_list: '任务列表',
  task_timeline: '任务时间线',
  agent_chat: '智能体对话',
  tool_lease_board: '工具租约板',
  artifact_list: '产物列表',
  observation_feed: '观察流',
  memory_list: '记忆列表',
  approval_card: '审批卡',
  provider_health: '提供方健康',
  region_designer: '区域设计器',
  open_task: '打开任务',
  run_probe: '运行探测',

  // News topics
  ai: '人工智能',
  infra: '基础设施',
  infrastructure: '基础设施',
  opensource: '开源',
  product: '产品',
  research: '研究',
};

export function label(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  return ZH[value] ?? value;
}

export function roleLabel(value: string | null | undefined): string {
  return label(value);
}

export const CONNECTION_LABELS: Readonly<Record<string, string>> = {
  live: '已连接',
  connecting: '连接中',
  reconnecting: '重连中',
  offline: '离线',
};

export function connectionLabel(value: string): string {
  return CONNECTION_LABELS[value] ?? value;
}

const RISK: Readonly<Record<string, string>> = {
  R0: 'R0 无风险',
  R1: 'R1 低风险',
  R2: 'R2 中风险',
  R3: 'R3 高风险',
  R4: 'R4 极高风险',
};

export function riskLabel(risk: string | null | undefined): string {
  if (risk === null || risk === undefined) return '—';
  return RISK[risk] ?? risk;
}

/** Common keys in approval previews and task payloads. */
const FIELD: Readonly<Record<string, string>> = {
  amount: '金额',
  currency: '币种',
  target: '目标',
  service: '服务',
  host: '主机',
  note: '备注',
  reason: '原因',
  command: '命令',
  region: '区域',
  package: '软件包',
  version: '版本',
  scope: '范围',
  capability: '能力',
  action: '操作',
  parameters: '参数',
  preview: '预览',
  secret: '密钥',
  task_id: '任务 ID',
  attempt_id: '尝试 ID',
  external_id: '外部 ID',
  restart: '重启',
  payment: '支付',
  method: '方式',
  url: '地址',
  path: '路径',
  window: '窗口',
  impact: '影响',
  unit: '服务单元',
};

export function fieldLabel(key: string): string {
  return FIELD[key] ?? key;
}

const EVENT: Readonly<Record<string, string>> = {
  'task.proposed': '任务已提议',
  'task.approved': '任务已批准',
  'task.queued': '任务入队',
  'task.dispatched': '任务已派发',
  'task.started': '任务开始',
  'task.progress': '任务进展',
  'task.waiting_input': '等待输入',
  'task.retry_scheduled': '安排重试',
  'task.cancel_requested': '请求取消',
  'task.cancelled': '任务取消',
  'task.completed': '任务完成',
  'task.failed': '任务失败',
  'task.verification_started': '开始核验',
  'task.verification_finished': '核验完成',
  'task.result_unknown': '结果未知',
  'task.partially_succeeded': '部分成功',
  'approval.proposed': '审批已提议',
  'approval.previewed': '审批已预览',
  'approval.requested': '审批已请求',
  'approval.approved': '审批已批准',
  'approval.rejected': '审批已拒绝',
  'approval.expired': '审批过期',
  'approval.revoked': '审批撤销',
  'approval.consumed': '审批已消费',
  'agent.definition_published': '智能体定义发布',
  'agent.instance_created': '实例创建',
  'agent.activated': '智能体唤醒',
  'agent.heartbeat': '心跳',
  'agent.status_changed': '状态变更',
  'agent.profile_switched': '模型档案切换',
  'agent.crashed': '智能体崩溃',
  'agent.message_received': '收到消息',
  'agent.inbox_claimed': '领取消息',
  'agent.sleeping': '休眠',
  'agent.paused': '暂停',
  'agent.terminated': '终止',
  'tool.requested': '工具请求',
  'tool.rejected': '工具拒绝',
  'tool.lease_waiting': '等待租约',
  'tool.lease_acquired': '获得租约',
  'tool.started': '工具开始',
  'tool.progress': '工具进展',
  'tool.finished': '工具完成',
  'tool.failed': '工具失败',
  'tool.result_unknown': '工具结果未知',
  'tool.reconciled': '工具已对账',
  'tool.lease_released': '释放租约',
  'region.proposed': '区域提议',
  'region.blueprint_published': '蓝图发布',
  'region.provisioning': '区域开通',
  'region.testing': '区域测试',
  'region.active': '区域激活',
  'region.degraded': '区域降级',
  'region.paused': '区域暂停',
  'region.enter_requested': '请求进入',
  'region.entered': '已进入',
  'region.enter_rejected': '进入被拒',
  'region.left': '已离开',
  'region.session_revoked': '会话撤销',
  'region.session_suspended': '会话挂起',
  'region.drain_started': '开始排空',
  'region.migration_started': '开始迁移',
  'region.migration_requested': '请求迁移',
  'region.migration_stage_changed': '迁移阶段变更',
  'region.migration_completed': '迁移完成',
  'region.migration_failed': '迁移失败',
  'region.migration_rolled_back': '迁移已回滚',
  'region.migration_cancelled': '迁移已取消',
  'region.version_activated': '版本激活',
  'region.retired': '区域退役',
  'control.global_paused': '全局暂停',
  'control.global_resumed': '全局恢复',
  'control.region_paused': '区域暂停',
  'control.agent_paused': '智能体暂停',
  'control.task_cancel_requested': '请求取消任务',
  'control.node_revoked': '节点撤销',
  'control.secret_rotated': '密钥轮换',
  'control.layout_changed': '布局变更',
  'node.event_buffered': '节点事件缓存',
  'node.event_gap': '节点事件缺口',
  'node.reconnected': '节点重连',
  'node.enrolled': '节点注册',
  'node.heartbeat': '节点心跳',
  'node.offline': '节点离线',
  'model.request_prepared': '模型请求准备',
  'model.request_started': '模型请求开始',
  'model.stream_finished': '模型输出结束',
  'model.request_failed': '模型请求失败',
  'model.request_cancelled': '模型请求取消',
  'model.request_retried': '模型请求重试',
  'model.usage_recorded': '模型用量入账',
  'observation.received': '收到观察',
  'observation.deduplicated': '观察去重',
  'observation.twin_updated': '数字镜像更新',
  'observation.stale': '观察已过期',
  'observation.candidate_created': '候选事项创建',
  'observation.candidate_merged': '候选事项合并',
  'memory.proposed': '记忆提议',
  'memory.approved': '记忆批准',
  'memory.activated': '记忆生效',
  'memory.superseded': '记忆被替代',
  'memory.expired': '记忆过期',
  'memory.corrected': '记忆纠正',
  'memory.deleted': '记忆删除',
  'knowledge.drafted': '知识草稿',
  'knowledge.published': '知识发布',
  'knowledge.expired': '知识过期',
  'knowledge.withdrawn': '知识撤回',
  'knowledge.needs_review': '知识待复核',
  'optimization.proposed': '优化提议',
  'optimization.approved': '优化批准',
  'optimization.tested': '优化已测试',
  'optimization.canary_started': '优化灰度',
  'optimization.applied': '优化已应用',
  'optimization.rolled_back': '优化已回滚',
  'optimization.rejected': '优化已拒绝',
  'feedback.recorded': '反馈已记录',
  'feedback.linked': '反馈已关联',
  'verification.started': '开始核验',
  'verification.completed': '核验完成',
  'verification.failed': '核验失败',
  'secret.created': '密钥创建',
  'secret.granted': '密钥授权',
  'secret.used': '密钥使用',
  'secret.rotated': '密钥轮换',
  'secret.revoked': '密钥撤销',
  'secret.grant_denied': '密钥授权拒绝',
};

export function eventLabel(type: string | null | undefined): string {
  if (type === null || type === undefined) return '—';
  return EVENT[type] ?? type;
}

const ERROR: Readonly<Record<string, string>> = {
  AUTHENTICATION_FAILED: '用户名或密码不正确',
  PERMISSION_DENIED: '没有权限执行该操作',
  VALIDATION_FAILED: '提交的内容不合法',
  VERSION_INCOMPATIBLE: '版本不兼容',
  CONTRACT_MISMATCH: '接口契约不匹配',
  REGION_NOT_ACTIVE: '区域当前不接受任务',
  REGION_CAPACITY_FULL: '区域容量已满',
  PRESENCE_SESSION_EXPIRED: '会话已过期',
  SECRET_GRANT_EXPIRED: '密钥授权已过期',
  NODE_REVOKED: '节点已被撤销',
  TOOL_LEASE_CONFLICT: '工具租约冲突，请稍后重试',
  IDEMPOTENCY_CONFLICT: '重复请求与原始参数不一致',
  APPROVAL_STALE: '审批已失效，请重新发起',
  APPROVAL_MISSING: '审批不存在或已被处理',
  BUDGET_EXCEEDED: '任务预算已用尽',
  PROVIDER_UNHEALTHY: '模型服务不可用',
  PROVIDER_TIMEOUT: '模型服务响应超时',
  MODEL_RATE_LIMITED: '模型服务限流，请稍后重试',
  EXECUTION_TIMEOUT: '执行超时',
  ARTIFACT_MISSING: '产物不存在或已损坏',
  INTERNAL: '内部错误',
  NOT_FOUND: '请求的内容不存在',
};

interface ErrorShape {
  readonly detail?: { readonly code?: string; readonly message?: string };
  readonly message?: string;
}

export function humanError(err: unknown, fallback: string): string {
  if (err !== null && typeof err === 'object') {
    const shaped = err as ErrorShape;
    const code = shaped.detail?.code;
    if (code !== undefined && ERROR[code] !== undefined) return ERROR[code];
    if (shaped.detail?.message !== undefined && shaped.detail.message.length > 0) {
      return shaped.detail.message;
    }
    if (shaped.message !== undefined && shaped.message.length > 0) return shaped.message;
  }
  return fallback;
}
