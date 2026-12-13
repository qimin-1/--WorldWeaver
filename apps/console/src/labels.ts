/** Labels for server enums. Every mapping is total: an unknown value shows itself, never blank. */

const ACTIVITY: Record<string, string> = {
  sleeping: '休眠',
  queued: '排队中',
  reasoning: '推理中',
  waiting_tool: '等待工具',
  executing: '执行中',
  waiting_approval: '等待审批',
  verifying: '核验中',
  blocked: '受阻',
  failed: '失败',
  offline: '离线',
  paused: '已暂停',
  result_unknown: '结果未知',
  idle: '待命',
};

const ACTIVITY_TONE: Record<string, 'teal' | 'amber' | 'rose' | 'sky' | 'mute'> = {
  sleeping: 'mute',
  queued: 'sky',
  reasoning: 'teal',
  waiting_tool: 'sky',
  executing: 'teal',
  waiting_approval: 'amber',
  verifying: 'sky',
  blocked: 'rose',
  failed: 'rose',
  offline: 'mute',
  paused: 'mute',
  result_unknown: 'rose',
  idle: 'mute',
};

const TASK_STATUS: Record<string, string> = {
  proposed: '已提案',
  queued: '排队中',
  running: '运行中',
  verifying: '核验中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  result_unknown: '结果未知',
  blocked: '受阻',
};

const TASK_TONE: Record<string, 'teal' | 'amber' | 'rose' | 'sky' | 'mute'> = {
  proposed: 'mute',
  queued: 'sky',
  running: 'teal',
  verifying: 'sky',
  succeeded: 'teal',
  failed: 'rose',
  cancelled: 'mute',
  result_unknown: 'rose',
  blocked: 'amber',
};

const HEALTH: Record<string, string> = {
  healthy: '健康',
  degraded: '降级',
  unhealthy: '异常',
  unknown: '未知',
};

const HEALTH_TONE: Record<string, 'teal' | 'amber' | 'rose' | 'sky' | 'mute'> = {
  healthy: 'teal',
  degraded: 'amber',
  unhealthy: 'rose',
  unknown: 'mute',
};

const REGION_KIND: Record<string, string> = {
  service: '服务',
  device: '设备',
  virtual: '虚拟',
};

const ROLE: Record<string, string> = {
  general_manager: '总管理',
  worker: '执行者',
  observer: '观察员',
  user_assistant: '用户助手',
  global_scheduler: '全局调度',
  perception_agent: '感知',
  rule_processor: '规则处理',
  candidate_deduper: '候选去重',
  runtime_observer: '运行观察',
  health_analyst: '健康分析',
  archivist: '档案员',
  retrieval_agent: '检索',
  retention_executor: '保留执行',
  knowledge_editor: '知识编辑',
  reviewer: '审核',
};

const REGION_STATE: Record<string, string> = {
  active: '运行中',
  draining: '排空中',
  retired: '已退役',
  provisioning: '开通中',
};

const EVENT_TYPE: Record<string, string> = {
  'task.queued': '任务入队',
  'task.started': '任务开始',
  'task.progress': '任务进展',
  'task.completed': '任务完成',
  'task.failed': '任务失败',
  'task.cancelled': '任务取消',
  'task.result_unknown': '结果未知',
  'tool.started': '工具开始',
  'tool.finished': '工具完成',
  'tool.failed': '工具失败',
  'approval.requested': '审批请求',
  'approval.approved': '审批批准',
  'approval.rejected': '审批拒绝',
  'approval.revoked': '审批撤销',
  'agent.message': '智能体消息',
  'region.entered': '进入区域',
  'region.left': '离开区域',
  'region.session_revoked': '会话撤销',
  'agent.definition_published': '定义发布',
  'agent.definition_created': '定义创建',
  'model.profile_switched': '模型档案切换',
  'node.heartbeat': '节点心跳',
  'observation.recorded': '观察记录',
  'memory.written': '记忆写入',
};

const RISK: Record<string, string> = {
  R0: 'R0 无风险',
  R1: 'R1 低',
  R2: 'R2 中',
  R3: 'R3 高',
  R4: 'R4 极高',
};

const APPROVAL_MODE: Record<string, string> = {
  none: '无需审批',
  auto: '自动',
  human_required: '人工必需',
  dual_control: '双人复核',
};

const LEASE_MODE: Record<string, string> = {
  none: '无租约',
  shared: '共享',
  resource_exclusive: '资源独占',
  global_exclusive: '全局独占',
};

const SENSITIVITY: Record<string, string> = {
  public: '公开',
  internal: '内部',
  private: '私有',
  sensitive: '敏感',
  secret: '机密',
};

const SCHEDULE_STATUS: Record<string, string> = {
  active: '运行中',
  paused: '已暂停',
  ended: '已结束',
};

const SCHEDULE_TONE: Record<string, 'teal' | 'amber' | 'rose' | 'sky' | 'mute'> = {
  active: 'teal',
  paused: 'amber',
  ended: 'mute',
};

const SCHEDULE_OUTCOME: Record<string, string> = {
  created: '已建任务',
  skipped_overlap: '上一次未完成',
  skipped_daily_budget: '超出当日上限',
  skipped_missed: '错过未补',
  skipped_no_region: '区域已不存在',
  refused: '被拒绝',
  failed: '失败',
};

const SCHEDULE_OUTCOME_TONE: Record<string, 'teal' | 'amber' | 'rose' | 'sky' | 'mute'> = {
  created: 'teal',
  skipped_overlap: 'amber',
  skipped_daily_budget: 'amber',
  skipped_missed: 'mute',
  skipped_no_region: 'rose',
  refused: 'rose',
  failed: 'rose',
};

const OVERLAP_POLICY: Record<string, string> = {
  skip: '跳过',
  queue_one: '排队一个',
  allow: '允许并行',
};

const CATCH_UP: Record<string, string> = {
  none: '不补跑',
  catch_up_once: '补跑一次',
};

export type Tone = 'teal' | 'amber' | 'rose' | 'sky' | 'mute';

function pick(map: Record<string, string>, value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  return map[value] ?? value;
}

function tone(map: Record<string, Tone>, value: string | null | undefined): Tone {
  if (value === null || value === undefined) return 'mute';
  return map[value] ?? 'mute';
}

export const label = {
  activity: (v: string | null | undefined) => pick(ACTIVITY, v),
  activityTone: (v: string | null | undefined) => tone(ACTIVITY_TONE, v),
  taskStatus: (v: string | null | undefined) => pick(TASK_STATUS, v),
  taskTone: (v: string | null | undefined) => tone(TASK_TONE, v),
  health: (v: string | null | undefined) => pick(HEALTH, v),
  healthTone: (v: string | null | undefined) => tone(HEALTH_TONE, v),
  regionKind: (v: string | null | undefined) => pick(REGION_KIND, v),
  regionState: (v: string | null | undefined) => pick(REGION_STATE, v),
  role: (v: string | null | undefined) => pick(ROLE, v),
  event: (v: string | null | undefined) => pick(EVENT_TYPE, v),
  risk: (v: string | null | undefined) => pick(RISK, v),
  approvalMode: (v: string | null | undefined) => pick(APPROVAL_MODE, v),
  leaseMode: (v: string | null | undefined) => pick(LEASE_MODE, v),
  sensitivity: (v: string | null | undefined) => pick(SENSITIVITY, v),
  scheduleStatus: (v: string | null | undefined) => pick(SCHEDULE_STATUS, v),
  scheduleTone: (v: string | null | undefined) => tone(SCHEDULE_TONE, v),
  scheduleOutcome: (v: string | null | undefined) => pick(SCHEDULE_OUTCOME, v),
  scheduleOutcomeTone: (v: string | null | undefined) => tone(SCHEDULE_OUTCOME_TONE, v),
  overlapPolicy: (v: string | null | undefined) => pick(OVERLAP_POLICY, v),
  catchUp: (v: string | null | undefined) => pick(CATCH_UP, v),
  connection: (v: string) =>
    v === 'live'
      ? '实时'
      : v === 'connecting'
        ? '连接中'
        : v === 'reconnecting'
          ? '重连中'
          : '离线',
};

/** Turn a capability id into a readable phrase: `code.task.execute.v1` -> `code task execute`. */
export function capabilityPhrase(name: string): string {
  return name.replace(/\.v\d+$/, '').replace(/\./g, ' ');
}

export function shortId(id: string | null | undefined, length = 8): string {
  if (id === null || id === undefined) return '—';
  return id.length <= length ? id : id.slice(-length);
}

/** Minor currency units, as the server reports them (`spent_model_minor`). */
export function money(minor: number | null | undefined): string {
  if (minor === null || minor === undefined) return '—';
  if (minor === 0) return '0';
  return `¥${(minor / 100).toFixed(2)}`;
}

export function clockTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function dateTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** "3 天前" / "42 秒前" — a relative age from an absolute instant. */
export function ago(iso: string | null | undefined, now: number): string {
  if (iso === null || iso === undefined) return '—';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '—';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/** Seconds into a compact duration: 159209 -> "1 天 20 小时". */
export function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 60) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} 小时`;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.round((seconds % 86_400) / 3600);
  return hours === 0 ? `${days} 天` : `${days} 天 ${hours} 小时`;
}

/**
 * A judge's answer to one of its two questions.
 *
 * The judge replies with the strings `pass` / `fail`, and `null` when a question was not asked or
 * the reply could not be parsed. Three states, not two: "not answered" is a different claim from
 * "answered no", and rendering the second for the first would misreport the verification. Booleans
 * are accepted too, so an older stored result still reads correctly.
 */
export type Verdict = 'pass' | 'fail' | 'unknown';

export function verdictOf(value: unknown): Verdict {
  if (value === 'pass' || value === true) return 'pass';
  if (value === 'fail' || value === false) return 'fail';
  return 'unknown';
}

/** Chip tone for a verdict; an unanswered question gets no tone at all. */
export function verdictTone(verdict: Verdict): string {
  if (verdict === 'pass') return 'chip-teal';
  if (verdict === 'fail') return 'chip-rose';
  return '';
}

export function verdictText(verdict: Verdict): string {
  if (verdict === 'pass') return '是';
  if (verdict === 'fail') return '否';
  return '未判';
}
