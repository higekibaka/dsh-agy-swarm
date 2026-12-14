'use strict';

/**
 * dsh-agy-swarm — Host Cordis Plugin for DeepSeek Harness
 *
 * Implements a native `/swarm` multi-agent collaboration cluster:
 * - Four model tools: `swarm`, `post_message`, `read_board`, `swarm_wait`
 * - `/swarm` slash command (`ctx.commands`) + `swarm` / `swarm-monitor` skills (`ctx.skills`)
 * - Guardrail 1: Workers created with `meta: { origin: "subagent", parentSession: coordinatorId }`
 *   + `subagent/descriptor` (v3 continuable) & `subagent/catalog` (v3 named) so the native
 *   Subagent panel lists workers under their real swarm names
 * - Guardrail 2: `swarm_wait` declared exclusive (`isConcurrencySafe: () => false`) + `exec.concludeTurn()`
 *   with race-free `since` unread gate and cold `ctx.agents.resume` wakeup
 * - Guardrail 3: Typert `"dsh-swarm"` service (`getSwarmSnapshot`, `watchSwarm` stream,
 *   `getSwarmModels` for the model-dispatch permission panel) fed by board state +
 *   Host `agent/status`, `session/event`, and `agent/request-error` events
 * - Guardrail 4: model dispatch permission gate (`allowedModels` / `blockedModels`) is
 *   enforced on every entry (explicit model, inherited coordinator route, hot switch)
 */

const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const {
  PLUGIN_ID,
  SWARM_SERVICE_NAME,
  SWARM_TYPERT_PACKAGE,
  SWARM_METHODS,
  SWARM_REMOTE,
  WORKSPACE_MODES,
  AGY_BACKEND,
  AGY_MODES,
  buildSwarmResourceUri,
  parseSwarmRequest,
  parseSwarmModelsRequest,
  parseSwarmModelsResult,
  normalizeAgyLive,
  normalizeAgyUsage,
  normalizeAgyTurnTokens,
} = require('./src/protocol.js');

const {
  expandAddSpecs,
  isMonitorRoleOrName,
  normalizeWorkerDoneTag,
  parseMessageDoorbells,
  stripDoorbellsToBareNames,
  SwarmStoreManager,
} = require('./src/board-store.js');

const {
  COORDINATOR_SKILL_CONTENT,
  MONITOR_SKILL_CONTENT,
  buildCoordinatorSkillContent,
  buildWorkerSystemPrompt,
  buildAgyWorkerPromptEnvelope,
  buildCoordinatorSkillInjection,
  buildAgyCoordinatorPreamble,
} = require('./src/prompts.js');

const runtime = require('./runtime.js');
const { redactSensitiveText } = require('./src/redaction.js');
const { SwarmMcpBridgeServer, MAX_POSTS_PER_TURN } = require('./src/mcp-bridge-server.js');
/** Maximum Swarm delegation depth (host root = 0, first child = 1). */
const MAX_SWARM_DELEGATION_DEPTH = 4;
/** Hard bounds for scheduled monitor delays (setTimeout/setInterval range). */
const MIN_TIMER_DELAY_MS = 1000;
const MAX_TIMER_DELAY_MS = 2147483647;

function shortSha256(value, length = 8) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, length);
}

function clampTimerDelay(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return MIN_TIMER_DELAY_MS;
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_TIMER_DELAY_MS, Math.round(value)));
}

/**
 * Normalize the `workspace` argument of `swarm{action:"add"}`.
 *
 * Only the two host-native modes remain: `inherit` (share the caller's cwd) and
 * `share` (`ctx.worktrees.create`). The old `branch` git-clone mode is gone and
 * says so instead of silently degrading to something the caller never asked for.
 */
function normalizeWorkspaceMode(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value || value === 'inherit') return 'inherit';
  if (value === 'branch') {
    throw new Error(
      "已移除 branch (git clone) 工作区模式，请改用 workspace: 'share' (原生 git worktree) 或 'inherit'"
    );
  }
  if (!WORKSPACE_MODES.includes(value)) {
    throw new Error(
      `不支持的 workspace 模式 "${String(raw)}"：仅支持 ${WORKSPACE_MODES.join(' | ')}（默认 inherit）`
    );
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 可选外部 ACP 队友后端（软探测 ctx.get('agyAcp')，零耦合）             */
/* ------------------------------------------------------------------ */

/** Swarm 专属 Stdio MCP 桥服务名（在 AGY ACP 中工具名形如 mcp_dsh_swarm_bridge_post_message）。 */
const SWARM_MCP_SERVER_NAME = 'dsh_swarm_bridge';
/** ACP 主会话协调员专属 Stdio MCP 桥服务名前缀（派生为 dsh_swarm_coord_<8hex>）。 */
const SWARM_COORD_MCP_SERVER_NAME = 'dsh_swarm_coord';
const AGY_WORKER_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MCP_STDIO_ENTRY = path.join(__dirname, 'src', 'mcp-stdio-entry.js');
const AGY_PROGRESS_THROTTLE_MS = 500;
const AGY_AUTO_ARCHIVE_TAG = '[自动归档 · 未显式调用 post_message]';
const AGY_SILENT_NOOP_RE = /^\[(?:noop|休眠)\]$/i;
const AGY_EMPTY_TURN_MESSAGE = 'agy 本轮未调用 post_message 且未输出任何文本';
const LONG_POST_WARN_THRESHOLD = 4500;
const AGY_QUOTA_ERROR_RE =
  /\b429\b|resource_exhausted|quota[\s_-]*(?:exhausted|exceeded|limit|depleted)|rate[\s_-]*limit|too many requests|配额(?:耗尽|用尽|不足|已满|超限)|额度(?:耗尽|用尽|不足|已满|超限)/i;
const AGY_TRANSITIONAL_ACK_ONLY_RE =
  /^(?:已?收到|明白|好的|了解|收到并继续休眠|ok|ack|acknowledged|noted|got it|待命中?|继续休眠|继续等待|保持休眠|进入休眠|无需操作|无需回复|无事可做)[，,。.!！\s]*$/i;
const AGY_TRANSITIONAL_IDLE_RE =
  /^(?:(?:已?收到|明白|好的|了解|ok|ack|acknowledged|noted|got it)[，,。.!！\s]*)*(?:(?:我也?)?(?:无需(?:操作|回复|处理)|无事可做|暂无(?:新)?(?:任务|工作|需要)|继续(?:休眠|等待|待命)|保持(?:休眠|等待|待命)|进入休眠|待命中?|no action(?: needed| required)?|nothing to do|standing by|staying idle|continuing to wait|will wait)[，,。.!！\s]*)+$/i;

function isAgySilentNoopOutput(text) {
  return typeof text === 'string' && AGY_SILENT_NOOP_RE.test(text.trim());
}

/** 识别空内容、`[noop]`/`[休眠]` 或纯过渡/待命寒暄（不值得唤醒 `@coordinator`）。 */
function isAgyTransitionalAutoArchiveOutput(text) {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (isAgySilentNoopOutput(trimmed)) return true;
  if (trimmed.length > 100) return false;
  // 去掉开头或收尾的纯称呼（如 `收到 peer-b，继续休眠` 中的称呼）再判定是否为纯过渡语句
  const stripped = trimmed
    .replace(/^(?:@?[a-z][a-z0-9_-]{0,47}[，,：:\s]+)+/i, '')
    .replace(/^(?:已?收到|明白|好的|了解|ok|ack|noted)\s+@?[a-z][a-z0-9_-]{0,47}[，,。.!！\s]*/i, '')
    .trim();
  if (!stripped) return true;
  if (isAgySilentNoopOutput(stripped)) return true;
  return AGY_TRANSITIONAL_ACK_ONLY_RE.test(stripped) || AGY_TRANSITIONAL_IDLE_RE.test(stripped);
}

/** 构造 post_message 工具回执中的服务端护栏提示（Worker `[done]` 自动改写、超长帖自动落盘与软告警）。 */
function buildPostMessageReceiptNotes({
  rewrittenDoneTag = false,
  textLength = 0,
  offloaded = false,
  attachmentPath = '',
  originalLength = 0,
} = {}) {
  const warnings = [];
  if (rewrittenDoneTag === true) {
    warnings.push(
      'Worker post_message 不可使用 [done]（仅 coordinator 结项专用），服务端已自动改写为 [READY]。'
    );
  }
  const effectiveOriginalLength =
    offloaded === true && Number.isSafeInteger(originalLength) && originalLength > 0
      ? originalLength
      : textLength;
  if (offloaded === true && attachmentPath) {
    warnings.push(
      `本帖正文长度为 ${effectiveOriginalLength} 字符，服务端已自动落盘至 ${attachmentPath}，留言板仅保留安全摘要与路径指针（无需再次手动落盘）。`
    );
  } else if (Number.isSafeInteger(textLength) && textLength > LONG_POST_WARN_THRESHOLD) {
    warnings.push(
      `本帖正文长度为 ${textLength} 字符（超过 ${LONG_POST_WARN_THRESHOLD} 字符建议阈值）：请将长契约/长报告落盘至 .tmp/<task>/CONTRACT.md，板面仅发路径指针与核心结论。`
    );
  }
  return {
    ...(rewrittenDoneTag === true ? { rewritten_done_to_ready: true } : {}),
    ...(offloaded === true && attachmentPath
      ? {
          offloaded: true,
          attachment_path: attachmentPath,
          original_length: effectiveOriginalLength,
        }
      : {}),
    ...(warnings.length > 0 ? { warnings, warning: warnings.join('\n') } : {}),
  };
}

/** 判定一次外部 ACP 轮次失败是否属于配额耗尽 / 429 错误（用户取消/主动 abort 绝不误判）。 */
function isAgyQuotaExhaustedError(failure, result) {
  if (failure?.name === 'AbortError' || result?.status === 'cancelled') return false;
  if (failure?.status === 429 || failure?.statusCode === 429 || result?.statusCode === 429) {
    return true;
  }
  const combined = [
    failure ? extractErrorMessage(failure) : '',
    typeof result?.error === 'string' ? result.error : '',
    typeof result?.detail === 'string' ? result.detail : '',
    typeof result?.stopReason === 'string' ? result.stopReason : '',
  ]
    .filter(Boolean)
    .join(' | ');
  if (!combined) return false;
  return AGY_QUOTA_ERROR_RE.test(combined);
}

/** 仅识别行首为 `[自动归档 · ...]` 或 `@<收件人> [自动归档 · ...]` 的自动归档帖，避免正文引用误判。 */
function isAutoArchivedMessage(msg) {
  const text = typeof msg?.text === 'string' ? msg.text.trimStart() : '';
  if (!text) return false;
  if (text.startsWith(AGY_AUTO_ARCHIVE_TAG)) return true;
  const firstLine = text.split('\n', 1)[0];
  return /^@[^\s]+\s+/.test(firstLine) && firstLine.replace(/^@[^\s]+\s+/, '').startsWith(AGY_AUTO_ARCHIVE_TAG);
}
const AGY_RESUME_RESET_NOTICE = 'ACP 历史会话未能恢复，已以新会话继续';
/** 宿主自带 Node 运行时相对安装根的片段（绝对路径由 process.resourcesPath / execPath 现算）。 */
const NODE_RUNTIME_RELATIVE_DIRS = Object.freeze([
  'resources',
  'runtime',
  'primary-runtime',
  'dependencies',
  'node',
  'bin',
]);

/* ------------------------------------------------------------------ */
/* Config（Standard Schema + .volatile() 热更新）                        */
/* ------------------------------------------------------------------ */

/** 运行时配置默认值：模型派发权限 + 可选配额自动降级映射，开源默认均为空（零私人模型硬编码）。 */
const SWARM_CONFIG_DEFAULTS = Object.freeze({
  /**
   * 模型派发权限：开源默认完全放行。
   * - `strictAllowlist`：严格白名单开关。`true` 时白名单恒为激活态，
   *   即使 `allowedModels` 为空也**拒绝所有模型**（空名单 = 全禁，绝不放行）。
   * - `allowedModels`：`[]` 且 `strictAllowlist === false` = 不启用白名单；
   *   非空 = 仅允许列表内模型。
   * - `blockedModels`：黑名单优先，命中即一律禁止派发。
   * - `quotaFallbackModels`：可选配额耗尽/429 自动降级映射（`{ "<fromModel>": "<toModel>" }`），
   *   外部 ACP 成员单轮命中配额/429 错误时自动原地切换模型并重试一次，默认空对象。
   * 本插件绝不硬编码任何具体模型名，规则完全由用户在自己的设置里决定。
   */
  strictAllowlist: false,
  allowedModels: Object.freeze([]),
  blockedModels: Object.freeze([]),
  quotaFallbackModels: Object.freeze({}),
});

/** 手写 Standard Schema：宿主 schemastery 不可用时的零依赖兜底。 */
function makeFallbackConfigSchema() {
  const fields = [
    { key: 'strictAllowlist', kind: 'boolean', fallback: SWARM_CONFIG_DEFAULTS.strictAllowlist },
    { key: 'allowedModels', kind: 'modelRules', fallback: SWARM_CONFIG_DEFAULTS.allowedModels },
    { key: 'blockedModels', kind: 'modelRules', fallback: SWARM_CONFIG_DEFAULTS.blockedModels },
    {
      key: 'quotaFallbackModels',
      kind: 'modelMap',
      fallback: SWARM_CONFIG_DEFAULTS.quotaFallbackModels,
    },
  ];
  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-swarm',
      validate(value) {
        const input = value && typeof value === 'object' ? value : {};
        const out = {};
        const issues = [];
        for (const field of fields) {
          const raw = input[field.key];
          if (raw === undefined) {
            out[field.key] = field.fallback;
            continue;
          }
          if (field.kind === 'boolean') {
            if (typeof raw !== 'boolean') {
              issues.push({ message: `${field.key} 必须是布尔值`, path: [field.key] });
              continue;
            }
            out[field.key] = raw;
            continue;
          }
          if (field.kind === 'modelRules') {
            if (!Array.isArray(raw)) {
              issues.push({ message: `${field.key} 必须是字符串数组`, path: [field.key] });
              continue;
            }
            const badIndex = raw.findIndex((item) => typeof item !== 'string');
            if (badIndex >= 0) {
              issues.push({
                message: `${field.key}[${badIndex}] 必须是字符串`,
                path: [field.key, badIndex],
              });
              continue;
            }
            out[field.key] = normalizeModelRuleList(raw);
            continue;
          }
          if (field.kind === 'modelMap') {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
              issues.push({ message: `${field.key} 必须是键值均为字符串的映射对象`, path: [field.key] });
              continue;
            }
            let invalidKey = '';
            for (const [k, v] of Object.entries(raw)) {
              if (typeof v !== 'string') {
                invalidKey = k;
                break;
              }
            }
            if (invalidKey) {
              issues.push({
                message: `${field.key}["${invalidKey}"] 必须是字符串`,
                path: [field.key, invalidKey],
              });
              continue;
            }
            out[field.key] = normalizeQuotaFallbackModels(raw);
            continue;
          }
        }
        return issues.length > 0 ? { issues } : { value: out };
      },
    },
  };
}

/**
 * 构造 Config：优先宿主 @deepseek-ai/schemastery（字段全部 `.volatile()`，
 * 设置页保存后无需重载插件）；解析不到宿主依赖时退回手写 Standard Schema，
 * 保证纯 Node 离线单测也能正常挂载与校验。
 */
function buildConfigSchema() {
  const z = runtime.loadSchemastery();
  if (z && typeof z.object === 'function' && typeof z.string === 'function' && typeof z.number === 'function') {
    /**
     * 模型派发权限字段：schemastery 的数组 + `.volatile()` 组合在不同版本间存在
     * 差异。这里单独兜底——某个字段构造失败时只丢该字段，绝不让整套 volatile
     * 配置因此退回零依赖 Schema（那会让所有字段热更新失效）。
     */
    const modelRuleField = (fallback) => {
      if (typeof z.array !== 'function') return null;
      try {
        const schema = z.array(z.string()).default(fallback);
        return typeof schema?.volatile === 'function' ? schema.volatile() : schema;
      } catch {
        return null;
      }
    };
    const modelMapField = (fallback) => {
      if (typeof z.dict !== 'function') return null;
      try {
        const schema = z.dict(z.string()).default(fallback);
        return typeof schema?.volatile === 'function' ? schema.volatile() : schema;
      } catch {
        return null;
      }
    };
    try {
      const allowedModelsField = modelRuleField([...SWARM_CONFIG_DEFAULTS.allowedModels]);
      const blockedModelsField = modelRuleField([...SWARM_CONFIG_DEFAULTS.blockedModels]);
      const quotaFallbackField = modelMapField({ ...SWARM_CONFIG_DEFAULTS.quotaFallbackModels });
      return z.object({
        // 模型派发权限：开源默认完全放行（strictAllowlist=false 且两个列表为空）。
        strictAllowlist: z.boolean().default(SWARM_CONFIG_DEFAULTS.strictAllowlist).volatile(),
        ...(allowedModelsField ? { allowedModels: allowedModelsField } : {}),
        ...(blockedModelsField ? { blockedModels: blockedModelsField } : {}),
        ...(quotaFallbackField ? { quotaFallbackModels: quotaFallbackField } : {}),
      });
    } catch {
      // schemastery 版本差异 → 退回零依赖兜底
    }
  }
  return makeFallbackConfigSchema();
}

const Config = buildConfigSchema();

/**
 * 解包宿主 Config 值。
 *
 * schemastery 的 `.volatile()` 字段在 Standard Schema 校验后会变成
 * `{ get(), [write] }` 访问器（热更新时值会变）；若不解包，任何设置都会被
 * 当成「缺省」而回落到默认值。这里同时兼容裸值、访问器与 `{ value }` 包装。
 */
function readConfigValue(raw) {
  let current = raw;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== 'object') return current;
    if (typeof current.get === 'function') {
      try {
        current = current.get();
      } catch {
        return undefined;
      }
      continue;
    }
    if ('value' in current && Object.keys(current).length === 1) {
      current = current.value;
      continue;
    }
    return current;
  }
  return current;
}

/** 归一化可选配额降级映射（大小写不敏感去重，忽略空键/空值/自映射）。 */
function normalizeQuotaFallbackModels(raw) {
  const input = readConfigValue(raw);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const seen = new Set();
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const key = k.trim();
    const target = v.trim();
    if (!key || !target) continue;
    const lowerKey = key.toLowerCase();
    if (lowerKey === target.toLowerCase()) continue;
    if (seen.has(lowerKey)) continue;
    seen.add(lowerKey);
    out[key] = target;
  }
  return out;
}

/** 按候选模型的全部规范键（含 `agy-acp/<id>`、`agy/<id>`、裸 `<id>`）查找配额降级目标。 */
function resolveQuotaFallbackSpec(config, candidate) {
  const map = normalizeQuotaFallbackModels(config?.quotaFallbackModels);
  const entries = Object.entries(map);
  if (entries.length === 0) return '';
  const keys = new Set(modelRuleKeys(candidate));
  for (const [fromKey, toModel] of entries) {
    const ruleKeys = modelRuleKeys(fromKey);
    if (ruleKeys.some((rk) => keys.has(rk))) {
      return toModel;
    }
  }
  return '';
}

/** 只取 Swarm 运行期真正消费的字段（避免把无关键灌进 controller）。 */
function normalizeSwarmConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    strictAllowlist: readConfigValue(input.strictAllowlist) === true,
    allowedModels: normalizeModelRuleList(input.allowedModels),
    blockedModels: normalizeModelRuleList(input.blockedModels),
    quotaFallbackModels: normalizeQuotaFallbackModels(input.quotaFallbackModels),
  };
}

/* ------------------------------------------------------------------ */
/* 模型派发权限（allowedModels 白名单 / blockedModels 黑名单）            */
/* ------------------------------------------------------------------ */

/**
 * 归一化模型规则列表：只保留非空字符串，`trim()` 后按大小写不敏感去重，
 * 并保留首次出现的原始写法（设置页可原样回显）。`[]` = 不启用该条规则。
 */
function normalizeModelRuleList(list) {
  const raw = readConfigValue(list);
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
  }
  return out;
}

/**
 * 候选模型的规则键集合（全部小写）。
 *
 * 同时纳入完整 `provider/model` 键、裸 `model` 名与调用方原始 spec，
 * 因此白名单 / 黑名单规则既能按路由写法命中，也能按裸模型名命中。
 */
function modelRuleKeys(candidate) {
  const keys = new Set();
  const push = (value) => {
    if (typeof value !== 'string') return;
    const clean = value.trim().toLowerCase();
    if (clean) keys.add(clean);
  };
  if (typeof candidate === 'string') {
    push(candidate);
    const slash = candidate.indexOf('/');
    if (slash > 0 && slash < candidate.length - 1) {
      const prefix = candidate.slice(0, slash).trim().toLowerCase();
      const rest = candidate.slice(slash + 1).trim();
      push(rest);
      if (prefix === 'agy' && rest) push(`agy-acp/${rest}`);
      if (prefix === 'agy-acp' && rest) push(`agy/${rest}`);
    }
    return [...keys];
  }
  if (candidate && typeof candidate === 'object') {
    const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
    const model = typeof candidate.model === 'string' ? candidate.model.trim() : '';
    push(candidate.key);
    push(candidate.modelDisplay);
    push(candidate.requested);
    if (provider && model) {
      push(`${provider}/${model}`);
      const lowerProvider = provider.toLowerCase();
      if (lowerProvider === 'agy-acp') push(`agy/${model}`);
      else if (lowerProvider === 'agy') push(`agy-acp/${model}`);
    }
    push(model);
    if (provider && !model) push(provider);
  }
  return [...keys];
}

/**
 * 规则判定结果：黑名单优先；白名单激活时未命中即视为不在白名单。
 *
 * 白名单激活条件 = `strictAllowlist === true` **或** `allowedModels` 非空。
 * 前者保证「严格模式下取消最后一个勾选 → `allowedModels: []`」不会反转成
 * 「全部放行」：开关仍在，空名单即全禁。
 */
function describeModelRuleState(config, candidate) {
  const blocked = normalizeModelRuleList(config?.blockedModels);
  const allowed = normalizeModelRuleList(config?.allowedModels);
  const strict = readConfigValue(config?.strictAllowlist) === true;
  const keys = modelRuleKeys(candidate);
  const blockedBy = blocked.find((rule) => keys.includes(rule.toLowerCase())) || '';
  const allowedBy = allowed.find((rule) => keys.includes(rule.toLowerCase())) || '';
  const whitelistActive = strict || allowed.length > 0;
  return {
    keys,
    blocked: blockedBy !== '',
    blockedBy,
    strict,
    whitelistActive,
    allowedRuleCount: allowed.length,
    allowed: allowedBy !== '',
    permitted: blockedBy === '' && (!whitelistActive || allowedBy !== ''),
  };
}

/** 候选模型是否允许被 Swarm 派发（纯函数，供 Host 入口与单测共用）。 */
function isSwarmModelAllowed(config, candidate) {
  return describeModelRuleState(config, candidate).permitted;
}

/** 人话标签：优先 `modelDisplay`，其次 `provider/model`，最后裸 `model`。 */
function describeModelCandidateLabel(candidate) {
  if (typeof candidate === 'string') return candidate.trim() || '(未命名模型)';
  if (candidate && typeof candidate === 'object') {
    for (const value of [candidate.modelDisplay, candidate.key]) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
    const model = typeof candidate.model === 'string' ? candidate.model.trim() : '';
    if (provider && model) return `${provider}/${model}`;
    if (model) return model;
    if (provider) return provider;
  }
  return '(未命名模型)';
}

/**
 * 硬拦截：被禁或不在白名单时抛出清晰错误，绝不静默降级或绕过。
 *
 * `options.inherited === true` 用于「省略 model、继承协调员当前路由」这条路径，
 * 错误文案会明确要求显式指定允许的模型或调整 Swarm 模型设置。
 */
function assertSwarmModelAllowed(config, candidate, options = {}) {
  const state = describeModelRuleState(config, candidate);
  if (state.permitted) return true;
  const label = describeModelCandidateLabel(candidate);
  const emptyAllowlist = state.whitelistActive && state.allowedRuleCount === 0;
  const reason = state.blocked
    ? `命中禁用规则 "${state.blockedBy}"`
    : emptyAllowlist
      ? '已启用严格白名单模式但允许列表为空，当前禁止所有模型'
      : '不在白名单（allowedModels）内';
  const remedy = emptyAllowlist
    ? '请先在 Swarm 设置页「模型派发权限控制」勾选（或手动添加）至少一个允许的模型，' +
      '或关闭严格白名单模式后再派发。'
    : '请显式指定允许的模型（可用 swarm{action:"models"} 查询当前清单），' +
      '或到 Swarm 设置页「模型派发权限控制」调整白名单 / 黑名单规则。';
  if (options.inherited === true) {
    throw new Error(
      `Swarm 拒绝派发"继承的默认模型" ${label}：${reason}。` +
        `默认路由被禁用时不会静默降级；${remedy}`
    );
  }
  throw new Error(`Swarm 拒绝派发模型 ${label}：${reason}。${remedy}`);
}

/**
 * agy-acp 轮次阶段 → 面板文案。
 * 同时覆盖 dsh-agy-acp 的 onProgress phase（starting/thinking/tool/responding/...）
 * 与传统 ACP 阶段（queued/spawn/initialize/resume/load/new/configure/prompt/...）。
 */
const AGY_PHASE_LABELS = Object.freeze({
  queued: '排队等待 agy 执行槽位',
  starting: 'agy 轮次启动中',
  spawn: 'agy 进程启动中',
  spawning: 'agy 进程启动中',
  initialize: 'agy ACP 握手',
  initializing: 'agy ACP 握手',
  resume: '恢复 agy 会话',
  new: '创建 agy 会话',
  creating_session: '创建 agy 会话',
  load: '加载 agy 会话',
  loading_session: '加载 agy 会话',
  configure: '应用模型与模式',
  configuring: '应用模型与模式',
  thinking: 'agy 思考中',
  tool: 'agy 工具执行中',
  awaiting_permission: '等待权限裁决',
  responding: 'agy 生成中',
  prompt: 'agy 生成中',
  prompting: 'agy 生成中',
  cancelling: '正在取消本轮',
  stopping: '正在停止本轮',
});

function pickAgyPid(progress) {
  for (const value of [progress?.pid, progress?.processPid, progress?.workerPid]) {
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return 0;
}

/** 归一化 dsh-agy-acp 的 `onProgress(live)` 载荷为 JSON-safe `agyLive`。 */
function describeAgyProgress(progress) {
  if (!progress || typeof progress !== 'object') return null;
  const phase = typeof progress.phase === 'string' ? progress.phase.slice(0, 32) : '';
  if (!phase) return null;
  const rawActivity =
    typeof progress.activity === 'string' && progress.activity
      ? progress.activity
      : AGY_PHASE_LABELS[phase] || 'agy ' + phase;
  const activity = redactSensitiveText(rawActivity, { maxChars: 240 });
  return {
    runId: typeof progress.runId === 'string' ? progress.runId.slice(0, 64) : '',
    phase,
    pid: pickAgyPid(progress),
    activity,
  };
}

/** 从单轮返回值提取 `turnUsageSummary` → `lastTurnTokens`（兼容新旧字段口径）。 */
function extractAgyTurnUsage(result) {
  if (!result || typeof result !== 'object') return null;
  const summary = result.turnUsageSummary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  return normalizeAgyTurnTokens(summary);
}

/** 累计账单：`turns + 1` 并累加各计数字段，命中率按累计 `cacheRead / totalInput` 重算。 */
function mergeAgyUsage(previous, lastTurnTokens) {
  const base = normalizeAgyUsage(previous) || {
    turns: 0,
    stepCount: 0,
    totalInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalOutput: 0,
    thinking: 0,
    cacheHitRate: 0,
    lastTurnTokens: null,
  };
  return normalizeAgyUsage({
    turns: base.turns + 1,
    stepCount: base.stepCount + lastTurnTokens.stepCount,
    totalInput: base.totalInput + lastTurnTokens.totalInput,
    cacheRead: base.cacheRead + lastTurnTokens.cacheRead,
    cacheWrite: (base.cacheWrite || 0) + (lastTurnTokens.cacheWrite || 0),
    totalOutput: base.totalOutput + lastTurnTokens.totalOutput,
    thinking: base.thinking + lastTurnTokens.thinking,
    lastTurnTokens,
  });
}

/** 留言板桥暴露的全部工具名（与 `src/mcp-bridge-server.js` 的 BRIDGE_TOOLS 保持一致）。 */
const SWARM_BRIDGE_TOOL_NAMES = Object.freeze(['read_board', 'post_message']);
const SWARM_BRIDGE_TOOL_NAME_SET = new Set(SWARM_BRIDGE_TOOL_NAMES);

/** ACP 主会话协调员 MCP 桥暴露的全部工具名（与 `src/mcp-bridge-server.js` 的 COORDINATOR_BRIDGE_TOOLS 一致）。 */
const SWARM_COORD_TOOL_NAMES = Object.freeze(['swarm', 'read_board', 'post_message', 'swarm_wait']);
const SWARM_COORD_TOOL_NAME_SET = new Set(SWARM_COORD_TOOL_NAMES);

/** 精确允许自动放行的默认留言板桥工具名（保留导出供兼容调用与单测）。 */
const SWARM_BRIDGE_AUTO_APPROVE_TOOLS = Object.freeze([
  `mcp_${SWARM_MCP_SERVER_NAME}_read_board`,
  `mcp_${SWARM_MCP_SERVER_NAME}_post_message`,
]);
const SWARM_MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** `agy acp` 会把自己挂载的 MCP 调用包装成通用工具名，真实服务/工具名放在参数里。 */
const ACP_MCP_WRAPPER_TOOL = 'call_mcp_tool';
const BRIDGE_SERVER_FIELDS = Object.freeze(['ServerName', 'serverName', 'server_name']);
const BRIDGE_TOOL_FIELDS = Object.freeze(['ToolName', 'toolName', 'tool_name']);

/**
 * 为外部 ACP 成员生成唯一的 MCP 桥服务名：`dsh_swarm_bridge_<8位小写十六进制>`。
 *
 * 共享 `agy acp` 进程维护进程级 MCP 服务池：
 * - 多成员传固定名 `dsh_swarm_bridge`（但 `--auth-file` 不同）会触发同名碰撞而被追加哈希后缀；
 * - 传唯一服务名时 `agy acp` 原样保留不加额外后缀；
 * - 同一成员基于其强随机 `memberSessionId` 与 `(coordinatorSessionId, memberName, nodePath, authFilePath)`
 *   派生稳定唯一名，跨轮续聊与重建会话时保持同配置复用，避免每轮换名在 `agy acp` 中残留旧 MCP 子进程与重复工具声明。
 *
 * @param {object} [params]
 * @returns {string}
 */
function makeSwarmBridgeServerName({
  coordinatorSessionId = '',
  memberSessionId = '',
  memberName = '',
  nodePath = '',
  authFilePath = '',
} = {}) {
  const hasIdentity = Boolean(
    coordinatorSessionId || memberSessionId || memberName || nodePath || authFilePath
  );
  const suffix = hasIdentity
    ? crypto
        .createHash('sha256')
        .update(
          `${coordinatorSessionId}\u0000${memberSessionId}\u0000${memberName}\u0000${nodePath}\u0000${authFilePath}`
        )
        .digest('hex')
        .slice(0, 8)
    : crypto.randomBytes(4).toString('hex');
  return `${SWARM_MCP_SERVER_NAME}_${suffix}`;
}

/**
 * 为运行在 ACP 通道的主会话协调员派生稳定唯一的 MCP 服务名：`dsh_swarm_coord_<8位小写十六进制>`。
 *
 * 同一主会话在 `(coordinatorSessionId, nodePath, authFilePath)` 不变时跨轮派生完全相同的服务名，
 * 使 `AgyAcpService._acquireSession` 的 `mcpSignature` 稳定命中缓存，避免每轮触发 `session/resume`。
 *
 * @param {object} [params]
 * @returns {string}
 */
function makeSwarmCoordServerName({
  coordinatorSessionId = '',
  nodePath = '',
  authFilePath = '',
} = {}) {
  const hasIdentity = Boolean(coordinatorSessionId || nodePath || authFilePath);
  const suffix = hasIdentity
    ? crypto
        .createHash('sha256')
        .update(`${coordinatorSessionId}\u0000${nodePath}\u0000${authFilePath}`)
        .digest('hex')
        .slice(0, 8)
    : crypto.randomBytes(4).toString('hex');
  return `${SWARM_COORD_MCP_SERVER_NAME}_${suffix}`;
}

/**
 * 归一化一个可能的 MCP 参数槽位（`args` / `rawInput`）。
 *
 * @param {unknown} raw 原始槽位值
 * @returns {object | null | false} 普通对象=有效；null=该槽位未提供（仅 undefined/null）；false=非法（含空串）
 */
function normalizeWrappedMcpPayload(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    // 空串 / 纯空白字符串是“已提供但不可解析”的坏值，必须整次 fail-closed，
    // 不能当成未提供而让另一来源独自放行（见 #15 修订）。
    if (raw.trim() === '') return false;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : false;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return false;
  return raw;
}

/**
 * 收集一个 payload 中所有已定义别名字段的字符串值。
 *
 * @param {object} payload 参数对象
 * @param {readonly string[]} fields 别名键
 * @returns {string[] | null} 字符串数组；null 表示出现非字符串/空串
 */
function collectBridgeFieldValues(payload, fields) {
  const values = [];
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue;
    const value = payload[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value === '') return null;
    values.push(value);
  }
  return values;
}

/**
 * 内部共享工厂：构造绑定到指定 MCP 服务名与精确工具集合的 fail-closed 白名单判定闭包。
 */
function _createSwarmMcpToolMatcher(expectedServerName, allowedToolNames, allowedToolNameSet) {
  if (
    typeof expectedServerName !== 'string' ||
    !SWARM_MCP_SERVER_NAME_RE.test(expectedServerName)
  ) {
    return () => false;
  }
  const directApproveSet = new Set(
    allowedToolNames.map((tool) => `mcp_${expectedServerName}_${tool}`)
  );
  return function matchSwarmMcpToolName(name, toolCall) {
    if (typeof name !== 'string' || name === '') return false;
    if (directApproveSet.has(name)) return true;
    if (name !== ACP_MCP_WRAPPER_TOOL) return false;
    if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return false;

    const payloads = [];
    for (const raw of [toolCall.args, toolCall.rawInput]) {
      const payload = normalizeWrappedMcpPayload(raw);
      if (payload === false) return false;
      if (payload === null) continue;
      payloads.push(payload);
    }
    if (payloads.length === 0) return false;

    const servers = new Set();
    const tools = new Set();
    for (const payload of payloads) {
      const serverValues = collectBridgeFieldValues(payload, BRIDGE_SERVER_FIELDS);
      if (serverValues === null) return false;
      const toolValues = collectBridgeFieldValues(payload, BRIDGE_TOOL_FIELDS);
      if (toolValues === null) return false;
      for (const value of serverValues) servers.add(value);
      for (const value of toolValues) tools.add(value);
    }
    if (servers.size !== 1 || tools.size !== 1) return false;
    const [serverName] = servers;
    const [toolName] = tools;
    return serverName === expectedServerName && allowedToolNameSet.has(toolName);
  };
}

/**
 * 构造绑定到指定 MCP 桥服务名的严格白名单判定闭包（fail-closed，Worker 仅放行 read_board / post_message）。
 *
 * @param {unknown} expectedServerName 本轮签发的 MCP 桥服务名
 * @returns {(name: unknown, toolCall?: unknown) => boolean} 是否可以自动放行
 */
function createSwarmBridgeToolMatcher(expectedServerName) {
  return _createSwarmMcpToolMatcher(
    expectedServerName,
    SWARM_BRIDGE_TOOL_NAMES,
    SWARM_BRIDGE_TOOL_NAME_SET
  );
}

/**
 * 构造绑定到指定主会话协调员 MCP 服务名的严格白名单判定闭包（fail-closed，仅放行 swarm / read_board / post_message / swarm_wait）。
 *
 * @param {unknown} expectedServerName 本轮签发的协调员 MCP 桥服务名
 * @returns {(name: unknown, toolCall?: unknown) => boolean} 是否可以自动放行
 */
function createSwarmCoordToolMatcher(expectedServerName) {
  return _createSwarmMcpToolMatcher(
    expectedServerName,
    SWARM_COORD_TOOL_NAMES,
    SWARM_COORD_TOOL_NAME_SET
  );
}

/**
 * 严格判定一条 DSH 消息是否是由本会话 Swarm 控制器投递给协调员的合法门铃中继消息。
 * 供 `AgyAcpAdapter` 的 `acceptMessage` 回调使用：只放行本会话授权的 `[swarm]` relay，
 * 绝不放宽对任意 `agent-message` 或其他宿主注入消息的过滤。
 *
 * @param {unknown} msg 候选 DSH 消息
 * @param {string} coordinatorSessionId 当前主会话 ID
 * @returns {boolean}
 */
function isCoordinatorRelayMessageForSession(msg, coordinatorSessionId) {
  if (typeof coordinatorSessionId !== 'string' || !coordinatorSessionId) return false;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  if (msg.role !== 'user') return false;
  const src = msg.source;
  if (!src || typeof src !== 'object' || Array.isArray(src)) return false;
  if (src.kind !== 'agent-message' || src.form !== 'relay') return false;
  if (src.senderSessionId !== coordinatorSessionId) return false;
  if (typeof msg.content === 'string') {
    return msg.content.startsWith('[swarm]');
  }
  if (!Array.isArray(msg.content) || msg.content.length === 0) return false;
  if (!msg.content.every((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')) {
    return false;
  }
  return msg.content[0].text.startsWith('[swarm]');
}

const ACP_REMINDER_TAG_RE = /<\/?system-reminder\s*>/gi;
const ACP_RUNTIME_CONTEXT_RE =
  /Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\.[\s\S]*$/gi;

function _stripAcpRemindersChunk(raw, state) {
  if (typeof raw !== 'string' || !raw) return '';
  let out = '';
  let lastIndex = 0;
  ACP_REMINDER_TAG_RE.lastIndex = 0;
  let match;
  while ((match = ACP_REMINDER_TAG_RE.exec(raw)) !== null) {
    if (state.depth === 0 && match.index > lastIndex) {
      out += raw.slice(lastIndex, match.index);
    }
    if (match[0].startsWith('</')) {
      if (state.depth > 0) state.depth -= 1;
    } else {
      state.depth += 1;
    }
    lastIndex = ACP_REMINDER_TAG_RE.lastIndex;
  }
  if (state.depth === 0 && lastIndex < raw.length) {
    out += raw.slice(lastIndex);
  }
  return out.replace(ACP_RUNTIME_CONTEXT_RE, '').trim();
}

function _hasNonEmptyAcpMessageContent(msg) {
  if (!msg || typeof msg !== 'object') return false;
  const state = { depth: 0 };
  if (typeof msg.content === 'string') {
    return _stripAcpRemindersChunk(msg.content, state).length > 0;
  }
  if (!Array.isArray(msg.content)) return false;
  for (const part of msg.content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      if (_stripAcpRemindersChunk(part.text, state).length > 0) return true;
    } else if (state.depth === 0 && (part.type === 'image' || part.type === 'file')) {
      return true;
    }
  }
  return false;
}

/**
 * 判断非空 `turnContext.messages` 当前轮次尾部是否确实存在可投递给 ACP 的输入
 * （真实用户发言或本会话授权 `[swarm]` relay，且去除 `<system-reminder>` 后非空）。
 * 防止空轮/未授权消息轮次提前消费 `pendingCommandInjections` 或重置热切态势同步标记。
 */
function hasDeliverableAcpTurnInput(messages, coordinatorSessionId) {
  if (!Array.isArray(messages) || messages.length === 0) return true;
  const requireExplicitSource = messages.some(
    (m) => m && typeof m === 'object' && m.source && typeof m.source === 'object'
  );
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'assistant' || msg.role === 'tool') return false;
    if (msg.role !== 'user') continue;
    let accepted = false;
    if (msg.source && typeof msg.source === 'object') {
      accepted =
        msg.source.kind === 'user' || isCoordinatorRelayMessageForSession(msg, coordinatorSessionId);
    } else if (!requireExplicitSource) {
      accepted = msg.source === undefined || msg.source === null;
    }
    if (!accepted) continue;
    return _hasNonEmptyAcpMessageContent(msg);
  }
  return false;
}

/** 兼容默认固定桥服务名 `dsh_swarm_bridge` 的白名单判定导出。 */
const isSwarmBridgeToolName = createSwarmBridgeToolMatcher(SWARM_MCP_SERVER_NAME);

/** `agy`、`agy/…`、`agy-acp`、`agy-acp/…`（大小写不敏感）路由到可选外部 ACP 后端。 */
function isAgyModelSpec(raw) {
  if (typeof raw !== 'string') return false;
  const lower = raw.trim().toLowerCase();
  return (
    lower === 'agy' ||
    lower === 'agy-acp' ||
    lower.startsWith('agy/') ||
    lower.startsWith('agy-acp/')
  );
}

/** 判断 `{ provider, model }` 路由对象是否指向外部 `agy-acp` 后端。 */
function isAgyModelRoute(route) {
  if (!route || typeof route !== 'object') return false;
  const provider = typeof route.provider === 'string' ? route.provider.trim().toLowerCase() : '';
  return provider === 'agy-acp' || provider === 'agy';
}

/** 取 `agy/<spec>` 或 `agy-acp/<spec>` 的 `<spec>` 部分；裸写返回 ''。 */
function agySubSpec(raw) {
  const clean = String(raw ?? '').trim();
  const slash = clean.indexOf('/');
  return slash >= 0 ? clean.slice(slash + 1).trim() : '';
}

/** agy Worker 标识：`<slug20>-<sha8>`，满足 `/^[a-z][a-z0-9-]{0,31}$/` 且跨 swarm 唯一。 */
function makeAgyWorkerName(memberName, coordinatorSessionId, memberSessionId) {
  let slug = String(memberName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(slug)) slug = 'm' + slug;
  slug = slug.slice(0, 20).replace(/-+$/g, '') || 'm';
  const digest = crypto
    .createHash('sha256')
    .update(`${coordinatorSessionId}\u0000${memberName}\u0000${memberSessionId}`)
    .digest('hex')
    .slice(0, 8);
  const name = `${slug}-${digest}`;
  if (!AGY_WORKER_NAME_RE.test(name)) {
    throw new Error(`无法为成员 "${memberName}" 生成合法的 agy Worker 名（${name}）`);
  }
  return name;
}

const KNOWN_NON_PLAN_MODES = Object.freeze([
  'default',
  'normal',
  'off',
  'inactive',
  'accept-edits',
  'auto',
]);

/**
 * 解释 planMode 服务返回的状态快照。
 *
 * 真实宿主（`@deepseek-ai/dsh-plan-mode` → `PlanModeController.get(agent)`）返回
 * `{ active: boolean, pending?: boolean }`；部分承载端还会带 `mode` 字符串。
 * 这里只把「明确的布尔值」与「已知的 mode 字符串」当作结论，其余一律返回
 * `undefined` 交给上层 fail-closed，绝不因为 `mode: null` / `active: undefined`
 * 这类空值把普通会话误判成 Plan。
 *
 * @param {unknown} state 服务返回值
 * @returns {boolean | undefined} true=Plan，false=非 Plan，undefined=无法判定
 */
function interpretPlanModeState(state) {
  if (typeof state === 'boolean') return state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;
  const boolKeys = ['active', 'pending', 'selected', 'enabled'];
  let hasExplicitBool = false;
  for (const key of boolKeys) {
    if (!Object.prototype.hasOwnProperty.call(state, key)) continue;
    const value = state[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return undefined;
    hasExplicitBool = true;
    if (value === true) return true;
  }
  let hasValidNonPlanMode = false;
  if (typeof state.mode === 'string' && state.mode.trim() !== '') {
    const lowerMode = state.mode.trim().toLowerCase();
    if (lowerMode === 'plan') return true;
    if (!KNOWN_NON_PLAN_MODES.includes(lowerMode)) return undefined;
    hasValidNonPlanMode = true;
  }
  if (hasExplicitBool || hasValidNonPlanMode) return false;
  return undefined;
}

/**
 * 读取调用方（父会话）的 Plan 状态（严格 fail-closed）。
 *
 * 服务获取顺序：
 * 1. 优先读 `planMode` 服务（先 `agent?.ctx`，再 `ctx`）：`get(agent)`（宿主真实签名）→
 *    `get(agent.session)`（兼容把 Session 当参数的历史/替身签名）→
 *    `selectedActive(session)` + `loggedActive(session)` 组合判定 → `isActive(session || agent)`；
 * 2. 当 `planMode` 服务缺失（`null` / `undefined`，例如 DSH 桌面端在 Agent Preset 中按
 *    `isolate: { planMode: true }` 隔离了 `planMode`）时，回退读宿主平面 `sessionProjections`
 *    （先 `agent?.ctx`，再 `ctx`）：调用 `snapshot(session, ['plan'])` 并将 `values?.plan`
 *    交由 `interpretPlanModeState` 判定。
 *
 * 任何抛错、服务缺失、session 缺失或无法判定形状都退回 `true`，绝不放宽权限。
 *
 * @param {object} ctx 插件上下文
 * @param {object} agent 触发本次调用的 Agent
 * @returns {boolean} 调用方是否处于 Plan
 */
function readCallerPlanMode(ctx, agent) {
  let svc = null;
  try {
    if (agent?.ctx && typeof agent.ctx.get === 'function') {
      svc = agent.ctx.get('planMode');
    } else if (agent?.ctx?.planMode !== undefined) {
      svc = agent.ctx.planMode;
    }
  } catch {
    return true;
  }
  if (svc === null || svc === undefined) {
    try {
      if (ctx && typeof ctx.get === 'function') {
        svc = ctx.get('planMode');
      } else if (ctx?.planMode !== undefined) {
        svc = ctx.planMode;
      }
    } catch {
      return true;
    }
  }

  const session = agent && typeof agent === 'object' ? agent.session : undefined;

  if (svc === null || svc === undefined) {
    let projSvc = null;
    try {
      if (agent?.ctx && typeof agent.ctx.get === 'function') {
        projSvc = agent.ctx.get('sessionProjections');
      } else if (agent?.ctx?.sessionProjections !== undefined) {
        projSvc = agent.ctx.sessionProjections;
      }
    } catch {
      return true;
    }
    if (projSvc === null || projSvc === undefined) {
      try {
        if (ctx && typeof ctx.get === 'function') {
          projSvc = ctx.get('sessionProjections');
        } else if (ctx?.sessionProjections !== undefined) {
          projSvc = ctx.sessionProjections;
        }
      } catch {
        return true;
      }
    }
    if (
      session === undefined ||
      session === null ||
      !projSvc ||
      typeof projSvc !== 'object' ||
      typeof projSvc.snapshot !== 'function'
    ) {
      return true;
    }
    let snap;
    try {
      snap = projSvc.snapshot(session, ['plan']);
    } catch {
      return true;
    }
    const values =
      snap &&
      typeof snap === 'object' &&
      !Array.isArray(snap) &&
      snap.values &&
      typeof snap.values === 'object' &&
      !Array.isArray(snap.values)
        ? snap.values
        : null;
    if (!values || !Object.prototype.hasOwnProperty.call(values, 'plan')) return true;
    const verdict = interpretPlanModeState(values.plan);
    return verdict !== undefined ? verdict : true;
  }

  if (typeof svc !== 'object') return true;
  const readBoolean = (fn) => {
    try {
      const result = fn();
      return typeof result === 'boolean' ? result : undefined;
    } catch {
      return undefined;
    }
  };

  try {
    if (typeof svc.get === 'function') {
      let state;
      let failed = false;
      try {
        state = svc.get(agent);
      } catch {
        failed = true;
      }
      if (failed && session !== undefined) {
        try {
          state = svc.get(session);
          failed = false;
        } catch {
          failed = true;
        }
      }
      if (!failed) {
        const verdict = interpretPlanModeState(state);
        if (verdict !== undefined) return verdict;
      }
    }

    // 宿主 PlanModeController 的两个方法都接收 Session：组合判定比 get() 更贴近真值。
    if (session !== undefined) {
      const hasSelected = typeof svc.selectedActive === 'function';
      const hasLogged = typeof svc.loggedActive === 'function';
      const expected = (hasSelected ? 1 : 0) + (hasLogged ? 1 : 0);
      if (expected > 0) {
        const selected = hasSelected ? readBoolean(() => svc.selectedActive(session)) : undefined;
        const logged = hasLogged ? readBoolean(() => svc.loggedActive(session)) : undefined;
        if (selected === true || logged === true) return true;
        // 只有“所有存在的方法都明确给出布尔”时才能判非 Plan；
        // 任一方法抛错/返回非布尔都视为未能确认，继续 fail-closed，绝不当成非 Plan。
        if (selected !== undefined || logged !== undefined) {
          const provided = [selected, logged].filter((value) => value !== undefined);
          if (provided.length === expected) return false;
        }
      }
    }

    if (typeof svc.isActive === 'function') {
      const res = readBoolean(() => svc.isActive(session !== undefined ? session : agent));
      if (res !== undefined) return res;
    }

    if (typeof svc.selectedActive === 'function' && session === undefined) {
      const res = readBoolean(() => svc.selectedActive(agent));
      if (res !== undefined) return res;
    }
    if (typeof svc.loggedActive === 'function' && session === undefined) {
      const res = readBoolean(() => svc.loggedActive(agent));
      if (res !== undefined) return res;
    }
  } catch {
    return true;
  }
  return true;
}

const SANDBOX_RANK = Object.freeze({ 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 });

/** 单调收紧：从两个沙盒档位中取更严格者（read-only < workspace-write < danger-full-access）。 */
function stricterSandboxMode(a, b) {
  const validA = typeof a === 'string' && Object.hasOwn(SANDBOX_RANK, a) ? a : null;
  const validB = typeof b === 'string' && Object.hasOwn(SANDBOX_RANK, b) ? b : null;
  if (validA && validB) {
    return SANDBOX_RANK[validA] <= SANDBOX_RANK[validB] ? validA : validB;
  }
  return validA || validB || null;
}

/** 检测宿主上下文是否挂载了 planMode 或 sessionProjections 服务（任何读取抛错视为存在以保持 fail-closed）。 */
function hasPlanModeSource(ctx, agent) {
  for (const name of ['planMode', 'sessionProjections']) {
    try {
      const fromAgent =
        agent?.ctx && typeof agent.ctx.get === 'function'
          ? agent.ctx.get(name)
          : agent?.ctx?.[name];
      if (fromAgent !== null && fromAgent !== undefined) return true;
    } catch {
      return true;
    }
    try {
      const fromCtx =
        ctx && typeof ctx.get === 'function' ? ctx.get(name) : ctx?.[name];
      if (fromCtx !== null && fromCtx !== undefined) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * 根据父会话策略推导外部 agy-acp 运行模式与权限夹逼。
 * - 父会话处于 Plan 或只读沙盒（read-only）：显式传写模式（accept-edits / auto）直接报错；否则强制 plan + read-only；
 * - 父会话为 workspace-write：禁止 auto（越权报错）；默认 accept-edits；
 * - 父会话为 danger-full-access：支持 plan / accept-edits / auto / default。
 */
function resolveAgyPolicy({ sandboxMode, planMode = false, requestedMode } = {}) {
  const requested =
    typeof requestedMode === 'string' && requestedMode.trim() ? requestedMode.trim() : null;
  if (requested && !AGY_MODES.includes(requested)) {
    throw new Error(`不支持的 agy_mode "${requested}"：仅支持 ${AGY_MODES.join(' | ')}`);
  }
  const effectiveSandbox =
    typeof sandboxMode === 'string' && Object.hasOwn(SANDBOX_RANK, sandboxMode)
      ? sandboxMode
      : 'read-only';
  const restricted = planMode === true || effectiveSandbox === 'read-only';
  if (restricted) {
    if (requested === 'accept-edits' || requested === 'auto') {
      throw new Error(
        `父会话${planMode ? '处于 Plan 模式' : '是只读沙盒（read-only）'}，禁止以 agy_mode:"${requested}" 拉起外部 ACP 成员（越权）；请改用 agy_mode:"plan"`
      );
    }
    return {
      mode: 'plan',
      fullAccess: false,
      accessMode: 'read-only',
      parentSandboxMode: effectiveSandbox,
    };
  }
  if (effectiveSandbox === 'workspace-write' && requested === 'auto') {
    throw new Error(
      '父会话是工作区写入沙盒（workspace-write），禁止以 agy_mode:"auto" 拉起外部 ACP 成员（越权）；请改用 agy_mode:"accept-edits" 或 "plan"'
    );
  }
  const mode = requested ?? 'accept-edits';
  const fullAccess = effectiveSandbox === 'danger-full-access' && mode !== 'plan';
  return {
    mode,
    fullAccess,
    accessMode:
      mode === 'plan'
        ? 'read-only'
        : fullAccess
          ? 'danger-full-access'
          : effectiveSandbox === 'danger-full-access'
            ? 'workspace-write'
            : effectiveSandbox,
    parentSandboxMode: effectiveSandbox,
  };
}

/** 外部 agy 路径专用：严格读取父会话有效沙盒模式（fail-closed，绝不静默放宽）。 */
function readStrictSandboxMode(ctx, agent) {
  let svc = null;
  try {
    svc = agent?.ctx?.get?.('sandboxPolicy') ?? agent?.ctx?.sandboxPolicy ?? null;
  } catch {
    svc = null;
  }
  if (!svc) {
    try {
      svc = ctx?.get?.('sandboxPolicy') ?? ctx?.sandboxPolicy ?? null;
    } catch {
      svc = null;
    }
  }
  if (!svc || typeof svc.resolve !== 'function') {
    throw new Error(
      '宿主未提供 sandboxPolicy 服务，无法确认父会话文件边界：拒绝启动外部 agy-acp 成员（不静默放宽为 workspace-write）'
    );
  }
  let resolved;
  try {
    resolved = svc.resolve({ session: agent?.session });
  } catch (err) {
    throw new Error(
      `解析父会话 sandboxPolicy 失败：${extractErrorMessage(err)}；拒绝启动外部 agy-acp 成员`
    );
  }
  let mode = resolved && typeof resolved.mode === 'string' ? resolved.mode.trim() : '';
  if (!Object.hasOwn(SANDBOX_RANK, mode)) {
    throw new Error(
      `sandboxPolicy.resolve() 未返回已知有效 mode（收到 "${String(resolved?.mode ?? '')}"）：拒绝启动外部 agy-acp 成员`
    );
  }
  if (typeof svc.overrideOf === 'function') {
    let override;
    try {
      override = svc.overrideOf(agent?.session);
    } catch (err) {
      throw new Error(
        `读取父会话 sandboxPolicy.overrideOf() 失败：${extractErrorMessage(err)}；拒绝启动外部 agy-acp 成员`
      );
    }
    if (override !== undefined && override !== null && override !== '') {
      const cleanOverride = typeof override === 'string' ? override.trim() : '';
      if (!Object.hasOwn(SANDBOX_RANK, cleanOverride)) {
        throw new Error(
          `sandboxPolicy.overrideOf() 返回未知 mode "${String(override)}"：拒绝启动外部 agy-acp 成员`
        );
      }
      mode = cleanOverride;
    }
  }
  return mode;
}

/** 把成员持久化权限与父会话「当前」策略取更严格的交集（只收紧、绝不提权）。 */
function clampAgyTurnPolicy(persisted, live) {
  let mode = AGY_MODES.includes(persisted?.agyMode) ? persisted.agyMode : 'plan';
  let accessMode =
    typeof persisted?.agyAccessMode === 'string' && Object.hasOwn(SANDBOX_RANK, persisted.agyAccessMode)
      ? persisted.agyAccessMode
      : mode === 'plan'
        ? 'read-only'
        : 'workspace-write';
  let fullAccess = persisted?.agyFullAccess === true && mode !== 'plan' && accessMode === 'danger-full-access';
  if (live) {
    const liveMode = Object.hasOwn(SANDBOX_RANK, live.sandboxMode) ? live.sandboxMode : 'read-only';
    if (live.planMode === true || liveMode === 'read-only') {
      mode = 'plan';
      fullAccess = false;
      accessMode = 'read-only';
    } else {
      if (liveMode !== 'danger-full-access') fullAccess = false;
      if (SANDBOX_RANK[accessMode] > SANDBOX_RANK[liveMode]) accessMode = liveMode;
      if (!fullAccess && accessMode === 'danger-full-access') accessMode = 'workspace-write';
    }
  }
  // workspace-write 沙盒下禁止 auto，自动夹逼到 accept-edits。
  if (accessMode === 'workspace-write' && mode === 'auto') {
    mode = 'accept-edits';
  }
  if (mode === 'plan' || accessMode === 'read-only') {
    mode = 'plan';
    fullAccess = false;
    accessMode = 'read-only';
  }
  return { mode, planMode: mode === 'plan', fullAccess, accessMode, live: Boolean(live) };
}

/** 解析可用于拉起 Stdio MCP 子进程的纯 Node 可执行文件（Electron 下避开 Electron 本体）。 */
async function resolveNodeExecutable(options = {}) {
  const execPath = options.execPath ?? process.execPath;
  const versions = options.versions ?? process.versions;
  const platform = options.platform ?? process.platform;
  const resourcesPath = options.resourcesPath ?? process.resourcesPath;
  const existsSync = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
  const subprocess = options.subprocess ?? null;
  const safeExists = (p) => {
    try {
      return Boolean(p) && existsSync(p);
    } catch {
      return false;
    }
  };
  if (!versions?.electron && safeExists(execPath)) return execPath;
  const exe = platform === 'win32' ? 'node.exe' : 'node';
  const installRoots = [];
  const pushRoot = (value) => {
    if (typeof value !== 'string' || !value) return;
    const resolved = path.resolve(value);
    if (!installRoots.includes(resolved)) installRoots.push(resolved);
  };
  if (typeof resourcesPath === 'string' && resourcesPath) {
    pushRoot(path.dirname(path.resolve(resourcesPath)));
    pushRoot(path.resolve(resourcesPath));
  }
  const execDir = execPath ? path.dirname(String(execPath)) : '';
  if (execDir) pushRoot(execDir);
  const candidates = [];
  for (const root of installRoots) {
    for (const candidate of [
      path.resolve(root, ...NODE_RUNTIME_RELATIVE_DIRS, exe),
      path.resolve(root, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', exe),
      path.resolve(root, 'node_modules', '.bin', exe),
    ]) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  for (const candidate of candidates) {
    if (safeExists(candidate)) return candidate;
  }
  if (subprocess && typeof subprocess.resolveExecutable === 'function') {
    try {
      const resolved = await subprocess.resolveExecutable('node');
      if (typeof resolved === 'string' && resolved) return resolved;
    } catch {
      // fall through
    }
  }
  throw new Error(
    '无法定位纯 Node 可执行文件以启动 Swarm MCP 桥（Electron 宿主下 process.execPath 不可用）'
  );
}

/** 生成比文本内最长反引号串更长的围栏，防止归档正文中的 @ 触发误唤醒。 */
function fenceAroundText(text) {
  const runs = String(text).match(/`+/g) || [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/**
 * Host dependency loader with a zero-dependency fallback.
 *
 * Desktop DSH bundles every `@deepseek-ai/*` runtime package inside its
 * Electron archive, so a plain `require` from the plugin directory raises
 * MODULE_NOT_FOUND and the plugin silently degraded to its hand-written
 * fallbacks. `runtime.requireHostModule` first tries the plain `require`
 * (profile-hoisted layouts), then resolves the specifier against host entry
 * anchors (the desktop runtime's own node_modules, CLI layouts, ...) and
 * requires that entry by path. The archive layout knowledge lives only in
 * `runtime.js`; nothing here spawns a process or reads the archive directly.
 *
 * Missing / ESM-only / unreadable modules still return `null`, so every
 * caller keeps its fallback and the pure-Node offline suite stays
 * dependency-free — no host package is ever required for the plugin to boot.
 */
function tryRequire(specifier) {
  return runtime.requireHostModule(specifier);
}

// Do not read an undeclared service on a Cordis Context if get() returned undefined.
function optionalService(ctx, name) {
  return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name];
}

/**
 * Lazy `@deepseek-ai/dsh-scope` access.
 *
 * Host `agent/status` is dispatched with `scopeTarget(base, agent)` as the
 * listener `this` and a payload of only `{ status }`; the carrier agent can
 * ONLY be recovered through `carrierKeyOf(this)`. The module is resolved
 * lazily so a unit-test sandbox (and the browser bundle split) never pays for
 * a hard dependency, and `setDshScopeForTests` gives the regression suite a
 * seam to exercise the carrier path without the shipped package.
 */
let dshScopeResolved = false;
let dshScopeModule = null;

function resolveDshScope() {
  if (!dshScopeResolved) {
    dshScopeResolved = true;
    dshScopeModule = tryRequire('@deepseek-ai/dsh-scope');
  }
  return dshScopeModule;
}

/** Test seam: inject a fake `@deepseek-ai/dsh-scope` carrier reader. */
function setDshScopeForTests(scope) {
  dshScopeResolved = true;
  dshScopeModule = scope || null;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function createUserMessageCompat(input) {
  const dshLlm = tryRequire('@deepseek-ai/dsh-llm');
  if (dshLlm && typeof dshLlm.createUserMessage === 'function') {
    return dshLlm.createUserMessage(input);
  }
  return deepFreeze(
    structuredClone({
      ...input,
      role: 'user',
      id: crypto.randomUUID(),
    })
  );
}

/**
 * Build a first-party DSH tool definition via `@deepseek-ai/dsh-tools` when
 * available in Host, or a 1:1 compatible JSON-Schema tool object in unit tests.
 */
function buildToolCompat(options) {
  const { executionMode: explicitMode, ...dshOptions } = options;
  const normalizedOutput = {
    ...dshOptions.output,
    schema: dshOptions.output?.schema || { type: 'object', additionalProperties: true },
  };
  const dshInput = {
    ...dshOptions,
    output: normalizedOutput,
  };

  const dshTools = tryRequire('@deepseek-ai/dsh-tools');
  let tool = null;
  if (dshTools && typeof dshTools.defineTool === 'function') {
    tool = dshTools.defineTool(dshInput);
  } else {
    const properties = {};
    const required = [];
    for (const [key, spec] of Object.entries(dshInput.parameters || {})) {
      const { required: isReq, ...rest } = spec;
      properties[key] = rest;
      if (isReq === true) required.push(key);
    }
    tool = {
      name: dshInput.name,
      description: dshInput.description,
      ...(typeof dshInput.deferLoading === 'boolean' ? { deferLoading: dshInput.deferLoading } : {}),
      parameters: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
      output: {
        schema: normalizedOutput.schema,
        render(args, value) {
          return normalizedOutput.render(args, value);
        },
        ...(normalizedOutput.presentationMeta
          ? {
              presentationMeta(args, value) {
                return normalizedOutput.presentationMeta(args, value);
              },
            }
          : {}),
      },
      async execute(args, exec) {
        return dshInput.execute(args || {}, exec || {});
      },
    };
    if (dshInput.presentCall) tool.presentCall = dshInput.presentCall;
    if (dshInput.presentResult) tool.presentResult = dshInput.presentResult;
    if (dshInput.isConcurrencySafe) tool.isConcurrencySafe = dshInput.isConcurrencySafe;
  }

  if (typeof dshInput.deferLoading === 'boolean' && !Object.hasOwn(tool, 'deferLoading')) {
    Object.defineProperty(tool, 'deferLoading', {
      value: dshInput.deferLoading,
      enumerable: true,
      configurable: true,
    });
  }

  const mode =
    typeof dshInput.isConcurrencySafe === 'function' && dshInput.isConcurrencySafe({}) === true
      ? 'parallel'
      : 'exclusive';
  if (!Object.hasOwn(tool, 'executionMode')) {
    Object.defineProperty(tool, 'executionMode', {
      value: explicitMode || mode,
      enumerable: true,
      configurable: true,
    });
  }
  return tool;
}

/**
 * Build a balanced fork seed from `events` up through `boundary` (inclusive).
 *
 * Host `@deepseek-ai/dsh-session#buildForkSeed` is authoritative when present.
 * The offline fallback stays tiny, but it must still close an OPEN
 * turn/step/tool-call: a swarm fork is usually taken from a coordinator that is
 * mid-turn, and an unclosed seed makes the child's replayed history invalid.
 */
function buildBalancedForkSeed(events, boundary) {
  if (!Array.isArray(events) || events.length === 0) return { seed: [], inheritedEventCount: 0 };
  const resolvedBoundary =
    boundary !== undefined && boundary !== null
      ? boundary
      : events[events.length - 1]?.seq ?? events.length - 1;
  if (
    !Number.isSafeInteger(resolvedBoundary) ||
    resolvedBoundary < 0 ||
    resolvedBoundary >= events.length
  ) {
    throw new Error(
      `无效的 fork 边界 seq=${String(resolvedBoundary)}（源会话共 ${events.length} 条事件）`
    );
  }

  const dshSession = tryRequire('@deepseek-ai/dsh-session');
  if (dshSession && typeof dshSession.buildForkSeed === 'function') {
    return {
      seed: dshSession.buildForkSeed(events, resolvedBoundary),
      inheritedEventCount: resolvedBoundary + 1,
    };
  }

  const seed = structuredClone(events.slice(0, resolvedBoundary + 1));
  const time = seed[seed.length - 1]?.time ?? Date.now();
  let seq = resolvedBoundary + 1;
  const push = (type, data) => seed.push({ type, seq: seq++, time, data });
  push('session/end-seed', { inherited: true });

  let turn = null;
  let step = null;
  const calls = new Map();
  for (const ev of seed) {
    if (ev.type === 'turn/start') {
      turn = ev.data?.turn ?? 1;
      step = null;
      calls.clear();
    } else if (ev.type === 'turn/end') {
      turn = null;
      step = null;
      calls.clear();
    } else if (ev.type === 'step/start') {
      step = ev.data?.step ?? 1;
    } else if (ev.type === 'step/end') {
      step = null;
    } else if (ev.type === 'tool/call' && ev.data?.callId) {
      calls.set(ev.data.callId, ev.data);
    } else if (ev.type === 'tool/result' && ev.data?.callId) {
      calls.delete(ev.data.callId);
    }
  }

  for (const [callId, call] of calls) {
    push('tool/result', {
      callId,
      name: call.name || 'unknown',
      isError: true,
      error: { code: 'TOOL_OUTCOME_UNKNOWN', message: 'Forked before tool completed' },
      content: [
        { type: 'text', text: 'Tool execution was still in flight when this session forked.' },
      ],
    });
  }
  if (step !== null) push('step/end', { step, reason: { kind: 'forked' } });
  if (turn !== null) push('turn/end', { turn, reason: { kind: 'forked' } });
  return { seed, inheritedEventCount: resolvedBoundary + 1 };
}

/**
 * Parse the strictly supported monitor cron shape: exactly 'x * * * *' or
 * '*\/N * * * *' with 1 <= N <= 10080 minutes. Any concrete hour/day/month/
 * weekday field is rejected instead of being silently approximated.
 */
function parseCronIntervalMs(cronExpr) {
  const raw = String(cronExpr || '').trim();
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段，收到："' + raw + '"');
  }
  const [minField, hourField, dayField, monthField, weekdayField] = fields;
  const trailing = [hourField, dayField, monthField, weekdayField];
  if (!trailing.every((field) => field === '*')) {
    throw new Error(
      '暂不支持复杂日历字段（时/日/月/星期必须全为 *），仅支持 "*/N * * * *" 形式，收到："' + raw + '"'
    );
  }
  if (minField === '*') return 60000;
  const stepMatch = /^\*\/(\d+)$/.exec(minField);
  if (!stepMatch) {
    throw new Error(
      '不支持的分钟字段 "' + minField + '"：仅支持 "*" 或 "*/N"（N 为 1..10080 的整数分钟）'
    );
  }
  const mins = Number(stepMatch[1]);
  if (!Number.isSafeInteger(mins) || mins < 1 || mins > 10080) {
    throw new Error('Cron 分钟步长必须在 1..10080 之间，收到：' + stepMatch[1]);
  }
  return clampTimerDelay(mins * 60000);
}

function extractErrorMessage(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const code = err.code || err.status || err.statusCode;
  const msg = err.message || err.reason || String(err);
  return code ? `[${code}] ${msg}` : String(msg);
}

/**
 * 写入成员 `lastError` 并推流到面板的错误文本统一脱敏并限长。
 * 桥接报错里可能带 `--auth-file <路径>`、Token 或用户主目录，绝不能原样外泄。
 */
function redactErrorText(value, maxChars = 400) {
  return redactSensitiveText(value, { maxChars });
}

/** 活动摘要（工具名 / 思考片段 / 回复片段）统一脱敏并限长。 */
function redactActivityText(value, maxChars = 160) {
  return redactSensitiveText(value, { maxChars });
}

const MAX_AGY_DENIED_SUMMARY_ITEMS = 3;
const MAX_AGY_DENIED_NAME_CHARS = 80;
const MAX_AGY_DENIED_REASON_CHARS = 120;

function collapseSingleLineText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 将 `deniedActions` 整理为去重、限条数且脱敏的有界摘要。 */
function formatAgyDeniedActionsSummary(rawActions) {
  const list = Array.isArray(rawActions) ? rawActions : [];
  if (list.length === 0) return '';
  const uniqueEntries = [];
  const seen = new Set();
  let validCount = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawLabel =
      collapseSingleLineText(item.name) || collapseSingleLineText(item.tool) || 'unknown';
    const safeLabel = redactSensitiveText(rawLabel, { maxChars: MAX_AGY_DENIED_NAME_CHARS });
    const rawReason = collapseSingleLineText(item.reason);
    const safeReason = rawReason
      ? redactSensitiveText(rawReason, { maxChars: MAX_AGY_DENIED_REASON_CHARS })
      : '';
    const entry = safeReason ? `${safeLabel} — ${safeReason}` : safeLabel;
    validCount += 1;
    if (!seen.has(entry)) {
      seen.add(entry);
      if (uniqueEntries.length < MAX_AGY_DENIED_SUMMARY_ITEMS) {
        uniqueEntries.push(entry);
      }
    }
  }
  if (validCount === 0 || uniqueEntries.length === 0) return '';
  const countTag = validCount > 1 ? ` ${validCount} 次` : '';
  const moreTag = seen.size > uniqueEntries.length ? ' 等' : '';
  return `本轮记录到权限拒绝${countTag}：${uniqueEntries.join('；')}${moreTag}`;
}

function formatAgyEmptyTurnError(result) {
  const rawDenied = Array.isArray(result?.deniedActions)
    ? result.deniedActions
    : Array.isArray(result?.denied_actions)
      ? result.denied_actions
      : [];
  const summary = formatAgyDeniedActionsSummary(rawDenied);
  if (!summary) return AGY_EMPTY_TURN_MESSAGE;
  return `${AGY_EMPTY_TURN_MESSAGE}（${summary}）`;
}

function parseToolArgumentsObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function formatToolActivity(eventData) {
  const toolName = eventData?.name || eventData?.toolName || '';
  if (!toolName) return '执行工具中';
  const args = parseToolArgumentsObject(
    eventData?.arguments ?? eventData?.input ?? eventData?.args
  );
  if (args) {
    if (typeof args.description === 'string' && args.description.trim()) {
      return `${toolName}: ${args.description.trim()}`;
    }
    if (typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
      return `${toolName}: ${args.toolSummary.trim()}`;
    }
    const rawFilePath = args.file_path ?? args.Path ?? args.path;
    if (typeof rawFilePath === 'string' && rawFilePath.trim()) {
      const p = path.basename(rawFilePath.trim());
      return `${toolName} (${p})`;
    }
    if (typeof args.action === 'string' && args.action.trim()) {
      const targetSuffix =
        typeof args.name === 'string' && args.name.trim() ? ` (${args.name.trim()})` : '';
      return `${toolName}:${args.action.trim()}${targetSuffix}`;
    }
  }
  return `调用 ${toolName}`;
}

function syncHostSessionTitle(ctx, agent, title) {
  if (!agent?.session || typeof title !== 'string' || !title.trim()) return false;
  try {
    const titleSvc = ctx?.get?.('sessionTitle') || ctx?.sessionTitle;
    if (titleSvc && typeof titleSvc.rename === 'function') {
      titleSvc.rename(agent.session, title.trim());
      return true;
    }
  } catch {
    // Non-fatal: mock or headless environments without live sessionTitle ignore this.
  }
  return false;
}

function readAgentModelRoute(agent) {
  if (!agent) return { provider: '', model: '', reasoningEffort: '' };
  try {
    const current =
      typeof agent.model?.current === 'function'
        ? agent.model.current()
        : agent.model?.current;
    if (current && (current.provider || current.model)) {
      return {
        provider: String(current.provider || ''),
        model: String(current.model || ''),
        reasoningEffort: current.reasoningEffort ? String(current.reasoningEffort) : '',
      };
    }
  } catch {
    // fall through
  }
  try {
    const hdr = agent.session?.requestHeader?.()?.config;
    if (hdr && (hdr.provider || hdr.model)) {
      return {
        provider: String(hdr.provider || ''),
        model: String(hdr.model || ''),
        reasoningEffort: hdr.reasoningEffort ? String(hdr.reasoningEffort) : '',
      };
    }
  } catch {
    // fall through
  }
  return { provider: '', model: '', reasoningEffort: '' };
}

/**
 * Read an agent's effective working directory.
 *
 * Host contract: workingDirectory.get(session) takes the Session, NOT the Agent.
 * Test doubles that expose a bare field are only consulted when no session is
 * available, so a strict host-like mock that throws on a wrong argument is
 * respected instead of silently swallowed.
 */
function readAgentCwd(ctx, agent) {
  if (!agent) return process.cwd();
  const wd =
    (typeof agent?.ctx?.get === 'function' ? agent.ctx.get('workingDirectory') : undefined) ??
    (typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory);
  if (agent.session && wd && typeof wd.get === 'function') {
    return wd.get(agent.session);
  }
  if (!agent.session && wd && typeof wd.get === 'function') {
    const val = wd.get(agent);
    if (typeof val === 'string' && val) return val;
  }
  return agent.session?.header?.cwd || agent.cwd || process.cwd();
}

/**
 * Extract a human-readable failure message from a host failure object without
 * ever producing "[object Object]".
 */
function extractFailureMessage(failure) {
  if (failure === undefined || failure === null) return '';
  if (typeof failure === 'string') return failure.trim();
  if (typeof failure !== 'object') return String(failure);
  const candidates = [failure.message, failure.reason, failure.code];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') {
      const nested = extractFailureMessage(candidate);
      if (nested) return nested;
    }
  }
  try {
    const serialized = JSON.stringify(failure);
    if (serialized && serialized !== '{}') return serialized;
  } catch {
    // ignore non-serializable failures
  }
  return '';
}

/** Build a legal DSH UserMessage for an inter-agent relay. */
function makeUserMessage(text, senderSessionId) {
  const content = [{ type: 'text', text: String(text ?? '') }];
  const source = {
    kind: 'agent-message',
    form: 'relay',
    ...(senderSessionId ? { senderSessionId } : {}),
  };
  const dshLlm = tryRequire('@deepseek-ai/dsh-llm');
  if (dshLlm && typeof dshLlm.createUserMessage === 'function') {
    return dshLlm.createUserMessage({ content, source });
  }
  return deepFreeze(
    structuredClone({
      role: 'user',
      content,
      source,
      id: crypto.randomUUID(),
    })
  );
}

/**
 * Does this agent still have work queued or in flight?
 *
 * Host truth: the real `ReactLoopInbox` exposes `nextTurn` (array),
 * `nextStep` (array) and `hasPending`; `agent/status === 'running'` means a
 * turn is executing right now. A `session/event` `turn/end` therefore NEVER
 * implies "idle": parking a member that still has a queued next turn would
 * strand the wakeup and lose the doorbell. Test doubles keep using `size` /
 * `length`, which are accepted as a conservative fallback.
 */
function hasPendingAgentWork(agent) {
  if (!agent) return false;
  if (agent.status === 'running') return true;
  const inbox = agent.inbox;
  if (!inbox) return false;
  if (typeof inbox.hasPending === 'function') {
    try {
      if (inbox.hasPending()) return true;
    } catch {
      // A throwing probe cannot prove the inbox is empty: stay conservative.
      return true;
    }
  } else if (inbox.hasPending === true) {
    return true;
  }
  if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0) return true;
  if (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0) return true;
  if (typeof inbox.size === 'number' && inbox.size > 0) return true;
  if (typeof inbox.length === 'number' && inbox.length > 0) return true;
  return false;
}

/**
 * Real delegation depth, exactly as host `@deepseek-ai/dsh-subagent` computes
 * it: `max(header.delegationDepth, agent.options.subagentDepth)`.
 *
 * Reading the session header alone under-counts a resumed agent whose runtime
 * `subagentDepth` is already 4: the child would be created at depth 1 and
 * escape MAX_SWARM_DELEGATION_DEPTH entirely.
 */
function readAgentDelegationDepth(agent) {
  const runtime = agent?.options?.subagentDepth;
  if (
    runtime !== undefined &&
    (!Number.isSafeInteger(runtime) || runtime < 0 || Object.is(runtime, -0))
  ) {
    throw new TypeError('agent subagentDepth must be a non-negative safe integer');
  }
  const header = agent?.session?.header?.delegationDepth ?? 0;
  if (!Number.isSafeInteger(header) || header < 0) {
    throw new TypeError('session header delegationDepth must be a non-negative safe integer');
  }
  return Math.max(header, runtime ?? 0);
}

/**
 * Capture the caller's EFFECTIVE security policy to seed into one delegation.
 * MUST run synchronously before the first await: a later parent switch belongs
 * to the parent's future, not to this child.
 *
 * `sandboxMode` is the resolved mode (explicit override, then the service
 * resolution, then the deployment default). Without it a fork from a member
 * whose history carries `sandbox/mode: danger-full-access` would silently
 * inherit that wide grant.
 */
function captureDelegatedPolicyOverrides(parentAgent) {
  const parentCtx = parentAgent?.ctx;
  const parentSession = parentAgent?.session;
  const sbSvc = parentCtx?.get?.('sandboxPolicy') ?? parentCtx?.sandboxPolicy;
  const explicitSandbox = sbSvc?.overrideOf?.(parentSession);
  const resolvedSandbox =
    explicitSandbox ??
    (parentSession && typeof sbSvc?.resolve === 'function'
      ? sbSvc.resolve({ session: parentSession })?.mode
      : undefined) ??
    sbSvc?.defaultMode;
  const permSvc = parentCtx?.get?.('permissionPresets') ?? parentCtx?.permissionPresets;
  const preset = permSvc?.current?.(parentSession);
  const permissionPreset = preset && preset !== 'custom' ? preset : undefined;
  const hasApproval = (parentCtx?.get?.('approval') ?? parentCtx?.approval) !== undefined;
  const parentAgentPreset = parentSession?.header?.agentPreset;
  return {
    sandboxMode: resolvedSandbox,
    explicitSandbox,
    permissionPreset,
    approvalPolicy: hasApproval ? 'never' : undefined,
    hasSecurityServices: Boolean(sbSvc || permSvc || hasApproval),
    ...(typeof parentAgentPreset === 'string' && parentAgentPreset
      ? { agentPreset: parentAgentPreset }
      : {}),
  };
}

function readAgentTurnNumber(ctx, agent) {
  try {
    const tb = ctx?.agents?.turnBoundaryOf?.(agent.session);
    if (tb && Number.isInteger(tb.lastTurn)) return tb.lastTurn;
  } catch {
    // ignore
  }
  return 0;
}

class SwarmHostController {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    // 运行期字段统一按契约归一化（0 = 无限），其它宿主/测试注入的键原样保留。
    this.config = { ...config, ...normalizeSwarmConfig(config) };
    this.stores = new SwarmStoreManager({ baseDir: readConfigValue(config.baseDir) });
    this.liveHandles = new Map();
    this.monitorTasks = new Map();
    this.disposed = false;
    this._taskSeq = 0;
    /** Pending create/resume operations, awaited by dispose before teardown. */
    this.inFlightOps = new Set();
    /** Per-member cancellation controllers for in-flight lifecycle operations. */
    this.memberAborts = new Map();
    this.disposeAbortController = new AbortController();
    /** Live watchSwarm generators that must be woken on dispose. */
    this.activeStreamWakers = new Set();
    /** Per-store member names reserved while an add is in flight. */
    this.creatingNames = new Map();
    /** 惰性创建的 Swarm 专属 MCP Loopback 桥。 */
    this.mcpBridge = null;
    /** 运行中的 agy-acp 轮次（memberSessionId -> { epoch, promise, coordinatorSessionId, memberName, agyWorkerName, acpSessionId }）。 */
    this.agyTurns = new Map();
    /** `/swarm <task>` 待注入上下文映射（messageId -> { sessionId, panelUri, graphUri, commandId }）。 */
    this.pendingCommandInjections = new Map();
    /** 轻量队列 ID 镜像（sessionId -> { 'next-turn': string[], 'next-step': string[] }），用于跟踪 QueueDock 编辑/移除。 */
    this.pendingInboxMirrors = new Map();
    /** 缓存解析出的纯 Node 可执行文件路径，避免每个 ACP 轮次重复扫描文件系统。 */
    this._cachedNodePath = '';
    /** 记录每个主会话最近一次协调员工具执行引擎（'dsh' | 'acp'），用于识别原生↔ACP 热切换态势同步。 */
    this._lastCoordinatorRouteEngine = new Map();
    /** 原生 DSH 成员单轮报错去重集合（sessionId）：避免同轮 agent/request-error + turn/end(error) 重复叠加 errorStreak。 */
    this._turnErrorCounted = new Set();
  }

  _markTurnErrorCounted(sessionId) {
    if (!sessionId) return true;
    if (this._turnErrorCounted.has(sessionId)) return false;
    this._turnErrorCounted.add(sessionId);
    return true;
  }

  _clearTurnErrorCounted(sessionId) {
    if (sessionId) this._turnErrorCounted.delete(sessionId);
  }

  /** 热更新运行期配置（设置页保存 / loader/volatile-update）：不改动既有成员。 */
  applyConfig(next = {}) {
    if (this.disposed) return false;
    const normalized = normalizeSwarmConfig({ ...this.config, ...next });
    this.config = { ...this.config, ...normalized };
    return true;
  }

  async dispose() {
    if (this.disposed) {
      await Promise.allSettled([...this.inFlightOps]);
      await this._closeMcpBridge();
      this.stores.dispose();
      return;
    }
    this.disposed = true;
    this._turnErrorCounted.clear();
    try {
      this.disposeAbortController.abort();
    } catch {
      // ignore
    }
    for (const controller of this.memberAborts.values()) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    this.memberAborts.clear();
    // 吊销全部桥 Token，并通知 agyAcp 服务停止运行中的外部队友轮次。
    try {
      this.mcpBridge?.revokeAll();
    } catch {
      // ignore
    }
    const agySvc = this._getAgyService();
    for (const turn of this.agyTurns.values()) {
      try {
        agySvc?.stopWorker?.(turn.agyWorkerName, turn.acpSessionId || undefined);
      } catch {
        // ignore
      }
    }
    for (const sessionId of [...this.monitorTasks.keys()]) {
      this._clearMonitorTasksForSession(sessionId);
    }
    for (const wake of [...this.activeStreamWakers]) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
    this.activeStreamWakers.clear();
    await Promise.allSettled([...this.inFlightOps]);
    const entries = [...this.liveHandles.entries()];
    this.liveHandles.clear();
    await Promise.allSettled(
      entries.map(async ([sessionId, handle]) => {
        try {
          this._cancelAgent(handle?.agent, 'swarm controller disposed');
          await handle?.dispose?.();
        } catch {
          // ignore teardown errors
        }
        this.memberAborts.delete(sessionId);
      })
    );
    this.agyTurns.clear();
    this.pendingCommandInjections.clear();
    this.pendingInboxMirrors.clear();
    this._lastCoordinatorRouteEngine.clear();
    await this._closeMcpBridge();
    this.stores.dispose();
  }

  /**
   * 登记一条由 `/swarm <任务>` 入队的用户消息 ID，待 `agent/pre-step` 认领该消息时
   * 以 `skill-invocation` 上下文消息注入协调员技能说明，保持用户原始发言不被篡改。
   */
  queueCommandSkillInjection(messageId, meta = {}) {
    if (!messageId || typeof messageId !== 'string' || this.disposed) return;
    if (this.pendingCommandInjections.size >= 256) {
      const oldestKey = this.pendingCommandInjections.keys().next().value;
      if (oldestKey !== undefined) this.pendingCommandInjections.delete(oldestKey);
    }
    const sessionId = String(meta.sessionId || '');
    this.pendingCommandInjections.set(messageId, {
      sessionId,
      panelUri: meta.panelUri || (sessionId ? buildSwarmResourceUri(sessionId) : ''),
      graphUri: meta.graphUri || (sessionId ? buildSwarmResourceUri(sessionId, 'graph') : ''),
      commandId: String(meta.commandId || ''),
    });
  }

  /**
   * 同步 `agent/inbox/spliced` 事件：
   * - 用户在 QueueDock 编辑排队消息（`removedCount === 1 && inserted.length === 1 && outcome === 'canceled'`）时迁移待注入绑定；
   * - 用户在 QueueDock 删除排队消息或取消清空队列时移除待注入绑定，杜绝残留或串台。
   */
  syncInboxSpliceForCommandInjections(sessionId, splice) {
    if (!sessionId || !splice || typeof splice !== 'object') return;
    const target = splice.target;
    if (target !== 'next-turn' && target !== 'next-step') return;
    if (this.pendingCommandInjections.size === 0 && !this.pendingInboxMirrors.has(sessionId)) {
      return;
    }
    let mirror = this.pendingInboxMirrors.get(sessionId);
    if (!mirror) {
      mirror = { 'next-turn': [], 'next-step': [] };
      this.pendingInboxMirrors.set(sessionId, mirror);
    }
    const list = mirror[target];
    const rawStart = Number.isInteger(splice.start) ? splice.start : 0;
    const actualStart = Math.max(0, Math.min(rawStart, list.length));
    const rawDelete = Number.isInteger(splice.removedCount) ? splice.removedCount : 0;
    const actualDelete = Math.max(0, Math.min(rawDelete, list.length - actualStart));
    const insertedIds = Array.isArray(splice.inserted)
      ? splice.inserted.map((m) => (m && typeof m.id === 'string' ? m.id : '')).filter(Boolean)
      : [];
    const removedIds = list.splice(actualStart, actualDelete, ...insertedIds);

    if (splice.outcome === 'canceled' && removedIds.length > 0) {
      if (removedIds.length === 1 && insertedIds.length === 1) {
        const oldId = removedIds[0];
        const newId = insertedIds[0];
        const existing = this.pendingCommandInjections.get(oldId);
        if (existing) {
          this.pendingCommandInjections.delete(oldId);
          this.pendingCommandInjections.set(newId, existing);
        }
      } else {
        for (const id of removedIds) {
          this.pendingCommandInjections.delete(id);
        }
      }
    }

    if (mirror['next-turn'].length === 0 && mirror['next-step'].length === 0) {
      this.pendingInboxMirrors.delete(sessionId);
    }
  }

  /** 检查当前会话模型可见 surface 中是否已存在未压缩的完整 `swarm` 技能注入。 */
  _hasVisibleFullSwarmInjection(session) {
    if (!session || typeof session !== 'object') return false;
    const nodes = session.surface?.nodes;
    if (!Array.isArray(nodes) || typeof session.eventAt !== 'function') return false;
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      let ev;
      try {
        ev = session.eventAt(nodes[i]);
      } catch {
        ev = undefined;
      }
      if (!ev || ev.type !== 'user/message') continue;
      const src = ev.data?.source;
      if (src?.kind !== 'skill-invocation' || src?.name !== 'swarm') continue;
      const blocks = Array.isArray(ev.data?.content) ? ev.data.content : [];
      const hasFullBody = blocks.some(
        (b) => b?.type === 'text' && typeof b.text === 'string' && b.text.includes('<skill_resources>')
      );
      if (hasFullBody) return true;
    }
    return false;
  }

  /**
   * HMR / 进程重启兜底：当内存映射因重载丢失时，从 Session 事件日志中折叠恢复
   * 由成功执行的 `/swarm` 命令入队且尚未落盘消费的用户消息 ID 集合。
   */
  _recoverPendingSwarmMessageIdsFromSession(session) {
    const tracked = new Set();
    if (!session || typeof session.snapshotEvents !== 'function') return tracked;
    let events;
    try {
      events = session.snapshotEvents();
    } catch {
      return tracked;
    }
    if (!Array.isArray(events) || events.length === 0) return tracked;
    const openCmdCandidates = new Map();
    const inbox = { 'next-turn': [], 'next-step': [] };

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.type === 'command/run' && ev.data?.name === 'swarm' && ev.data?.commandId) {
        openCmdCandidates.set(String(ev.data.commandId), []);
      } else if (ev.type === 'command/done' && ev.data?.commandId) {
        const cid = String(ev.data.commandId);
        const candidates = openCmdCandidates.get(cid);
        openCmdCandidates.delete(cid);
        if (ev.data?.kind === 'success' && Array.isArray(candidates)) {
          for (const id of candidates) tracked.add(id);
        }
      } else if (ev.type === 'agent/inbox/spliced' && ev.data) {
        const target = ev.data.target;
        if (target !== 'next-turn' && target !== 'next-step') continue;
        const list = inbox[target];
        const rawStart = Number.isInteger(ev.data.start) ? ev.data.start : 0;
        const actualStart = Math.max(0, Math.min(rawStart, list.length));
        const rawDelete = Number.isInteger(ev.data.removedCount) ? ev.data.removedCount : 0;
        const actualDelete = Math.max(0, Math.min(rawDelete, list.length - actualStart));
        const insertedIds = Array.isArray(ev.data.inserted)
          ? ev.data.inserted.map((m) => (m && typeof m.id === 'string' ? m.id : '')).filter(Boolean)
          : [];
        const removedIds = list.splice(actualStart, actualDelete, ...insertedIds);

        if (openCmdCandidates.size > 0 && insertedIds.length > 0 && ev.data.outcome !== 'canceled') {
          for (const bucket of openCmdCandidates.values()) {
            bucket.push(...insertedIds);
          }
        }
        if (ev.data.outcome === 'canceled' && removedIds.length > 0) {
          if (removedIds.length === 1 && insertedIds.length === 1 && tracked.has(removedIds[0])) {
            tracked.delete(removedIds[0]);
            tracked.add(insertedIds[0]);
          } else {
            for (const id of removedIds) tracked.delete(id);
          }
        }
      } else if (ev.type === 'user/message' && typeof ev.data?.id === 'string') {
        tracked.delete(ev.data.id);
      }
    }
    return tracked;
  }

  /**
   * 在 `agent/pre-step` 阶段检查本步认领的消息是否包含 `/swarm <任务>` 提交的用户消息；
   * 若命中则消费该标记并返回标准 `skill-invocation` 注入消息。
   */
  consumeCommandSkillInjectionForStep(agent, decisionMessages = [], claimedMessages = []) {
    if (this.disposed) return null;
    // 运行在 agy-acp 通道的主会话由 prepareAcpCoordinatorTurn 消费 pendingCommandInjections
    // 并通过 ACP promptPreamble 注入轻量引导；agent/pre-step 不得提前删掉该待消费标记。
    if (agent && isAgyModelRoute(readAgentModelRoute(agent))) {
      return null;
    }
    const allCandidates = [];
    const seenMsgIds = new Set();
    for (const list of [decisionMessages, claimedMessages]) {
      if (!Array.isArray(list)) continue;
      for (const msg of list) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.source?.kind === 'skill-invocation' && msg.source?.name === 'swarm') {
          // 本步已包含 swarm 技能注入（例如幂等重入），不重复追加。
          return null;
        }
        if (typeof msg.id === 'string' && msg.id && !seenMsgIds.has(msg.id)) {
          seenMsgIds.add(msg.id);
          allCandidates.push(msg);
        }
      }
    }
    if (allCandidates.length === 0) return null;

    let matchedMeta = null;
    for (const msg of allCandidates) {
      const hit = this.pendingCommandInjections.get(msg.id);
      if (hit) {
        this.pendingCommandInjections.delete(msg.id);
        matchedMeta = hit;
      }
    }

    const session = agent?.session;
    const sessionId =
      matchedMeta?.sessionId || agent?.id || session?.id || session?.header?.id || '';

    if (!matchedMeta && session) {
      const hasUserMsg = allCandidates.some((m) => m.source?.kind === 'user');
      if (hasUserMsg) {
        const recovered = this._recoverPendingSwarmMessageIdsFromSession(session);
        if (recovered.size > 0 && allCandidates.some((m) => recovered.has(m.id))) {
          matchedMeta = {
            sessionId,
            panelUri: sessionId ? buildSwarmResourceUri(sessionId) : '',
            graphUri: sessionId ? buildSwarmResourceUri(sessionId, 'graph') : '',
          };
        }
      }
    }

    if (!matchedMeta) return null;

    const compact = this._hasVisibleFullSwarmInjection(session);
    const injectionText = buildCoordinatorSkillInjection({
      sessionId,
      panelUri: matchedMeta.panelUri,
      graphUri: matchedMeta.graphUri,
      compact,
      agyAcpAvailable: this._isAgyAcpAvailable(),
    });

    return createUserMessageCompat({
      content: [{ type: 'text', text: injectionText }],
      source: {
        kind: 'skill-invocation',
        name: 'swarm',
        form: 'instructions',
      },
    });
  }

  async _closeMcpBridge() {
    const bridge = this.mcpBridge;
    if (!bridge) return;
    try {
      await bridge.close();
    } catch {
      // ignore teardown errors
    }
  }

  /** Cancel one live agent with a legal host AgentCancelCause. */
  _cancelAgent(agent, reason) {
    if (!agent) return false;
    try {
      if (typeof agent.cancel === 'function') {
        agent.cancel({ kind: 'hook', reason: String(reason || 'killed by swarm') });
        return true;
      }
    } catch {
      // fall through to test-double shapes
    }
    for (const method of ['cancelTurn', 'abort']) {
      try {
        if (typeof agent[method] === 'function') {
          agent[method]();
          return true;
        }
      } catch {
        // ignore
      }
    }
    return false;
  }

  /** Create (or reuse) the per-member abort controller. */
  _memberAbort(sessionId) {
    let controller = this.memberAborts.get(sessionId);
    if (!controller) {
      controller = new AbortController();
      this.memberAborts.set(sessionId, controller);
    }
    return controller;
  }

  _abortMember(sessionId, reason) {
    const controller = this.memberAborts.get(sessionId);
    if (controller) {
      try {
        controller.abort(reason);
      } catch {
        // ignore
      }
    }
  }

  /** Whether this member's lifecycle abort has already fired. */
  _isMemberAborted(sessionId) {
    const controller = this.memberAborts.get(sessionId);
    return Boolean(controller && controller.signal && controller.signal.aborted);
  }

  _trackOp(promise) {
    const tracked = Promise.resolve(promise).catch((err) => {
      throw err;
    });
    this.inFlightOps.add(tracked);
    const cleanup = () => this.inFlightOps.delete(tracked);
    tracked.then(cleanup, cleanup);
    return tracked;
  }

  _reserveName(store, name) {
    let set = this.creatingNames.get(store.coordinatorSessionId);
    if (!set) {
      set = new Set();
      this.creatingNames.set(store.coordinatorSessionId, set);
    }
    if (set.has(name)) return false;
    set.add(name);
    return true;
  }

  _releaseName(store, name) {
    const set = this.creatingNames.get(store.coordinatorSessionId);
    if (!set) return;
    set.delete(name);
    if (set.size === 0) this.creatingNames.delete(store.coordinatorSessionId);
  }

  // A cold resume reuses a Session id, NOT the Agent object. A roster name can
  // also be reused after kill; neither identity alone authorizes a saved tool.
  resolveToolMember(agent, forExecution = false) {
    const sessionId = agent?.id;
    if (this.disposed || !sessionId || optionalService(this.ctx, 'agents')?.get?.(sessionId) !== agent) {
      return null;
    }
    const resolved = this.stores.resolveSession(sessionId);
    if (!resolved || resolved.store.closed || !resolved.store.hasSwarm()) return null;
    // The first write after cold load can refresh the roster from disk. Check
    // the exact member AFTER that refresh, before read cursors / wait / timers.
    if (forExecution) resolved.store._ensureWriter();
    const member = resolved.store.getMember(resolved.memberName);
    if (!member || member.sessionId !== sessionId || member.killed || member.backend === AGY_BACKEND) {
      return null;
    }
    const monitor = member.role !== 'coordinator' && isMonitorRoleOrName(member.name, member.role);
    return { ...resolved, member, monitor };
  }

  shouldExposeBoardTools(agent) {
    return this.resolveToolMember(agent) !== null;
  }

  getSwarmSnapshot(sessionId) {
    return this.stores.getSnapshotForSession(sessionId);
  }

  async *watchSwarm(sessionId, signal) {
    let wakeResolver = null;
    let dirty = false;

    const wake = () => {
      if (wakeResolver) {
        const resolve = wakeResolver;
        wakeResolver = null;
        resolve();
      }
    };

    const notify = () => {
      dirty = true;
      wake();
    };

    // Subscribe BEFORE the first snapshot yield: a store change landing between
    // snapshot capture and the first await would otherwise be lost forever.
    const unsubStore = this.stores.subscribeAll((changedCoordId) => {
      const resolved = this.stores.resolveSession(sessionId);
      const targetCoordId = resolved ? resolved.coordinatorSessionId : sessionId;
      if (changedCoordId === targetCoordId || changedCoordId === sessionId) {
        notify();
      }
    });
    this.activeStreamWakers.add(wake);

    const onAbort = () => wake();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      do {
        if (signal?.aborted || this.disposed) return;
        dirty = false;
        yield this.getSwarmSnapshot(sessionId);
        if (signal?.aborted || this.disposed) return;
        if (!dirty) {
          await new Promise((resolve) => {
            wakeResolver = resolve;
          });
        }
      } while (!signal?.aborted && !this.disposed);
    } finally {
      this.activeStreamWakers.delete(wake);
      unsubStore();
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  resolveCaller(exec, createIfCoordinator = false) {
    const agent = exec?.agent;
    const sessionId = agent?.id || agent?.session?.id || agent?.session?.header?.id;
    if (!sessionId) {
      throw new Error('Swarm 工具调用缺少有效的宿主 Agent 会话上下文');
    }

    // Only the public swarm entry may create a coordinator. A stale / unscoped
    // board definition must fail before ensureCoordinator or any board mutation.
    const existing = createIfCoordinator ? this.stores.resolveSession(sessionId) : this.resolveToolMember(agent, true);
    if (existing) {
      if (existing.memberName === 'coordinator') {
        const route = readAgentModelRoute(agent);
        existing.store.ensureCoordinator({
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort,
          cwd: readAgentCwd(this.ctx, agent),
          currentTurn: readAgentTurnNumber(this.ctx, agent),
        });
      }
      return {
        store: existing.store,
        coordinatorSessionId: existing.coordinatorSessionId,
        callerName: existing.memberName,
        agent,
      };
    }

    if (!createIfCoordinator) {
      throw new Error('当前会话尚未创建或加入任何 Swarm 集群；请先调用 swarm{action:"add"} 创建成员');
    }

    const store = this.stores.getOrCreateStore(sessionId);
    const route = readAgentModelRoute(agent);
    store.ensureCoordinator({
      provider: route.provider,
      model: route.model,
      reasoningEffort: route.reasoningEffort,
      cwd: readAgentCwd(this.ctx, agent),
      currentTurn: readAgentTurnNumber(this.ctx, agent),
    });
    return {
      store,
      coordinatorSessionId: sessionId,
      callerName: 'coordinator',
      agent,
    };
  }

  /**
   * 已发现模型清单。
   *
   * - 默认（模型工具 `swarm{action:"models"}`）：过滤掉被 `blockedModels` /
   *   `allowedModels` 禁止的条目，模型看到的只能是真正可派发的候选。
   * - `includeBlocked: true`（设置页 `getSwarmModels`）：保留全部条目并附带
   *   `{ allowed, blocked }` 标记，供勾选面板展示完整目录。
   */
  async listAvailableModels({ probeAgy = false, includeBlocked = false } = {}) {
    const results = [];
    const seen = new Set();
    const llm = optionalService(this.ctx, 'llm');
    const collect = (provider, models) => {
      if (typeof provider !== 'string' || !provider.trim() || !Array.isArray(models)) return;
      // ACP routes never belong in the native catalog, even through the fallback.
      if (isAgyModelRoute({ provider })) return;
      for (const entry of models) {
        const model = typeof entry === 'string' ? entry : entry?.id || entry?.model;
        if (typeof model !== 'string' || !model.trim()) continue;
        const key = provider + '/' + model;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          provider, model, key,
          name: entry?.name ? String(entry.name) : model,
          description: entry?.description ? String(entry.description) : '',
        });
      }
    };

    if (typeof llm?.listProviders === 'function') {
      let providers;
      try {
        providers = await llm.listProviders();
      } catch {
        providers = [];
      }
      for (const item of Array.isArray(providers) ? providers : []) {
        const id = typeof item === 'string' ? item : item?.id || item?.provider;
        if (!id || isAgyModelRoute({ provider: id })) continue;
        try {
          collect(id, await llm.listModels?.(id));
        } catch {
          // One unavailable provider must not hide the others.
        }
      }
    }

    if (results.length === 0) {
      // RC1 moved this API out of SessionController. Fall back only on
      // absence, not on a rejected catalog request or an empty catalog.
      const models = optionalService(this.ctx, 'modelController');
      const catalog = typeof models?.catalog === 'function'
        ? await models.catalog()
        : await optionalService(this.ctx, 'sessionController')?.modelCatalog?.();
      if (Array.isArray(catalog?.groups)) {
        for (const group of catalog.groups) collect(group?.id, group?.models);
      } else {
        const flat = Array.isArray(catalog) ? catalog : catalog?.models;
        for (const entry of Array.isArray(flat) ? flat : []) collect(entry?.provider, [entry]);
      }
    }

    // 软探测可选扩展 dsh-agy-acp：默认零子进程（peekModels），仅 probeAgy 时按需探测真实目录。
    const agyEntries = await this._listAgyModelEntries({ probeAgy });
    for (const entry of agyEntries) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      results.push(entry);
    }

    const ranked = results.map((entry) => ({
      entry,
      state: describeModelRuleState(this.config, entry),
    }));
    if (includeBlocked) {
      return ranked.map(({ entry, state }) => ({
        ...entry,
        allowed: state.permitted,
        blocked: state.blocked,
      }));
    }
    return ranked.filter(({ state }) => state.permitted).map(({ entry }) => entry);
  }

  /**
   * Typert `getSwarmModels` 的数据源：设置页专用，零子进程启动（probeAgy: false）；
   * 被禁条目保留并附带 `allowed` / `blocked` 标记；若挂载了 dsh-agy-acp，同步返回 backend:'agy-acp' 条目。
   */
  async listSwarmModelsResult() {
    const models = await this.listAvailableModels({ probeAgy: false, includeBlocked: true });
    return {
      models: models.map((entry) => ({
        key: entry.key,
        provider: entry.provider,
        model: entry.model,
        name: entry.name,
        backend: entry.backend || 'dsh',
        allowed: entry.allowed === true,
        blocked: entry.blocked === true,
      })),
    };
  }

  /** agy-acp 模型条目（provider:"agy-acp"、key:"agy-acp/<id>"、backend:"agy-acp"）。 */
  async _listAgyModelEntries({ probeAgy = false } = {}) {
    const agySvc = this._getAgyService();
    if (!agySvc || typeof agySvc.runDirectTurn !== 'function') return [];
    let raw = null;
    if (probeAgy && typeof agySvc.listModels === 'function') {
      try {
        raw = await agySvc.listModels({ probe: true });
      } catch {
        raw = null; // 探测失败降级回 peekModels，不阻断整体列表
      }
    }
    if (!raw && typeof agySvc.peekModels === 'function') {
      try {
        raw = agySvc.peekModels();
      } catch {
        raw = null;
      }
    }
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const modelId = String(item.id || item.value || '').trim();
      if (!modelId || seen.has(modelId)) continue;
      seen.add(modelId);
      const displayName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : modelId;
      out.push({
        provider: 'agy-acp',
        model: modelId,
        key: `agy-acp/${modelId}`,
        name: displayName.startsWith('[AGY ACP]') ? displayName : `[AGY ACP] ${displayName}`,
        description: '外部 Antigravity CLI（dsh-agy-acp）',
        backend: AGY_BACKEND,
      });
    }
    return out;
  }

  /** 可选扩展 dsh-agy-acp 是否可用（未安装时纯原生 Swarm 零泄漏）。 */
  _isAgyAcpAvailable() {
    const svc = this._getAgyService();
    return Boolean(svc && typeof svc.runDirectTurn === 'function');
  }

  /** 读取 dsh-agy-acp 服务（软探测 ctx.get('agyAcp')，未挂载返回 null，绝不抛错）。 */
  _getAgyService() {
    if (this.config?.agyService) return this.config.agyService;
    try {
      const svc = this.ctx?.get?.('agyAcp');
      if (svc) return svc;
    } catch {
      // Cordis 对未注入服务可能抛错：视为未启用
    }
    try {
      return this.ctx?.agyAcp || null;
    } catch {
      return null;
    }
  }

  /**
   * 解析 `agy-acp/<spec>` 或 `agy/<spec>`。
   * 未挂载 `ctx.agyAcp` 时当场明确报错，绝不允许落入原生 DSH Worker 导致死锁。
   */
  _resolveAgyModel(requested) {
    const clean = String(requested ?? '').trim();
    const agySvc = this._getAgyService();
    if (!agySvc || typeof agySvc.runDirectTurn !== 'function') {
      throw new Error(
        `当前宿主未安装或未启用 dsh-agy-acp 扩展（如 @local/dsh-agy-acp），无法使用外部 ACP 模型 "${clean}"；拒绝回落到原生 DSH Worker。`
      );
    }
    if (typeof agySvc.normalizeModelSpec === 'function') {
      let spec;
      try {
        spec = agySvc.normalizeModelSpec(clean);
      } catch (err) {
        throw new Error(`无法解析外部 ACP 模型 "${clean}"：${extractErrorMessage(err)}`);
      }
      if (!spec || typeof spec !== 'object') {
        throw new Error(`无法解析外部 ACP 模型 "${clean}"：normalizeModelSpec 返回空结果`);
      }
      if (spec.ok === false) {
        throw new Error(`无法解析外部 ACP 模型 "${clean}"：${spec.error || '未知模型'}`);
      }
      if (typeof spec.modelId === 'string' && spec.modelId.trim()) {
        const modelId = spec.modelId.trim();
        const canonicalKey =
          typeof spec.canonicalKey === 'string' && spec.canonicalKey.trim()
            ? spec.canonicalKey.trim()
            : `agy-acp/${modelId}`;
        return {
          backend: AGY_BACKEND,
          provider: 'agy-acp',
          model: modelId,
          reasoningEffort:
            typeof spec.reasoningEffort === 'string'
              ? spec.reasoningEffort
              : typeof spec.effort === 'string'
                ? spec.effort
                : '',
          modelDisplay: canonicalKey,
          key: canonicalKey,
        };
      }
      if (typeof spec.model === 'string' && spec.model.trim()) {
        const modelId = spec.model.trim();
        const canonicalKey = `agy-acp/${modelId}`;
        return {
          backend: AGY_BACKEND,
          provider: 'agy-acp',
          model: modelId,
          reasoningEffort: typeof spec.effort === 'string' ? spec.effort : '',
          modelDisplay: canonicalKey,
          key: canonicalKey,
        };
      }
      throw new Error(`无法解析外部 ACP 模型 "${clean}"：normalizeModelSpec 缺少 modelId`);
    }
    const sub = agySubSpec(clean);
    if (!sub) {
      throw new Error(`无法解析外部 ACP 模型 "${clean}"：缺少具体模型 ID`);
    }
    return {
      backend: AGY_BACKEND,
      provider: 'agy-acp',
      model: sub,
      reasoningEffort: '',
      modelDisplay: `agy-acp/${sub}`,
      key: `agy-acp/${sub}`,
    };
  }

  /**
   * 解析请求模型并强制过一遍「模型派发权限」闸门。
   *
   * 三条入口全部经此：显式 `model`、省略 `model` 继承协调员当前路由、
   * 以及 `swarm{action:"model"}` 热切。被禁用或不在白名单一律当场报错，
   * 绝不静默降级到别的模型。
   */
  async resolveRequestedModel(requestedModel, fallbackRoute) {
    const requested = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    // 解析前只做「显式黑名单」早退：原始写法直接命中 blockedModels 时立刻报黑名单错误，
    // 免得被更靠后的「未配置 provider」掩盖。
    //
    // 白名单**不能**在这一步判定：调用方可能传裸模型名（`ok`）或显示名（`Friendly`），
    // 它们要先解析成 `native/ok` 才具备可比对的规则键；提前跑白名单会把合法写法误杀。
    // 完整的 assertSwarmModelAllowed（strictAllowlist + allowedModels + blockedModels）
    // 统一在解析出最终 provider/model 之后执行。
    if (requested && describeModelRuleState(this.config, requested).blocked) {
      assertSwarmModelAllowed(this.config, requested);
    }
    const resolved = await this._resolveRequestedModelRoute(requestedModel, fallbackRoute);
    assertSwarmModelAllowed(
      this.config,
      { ...resolved, requested },
      { inherited: requested === '' }
    );
    return resolved;
  }

  /**
   * 宿主**实时注册**的 provider 名字集合（小写）。
   *
   * 返回 `null` 表示没有权威名单（宿主没挂 llm 服务、或读取失败）：
   * 此时调用方跳过 provider 校验，退回「按 `provider/model` 原样透传」的宽松行为，
   * 纯 Node 离线单测与极简宿主因此都不会被误伤。
   */
  async _listRegisteredProviderIds() {
    const llm = optionalService(this.ctx, 'llm');
    if (!llm || typeof llm.listProviders !== 'function') return null;
    let providers = [];
    try {
      providers = (await llm.listProviders()) || [];
    } catch {
      return null;
    }
    const ids = new Set();
    for (const item of Array.isArray(providers) ? providers : []) {
      const id = typeof item === 'string' ? item : item?.id || item?.provider;
      if (typeof id === 'string' && id.trim()) ids.add(id.trim().toLowerCase());
    }
    return ids;
  }

  /** 原始路由解析（不含权限闸门）：仅供 `resolveRequestedModel` 与内部诊断使用。 */
  async _resolveRequestedModelRoute(requestedModel, fallbackRoute) {
    const clean = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    // agy-acp / agy 路由优先且同步：未安装 dsh-agy-acp 时在此当场报错，绝不落入原生 DSH Worker。
    if (clean && isAgyModelSpec(clean)) {
      return this._resolveAgyModel(clean);
    }
    const nativeCatalog = async () =>
      (await this.listAvailableModels()).filter((m) => m.backend !== AGY_BACKEND);
    if (!clean) {
      if (isAgyModelRoute(fallbackRoute)) {
        const inheritedSpec = fallbackRoute?.model ? `agy-acp/${fallbackRoute.model}` : 'agy-acp';
        return this._resolveAgyModel(inheritedSpec);
      }
      if (fallbackRoute?.provider && fallbackRoute?.model) {
        return {
          provider: fallbackRoute.provider,
          model: fallbackRoute.model,
          reasoningEffort: fallbackRoute.reasoningEffort || '',
          modelDisplay: `${fallbackRoute.provider}/${fallbackRoute.model}`,
        };
      }
      const catalog = await nativeCatalog();
      if (catalog.length > 0) {
        return {
          provider: catalog[0].provider,
          model: catalog[0].model,
          reasoningEffort: '',
          modelDisplay: catalog[0].key,
        };
      }
      return {
        provider: fallbackRoute?.provider || 'default',
        model: fallbackRoute?.model || 'default',
        reasoningEffort: fallbackRoute?.reasoningEffort || '',
        modelDisplay: 'default',
      };
    }

    const catalog = await nativeCatalog();
    const lower = clean.toLowerCase();

    const exactFull = catalog.find((m) => m.key.toLowerCase() === lower);
    if (exactFull) {
      return {
        provider: exactFull.provider,
        model: exactFull.model,
        reasoningEffort:
          exactFull.provider === fallbackRoute?.provider && exactFull.model === fallbackRoute?.model
            ? fallbackRoute?.reasoningEffort || ''
            : '',
        modelDisplay: exactFull.key,
      };
    }

    const modelMatches = catalog.filter(
      (m) => m.model.toLowerCase() === lower || m.name.toLowerCase() === lower
    );
    if (modelMatches.length > 0) {
      const preferred =
        modelMatches.find((m) => m.provider === fallbackRoute?.provider) || modelMatches[0];
      return {
        provider: preferred.provider,
        model: preferred.model,
        reasoningEffort:
          preferred.provider === fallbackRoute?.provider && preferred.model === fallbackRoute?.model
            ? fallbackRoute?.reasoningEffort || ''
            : '',
        modelDisplay: preferred.key,
      };
    }

    const slashIdx = clean.indexOf('/');
    if (slashIdx > 0 && slashIdx < clean.length - 1) {
      const provider = clean.slice(0, slashIdx);
      const model = clean.slice(slashIdx + 1);
      // 判定依据是宿主**实时注册的 provider 名字**，不是过滤后的模型条目：
      // 一个已注册 provider 的 listModels 可能返回空、抛错，或它的条目被派发权限过滤掉，
      // 这些都不该让它的合法模型被误判成「未配置 provider」；反过来，模型目录整体为空时
      // 一个从未注册的 provider（例如已移除的后端）也必须被稳定拒绝。
      const registeredProviders = await this._listRegisteredProviderIds();
      if (registeredProviders && !registeredProviders.has(provider.toLowerCase())) {
        throw new Error(
          `无法解析模型 "${clean}"：宿主未配置 provider "${provider}"（请用 swarm{action:"models"} 查看已配置模型）`
        );
      }
      return {
        provider,
        model,
        reasoningEffort: '',
        modelDisplay: `${provider}/${model}`,
      };
    }

    if (fallbackRoute?.provider) {
      if (isAgyModelRoute(fallbackRoute)) {
        return this._resolveAgyModel(`agy-acp/${clean}`);
      }
      return {
        provider: fallbackRoute.provider,
        model: clean,
        reasoningEffort: '',
        modelDisplay: `${fallbackRoute.provider}/${clean}`,
      };
    }

    throw new Error(
      `无法解析模型 "${clean}"：请传入 "provider/model" 格式或先调用 swarm{action:"models"} 查看已配置模型`
    );
  }

  /**
   * Resolve the fork seed for the CALLING session only.
   *
   * Cross-member forking is removed: only the coordinator may fork its OWN live
   * history (`fork: true`, or the compatible `fork: "coordinator"`). Any other
   * member name — or any non-coordinator caller — is rejected loudly instead of
   * silently sampling somebody else's conversation.
   */
  resolveCallerForkSeed(callerAgent, callerName, forkArg) {
    const raw = typeof forkArg === 'string' ? forkArg.trim() : forkArg;
    if (raw === undefined || raw === null || raw === false) return null;
    if (typeof raw === 'string' && (raw === '' || raw.toLowerCase() === 'false')) return null;

    const normalized = typeof raw === 'string' ? raw.toLowerCase() : raw;
    const allowed = normalized === true || normalized === 'true' || normalized === 'coordinator';
    if (!allowed || callerName !== 'coordinator') {
      throw new Error(
        '已移除跨成员分叉，fork 仅支持从当前 coordinator 会话分叉（请传 fork: true）'
      );
    }

    const sessionsSvc = this.ctx?.get?.('sessions') || this.ctx?.sessions;
    const liveSession = callerAgent?.session || sessionsSvc?.get?.(callerAgent?.id) || null;
    if (liveSession && typeof liveSession.snapshotEvents === 'function') {
      const events = liveSession.snapshotEvents();
      if (!events || events.length === 0) return { seed: [], inheritedEventCount: 0 };
      return buildBalancedForkSeed(events);
    }
    if (sessionsSvc && typeof sessionsSvc.fork === 'function' && liveSession) {
      const forked = sessionsSvc.fork(liveSession);
      const events = forked?.snapshotEvents?.() || [];
      return {
        seed: events,
        inheritedEventCount: forked?.inheritedEventCount ?? events.length,
      };
    }
    throw new Error('无法读取当前 coordinator 会话的活跃日志，无法执行 fork');
  }

  /** Point one child agent at a directory the host asked it to use. */
  async _setAgentWorkingDirectory(agent, cwd, signal) {
    if (!agent || !cwd) return false;
    const wd = this.ctx?.get?.('workingDirectory') || this.ctx?.workingDirectory;
    if (!wd || typeof wd.set !== 'function') return false;
    await wd.set(agent, cwd, signal);
    return true;
  }

  /**
   * Build the per-child host setup hook for `agents.create` / `agents.resume`.
   *
   * Preset inheritance is asymmetric on purpose:
   * - FRESH CREATE mirrors host `applyChildComposition`: the child inherits the
   *   caller's CURRENT composition through `composeFrom(childCtx, parentCtx)`,
   *   not an immutable old `header.agentPreset` string. `mount` is only the
   *   fallback when `composeFrom` (or the parent ctx) is unavailable.
   * - COLD RESUME restores the member's OWN preset first
   *   (`child.header.agentPreset || member.agentPreset`); a helper must never be
   *   silently rewritten into the coordinator's preset.
   *
   * Security events are written WITHOUT any swallowing try/catch: a failed
   * `session.append` (ENOSPC, readonly session) must abort `agents.create`
   * instead of producing a child that runs with a missing `approval: never`
   * pin or, worse, an inherited `danger-full-access` fork seed.
   */
  _buildWorkerSetup({
    store,
    coordinatorSessionId,
    member,
    agentOptions,
    isFork,
    isCreate,
    delegatedPolicies = {},
    parentAgent = null,
    parentAgentPreset = '',
    signal,
  }) {
    return async (childCtx, child) => {
      const presetsSvc = childCtx?.get?.('agentPresets') || childCtx?.agentPresets;

      if (isCreate) {
        // Exact host parity: inherit the live parent composition.
        if (presetsSvc && parentAgent?.ctx && typeof presetsSvc.composeFrom === 'function') {
          presetsSvc.composeFrom(childCtx, parentAgent.ctx);
        } else if (
          presetsSvc &&
          parentAgentPreset &&
          typeof presetsSvc.mount === 'function'
        ) {
          await presetsSvc.mount(childCtx, parentAgentPreset);
        }
      } else {
        // Cold resume: the member's own preset wins over the coordinator's.
        const ownPreset = child?.session?.header?.agentPreset || member.agentPreset;
        if (presetsSvc && ownPreset && typeof presetsSvc.mount === 'function') {
          await presetsSvc.mount(childCtx, ownPreset);
        } else if (
          presetsSvc &&
          !ownPreset &&
          parentAgent?.ctx &&
          typeof presetsSvc.composeFrom === 'function'
        ) {
          presetsSvc.composeFrom(childCtx, parentAgent.ctx);
        }
      }

      if (isCreate) {
        const appendEvent = typeof child?.session?.append === 'function'
          ? (type, data) => child.session.append(type, data)
          : null;
        // A fork seed can carry a wide grant; so can any session created under
        // security services. Refusing to run without a durable append is the
        // only honest outcome — never "run anyway".
        if (!appendEvent && (isFork || delegatedPolicies.hasSecurityServices === true)) {
          throw new Error(
            `无法在缺少 session.append 的子会话上持久化安全约束（成员 "${member.name}"，fork=${String(
              Boolean(isFork)
            )}）：已拒绝创建可能继承宽权限的子会话`
          );
        }
        if (appendEvent) {
          const ownPreset =
            typeof parentAgentPreset === 'string' && parentAgentPreset
              ? parentAgentPreset
              : member.agentPreset;
          if (typeof ownPreset === 'string' && ownPreset) {
            appendEvent('agent-preset/selected', { agentPreset: ownPreset });
          }
          // Host 0.2.2 continuation contract: a v3 `continuable` descriptor
          // accepts { version, mode, provider, label } plus the optional
          // agentProvider / agentModel / agentReasoningEffort triple. Every
          // optional key must be a NON-EMPTY string, so they are omitted (never
          // sent as '') when the host did not resolve them.
          appendEvent('subagent/descriptor', {
            version: 3,
            mode: 'continuable',
            provider: isFork ? 'fork' : 'spawn',
            label: member.name,
            ...(agentOptions?.provider ? { agentProvider: agentOptions.provider } : {}),
            ...(agentOptions?.model ? { agentModel: agentOptions.model } : {}),
            ...(agentOptions?.reasoningEffort
              ? { agentReasoningEffort: agentOptions.reasoningEffort }
              : {}),
          });
          // AgentModel.current() prefers a recorded selection / last request
          // (including inherited history) to agentOptions. Pin the vetted route
          // during setup just like the host's own child manager, never on resume.
          if (agentOptions?.provider && agentOptions?.model) {
            appendEvent('model/selection', {
              provider: agentOptions.provider,
              model: agentOptions.model,
              ...(agentOptions.reasoningEffort ? { reasoningEffort: agentOptions.reasoningEffort } : {}),
            });
          }
          // The captured delegation policy lands after any fork seed, so a
          // stale wide grant in the seed can never widen this child. An
          // UNRESOLVED mode still refuses to fork a seed that carries one.
          if (delegatedPolicies.sandboxMode !== undefined) {
            appendEvent('sandbox/mode', {
              mode: delegatedPolicies.sandboxMode,
              source: 'delegation',
            });
          } else if (isFork) {
            // Defence in depth for the P0-A path: a seed that already carries a
            // security event can only be safely constrained by an explicitly
            // resolved caller mode. Without one, refuse instead of inheriting.
            const seededTypes =
              typeof child?.session?.snapshotEvents === 'function'
                ? child.session.snapshotEvents()
                : [];
            const inheritsSecurity = Array.isArray(seededTypes)
              ? seededTypes.some(
                  (ev) => ev?.type === 'sandbox/mode' || ev?.type === 'permission/preset'
                )
              : false;
            if (inheritsSecurity) {
              throw new Error(
                `拒绝 fork：无法确定调用方的有效沙盒模式（sandboxPolicy 服务缺失），不能覆盖源成员历史中的 ` +
                  `sandbox/mode 或 permission/preset 种子（成员 "${member.name}"）`
              );
            }
          }
          if (delegatedPolicies.approvalPolicy !== undefined) {
            appendEvent('approval/policy', {
              policy: delegatedPolicies.approvalPolicy,
              source: 'delegation',
            });
          }
          if (delegatedPolicies.permissionPreset !== undefined) {
            appendEvent('permission/preset', {
              preset: delegatedPolicies.permissionPreset,
            });
          }
        }
        try {
          const wd = childCtx?.get?.('workingDirectory') || childCtx?.workingDirectory;
          if (wd && typeof wd.set === 'function' && member.cwd) {
            await wd.set(child, member.cwd, signal);
          }
        } catch {
          // ignore
        }
      }

      // Belt-and-braces: a CHILD-scoped `agent/status` listener keeps the roster
      // correct even when the global scope dispatch (or carrierKeyOf) is not
      // available in this host build. Only this member's own session is touched.
      if (typeof childCtx?.on === 'function') {
        childCtx.on('agent/status', (payload) => {
          const status = payload?.status;
          if (status !== 'running' && status !== 'idle') return;
          const current = store.getMemberBySessionId(member.sessionId);
          if (!current || current.killed) return;
          if (status === 'running') {
            store.updateMemberRuntimeState(member.sessionId, { state: 'working' });
          } else {
            this.handleMemberIdle(member.sessionId);
          }
        });
      }
    };
  }

  /**
   * Resolve the swarm member behind one host Agent, when that agent is a live
   * (not killed) non-coordinator Worker of some swarm.
   */
  resolveWorkerMember(agent) {
    const resolved = this.resolveToolMember(agent);
    return resolved?.member.role === 'coordinator' ? null : resolved;
  }

  /**
   * Host-level `systemPrompt` section text: the Swarm worker brief for exactly
   * this agent, or '' for every other session (host skips empty sections).
   */
  getWorkerSystemPromptForAgent(agent) {
    const resolved = this.resolveWorkerMember(agent);
    if (!resolved) return '';
    const { member, coordinatorSessionId } = resolved;
    return buildWorkerSystemPrompt({
      memberName: member.name,
      coordinatorSessionId,
      addedBy: member.addedBy,
      workspace: member.workspace,
      cwd: member.cwd,
      channels: member.channels,
      isMonitor: isMonitorRoleOrName(member.name, member.role),
      agyAcpAvailable: this._isAgyAcpAvailable(),
    });
  }

  /** Shared visibility rule for the Monitor-only tools. */
  isMonitorAgent(agent) {
    return this.resolveToolMember(agent)?.monitor === true;
  }

  /** Resolve the calling Monitor member or refuse (never silently no-op). */
  _requireActiveMonitor(exec) {
    const resolved = this.resolveToolMember(exec?.agent, true);
    if (!resolved?.monitor) {
      throw new Error('schedule / manage_task 仅对活跃的 Swarm Monitor 成员可用');
    }
    return resolved;
  }

  async executeMonitorScheduleTool(args, exec) {
    const { store, member } = this._requireActiveMonitor(exec);
    if (store.state.done || member.killed || this.disposed) {
      return { status: 'ignored', reason: 'swarm already done or monitor stopped' };
    }
    const taskId = `monitor-task-${++this._taskSeq}`;
    let perSession = this.monitorTasks.get(member.sessionId);
    if (!perSession) {
      perSession = new Map();
      this.monitorTasks.set(member.sessionId, perSession);
    }

    const isCron = typeof args.CronExpression === 'string' && args.CronExpression.trim() !== '';
    const delayMs = isCron
      ? parseCronIntervalMs(args.CronExpression)
      : clampTimerDelay(Number(args.DurationSeconds || 60) * 1000);

    const trigger = () => {
      if (this.disposed || member.killed || store.state.done) {
        this._cancelMonitorTask(member.sessionId, taskId);
        return;
      }
      if (member.state === 'working') return;
      this._deliverPromptToMember(
        store,
        member,
        `[schedule ${taskId}] ${args.Prompt}\n(当前留言板最新序号 #${store.state.head}，请先调用 read_board{status:true} 检查集群状态)`
      ).catch(() => {});
    };

    const handle = isCron
      ? setInterval(trigger, delayMs)
      : setTimeout(() => {
          perSession.delete(taskId);
          // A fired one-shot must not leave an empty Map keyed by the session:
          // the guard keeps a concurrently re-created map authoritative.
          if (perSession.size === 0 && this.monitorTasks.get(member.sessionId) === perSession) {
            this.monitorTasks.delete(member.sessionId);
          }
          trigger();
        }, delayMs);
    handle.unref?.();

    perSession.set(taskId, {
      TaskId: taskId,
      kind: isCron ? 'cron' : 'timer',
      expression: isCron ? args.CronExpression : `${delayMs / 1000}s`,
      isDaemon: Boolean(args.IsDaemon),
      prompt: args.Prompt,
      handle,
      isCron,
    });

    return {
      status: 'scheduled',
      TaskId: taskId,
      intervalMs: delayMs,
    };
  }

  async executeMonitorManageTaskTool(args, exec) {
    const { member } = this._requireActiveMonitor(exec);
    const perSession = this.monitorTasks.get(member.sessionId);
    if (args.Action === 'list') {
      const tasks = perSession
        ? [...perSession.values()].map((t) => ({
            TaskId: t.TaskId,
            kind: t.kind,
            expression: t.expression,
            isDaemon: t.isDaemon,
          }))
        : [];
      return { tasks };
    }
    if (args.Action === 'status') {
      const item = perSession?.get(args.TaskId);
      return item
        ? { TaskId: item.TaskId, status: 'running', expression: item.expression }
        : { TaskId: args.TaskId || '', status: 'not_found' };
    }
    if (args.Action === 'kill') {
      const removed = this._cancelMonitorTask(member.sessionId, args.TaskId);
      return { TaskId: args.TaskId || '', killed: removed };
    }
    throw new Error(`未知的 manage_task Action: ${String(args.Action)}`);
  }

  _cancelMonitorTask(sessionId, taskId) {
    const perSession = this.monitorTasks.get(sessionId);
    if (!perSession) return false;
    const item = perSession.get(taskId);
    if (!item) return false;
    if (item.isCron) clearInterval(item.handle);
    else clearTimeout(item.handle);
    perSession.delete(taskId);
    if (perSession.size === 0) this.monitorTasks.delete(sessionId);
    return true;
  }

  _clearMonitorTasksForSession(sessionId) {
    const perSession = this.monitorTasks.get(sessionId);
    if (!perSession) return;
    for (const taskId of [...perSession.keys()]) {
      this._cancelMonitorTask(sessionId, taskId);
    }
    // Also drop an already-empty map so no sessionId key can linger.
    this.monitorTasks.delete(sessionId);
  }

  _clearAllMonitorTasksForSwarm(store) {
    for (const m of store.state.members) {
      if (isMonitorRoleOrName(m.name, m.role)) {
        this._clearMonitorTasksForSession(m.sessionId);
      }
    }
  }

  async _ensureMemberLiveAgent(store, member) {
    const agentsSvc = this.ctx?.get?.('agents') || this.ctx?.agents;
    const live =
      agentsSvc?.get?.(member.sessionId) || this.liveHandles.get(member.sessionId)?.agent;
    if (live) {
      await this._applyPendingModelSync(member, live);
      return live;
    }

    if (member.role === 'coordinator') {
      const sc = this.ctx?.get?.('sessionController') || this.ctx?.sessionController;
      if (sc && typeof sc.resolveAgent === 'function') {
        const res = await sc.resolveAgent(member.sessionId);
        if (res?.agent) {
          await this._applyPendingModelSync(member, res.agent);
          return res.agent;
        }
      }
      throw new Error(`主会话 coordinator (${member.sessionId}) 当前未加载`);
    }

    if (!agentsSvc || typeof agentsSvc.resume !== 'function') {
      throw new Error(`宿主未提供 ctx.agents.resume，无法唤醒冷态成员 "${member.name}"`);
    }

    const depth =
      Number.isSafeInteger(member.delegationDepth) && member.delegationDepth >= 0
        ? member.delegationDepth
        : undefined;
    const agentOptions = {
      ...(member.provider ? { provider: member.provider } : {}),
      ...(member.model ? { model: member.model } : {}),
      ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
      // The host reads `max(header.delegationDepth, options.subagentDepth)`, so a
      // cold resume MUST re-seed the real depth. Otherwise the resumed child
      // reports depth 0 and can spawn past MAX_SWARM_DELEGATION_DEPTH.
      ...(depth !== undefined ? { subagentDepth: depth } : {}),
    };
    const coordAgent = agentsSvc.get?.(store.coordinatorSessionId);
    const opAbort = this._memberAbort(member.sessionId);

    // Track the WHOLE lifecycle — including a late `handle.dispose()` — so
    // `await controller.dispose()` can never resolve while a rejected resume is
    // still tearing its handle down in the background.
    const handle = await this._trackOp(
      (async () => {
        const resumed = await agentsSvc.resume({
          resumeSessionId: member.sessionId,
          agentOptions,
          signal: opAbort.signal,
          setup: this._buildWorkerSetup({
            store,
            coordinatorSessionId: store.coordinatorSessionId,
            member,
            agentOptions,
            isFork: false,
            isCreate: false,
            parentAgent: coordAgent,
            // The member's OWN preset, never the coordinator's.
            parentAgentPreset: member.agentPreset || '',
            signal: opAbort.signal,
          }),
        });
        const latestMember = store.getMemberBySessionId(member.sessionId);
        if (this.disposed || store.closed || latestMember?.killed || opAbort.signal.aborted) {
          try {
            await resumed?.dispose?.();
          } catch {
            // ignore late-handle teardown failure
          }
          throw new Error(
            `成员 "${member.name}" 的冷恢复在完成前已被取消（killed / controller dispose），迟到句柄已释放`
          );
        }
        return resumed;
      })()
    );

    if (handle) {
      this.liveHandles.set(member.sessionId, handle);
    }
    const agent = handle?.agent || agentsSvc.get?.(member.sessionId);
    await this._applyPendingModelSync(member, agent);
    return agent;
  }

  /** Apply a model switch requested while the member was cold. */
  async _applyPendingModelSync(member, agent) {
    if (!agent || !member) return false;
    const patch = {
      provider: member.provider,
      model: member.model,
      ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
    };
    const current =
      typeof agent.model?.current === 'function' ? agent.model.current() : agent.model?.current;
    const mismatched =
      Boolean(member.model) &&
      Boolean(current) &&
      (current.provider !== member.provider || current.model !== member.model);
    if (!member.pendingModelSync && !mismatched) return false;
    try {
      const applied = await this._selectAgentModel(agent, patch);
      if (applied) {
        const store = this.stores.resolveSession(member.sessionId)?.store;
        store?.clearPendingModelSync(member.name);
      }
      return applied;
    } catch (err) {
      throw new Error(
        `冷态成员 "${member.name}" 恢复后应用待同步模型失败：${extractErrorMessage(err)}`
      );
    }
  }

  /** Call the host model selection seam, falling back to test doubles. */
  async _selectAgentModel(agent, selection) {
    if (!agent) return false;
    if (agent.model && typeof agent.model.select === 'function') {
      await agent.model.select(selection);
      return true;
    }
    if (typeof agent.setModel === 'function') {
      await agent.setModel(selection);
      return true;
    }
    return false;
  }

  async _deliverPromptToMember(store, member, text, senderSessionId, deliveryOptions = {}) {
    // agy-acp 外部队友没有 DSH 会话：等待桥、策略与 Token 准备就绪并接受派发后即非阻塞返回，
    // 派发前任一步失败直接抛错，避免 _wakeMember 过早 ackWakeDelivery。
    if (member?.backend === AGY_BACKEND) {
      const fresh = store.getMember(member.name);
      if (
        this.disposed ||
        store.closed ||
        !fresh ||
        fresh.killed ||
        this._isMemberAborted(member.sessionId)
      ) {
        throw new Error(`成员 "${member.name}" 在投递前已被取消（killed / disposed），拒绝投递`);
      }
      await this._startAgyMemberTurn(store, fresh, text, {
        batch: deliveryOptions.batch,
        triggerAuthor: deliveryOptions.triggerAuthor,
        isInitial: deliveryOptions.isInitial === true,
      });
      return;
    }
    // 在 await 前捕获独立中止信号：即便 workspace/session-stop 期间删除了 memberAborts 条目，
    // 已触发的 deliverySignal.aborted 依然可被精确检出，防止错发 followup。
    const deliverySignal = this._memberAbort(member.sessionId).signal;
    const live = await this._ensureMemberLiveAgent(store, member);
    // The await above is a cancellation window. A kill (or controller dispose)
    // landing inside it must never be followed by a followup that reports
    // "woken" for a member that is already dead.
    const fresh = store.getMember(member.name);
    if (
      this.disposed ||
      store.closed ||
      !fresh ||
      fresh.killed ||
      deliverySignal.aborted ||
      this._isMemberAborted(member.sessionId)
    ) {
      throw new Error(`成员 "${member.name}" 在投递前已被取消（killed / disposed），拒绝 followup`);
    }
    if (!live || typeof live.followup !== 'function') {
      throw new Error(`成员 "${member.name}" 会话不支持 followup 投递`);
    }
    this._clearTurnErrorCounted(member.sessionId);
    live.followup(makeUserMessage(text, senderSessionId));
    store.updateMemberRuntimeState(member.sessionId, { state: 'working' });
  }

  _formatWakeText(store, batch, stalledMembers = [], options = {}) {
    const formatted = batch
      .map((m) => {
        const chTag = m.channel && m.channel !== 'main' ? ' [#' + m.channel + ']' : '';
        return '#' + m.seq + chTag + ' (' + m.agent + ', ' + m.time + '):\n' + m.text;
      })
      .join('\n\n---\n\n');
    const lines = ['[swarm] 留言板新消息通知（当前最新 #' + store.state.head + '）：'];
    if (formatted) {
      lines.push('', formatted);
    }
    if (Array.isArray(stalledMembers) && stalledMembers.length > 0) {
      lines.push(
        '',
        '⚠️ 注意：你等待的成员 [' +
          stalledMembers.join(', ') +
          '] 已停止运行但尚未发布新留言（可能发生报错或提前休眠），请先调用 read_board{status: true} 检查成员状态。'
      );
    }
    if (options.agy === true) {
      lines.push(
        '',
        '处理完毕后请调用 post_message（带 @收件人）汇报，然后直接结束本轮即可休眠（外部 ACP 队友无需 swarm_wait）。'
      );
      return lines.join('\n');
    }
    if (options.agyCoordinator === true) {
      lines.push(
        '',
        '处理完毕后：若需继续协作请通过 Swarm MCP 工具调用 post_message / swarm 派单，并在需要等待队友时调用 swarm_wait{since: ' +
          store.state.head +
          ', mentions_only: true}（返回 parked 后不要再调用任何工具，简短回复用户并结束本轮即可零消耗休眠）；若全部完成请先 kill 活跃 Worker 再 post_message("[done] ...")。'
      );
      return lines.join('\n');
    }
    lines.push(
      '',
      '处理完毕后，若需回复同伴请调用 post_message（带 @名字），无后续工作时调用 swarm_wait{since: ' +
        store.state.head +
        ', mentions_only: true} 休眠。'
    );
    return lines.join('\n');
  }

  _maybeReleaseDoneStoreLock(store) {
    if (!store || !store.state?.done) return false;
    const anyWorking = store.state.members.some(
      (m) => !m.killed && (m.state === 'working' || store._wakingMembers.has(m.name))
    );
    if (anyWorking) return false;
    return store.releaseWriterLock();
  }

  /**
   * Nudge a currently running member at its next step boundary via `agent.inject`
   * without starting an extra turn. Durable `pendingWakeup` remains the fallback
   * if the current turn is already finishing; if the member calls `read_board`
   * on the next step, its advanced `lastReadSeq` prevents duplicate replay at idle.
   */
  _notifyBusyMemberNextStep(store, member, message) {
    if (this.disposed || store.state.done || !member || member.killed) return false;
    if (member.backend === AGY_BACKEND) {
      store.markPendingWakeup(member.name);
      return false;
    }
    const agentsSvc = this.ctx?.get?.('agents') || this.ctx?.agents;
    const live =
      this.liveHandles.get(member.sessionId)?.agent || agentsSvc?.get?.(member.sessionId);
    // 主会话协调员运行在 agy-acp 路由时没有 DSH nextStep 边界，live.inject 会被单步 ACP 流吞掉；
    // 跳过无效 inject，持久落盘 pendingWakeup，待本轮结束转 idle 时由 handleMemberIdle 补发唤醒。
    if (live && isAgyModelRoute(readAgentModelRoute(live))) {
      store.markPendingWakeup(member.name);
      return false;
    }
    if (!live || live.status !== 'running' || typeof live.inject !== 'function') {
      return false;
    }
    try {
      const queuedNextStep = live.inbox?.nextStep;
      if (
        Array.isArray(queuedNextStep) &&
        queuedNextStep.some((m) =>
          Array.isArray(m?.content) &&
          m.content.some(
            (b) => typeof b?.text === 'string' && b.text.startsWith('[swarm] 留言板实时提醒：')
          )
        )
      ) {
        return false;
      }
      const notice = [
        `[swarm] 留言板实时提醒：@${message.agent} 发布了针对你的新消息 #${message.seq}（当前最新 #${store.state.head}）。`,
        `请在本步结束后立即调用 read_board{since: ${member.lastReadSeq || 0}} 阅读最新变更，避免按过期假设继续执行。`,
      ].join('\n');
      live.inject(makeUserMessage(notice, store.coordinatorSessionId));
      return true;
    } catch {
      return false;
    }
  }

  _wakeUnblockedWaiters(store) {
    if (this.disposed || !store || store.state.done) return;
    const unblocked = store.collectUnblockedWaiters();
    for (const waiter of unblocked) {
      Promise.resolve()
        .then(() => this._wakeMember(store, waiter))
        .catch(() => {});
    }
  }

  /**
   * Deliver one wake batch with the two-phase cursor protocol:
   * peek -> deliver -> ack (success) / fail (cursor preserved, pending kept).
   */
  async _wakeMember(store, member) {
    if (this.disposed || member.killed || store.state.done) {
      return { name: member.name, woken: false, reason: 'member_unavailable' };
    }
    const began = store.beginWakeDelivery(member.name);
    if (!began) {
      return { name: member.name, woken: false, reason: 'no_new_messages' };
    }
    const isAgy = member.backend === AGY_BACKEND;
    let isAgyCoordinator = false;
    if (!isAgy && member.role === 'coordinator') {
      const agentsSvc = this.ctx?.get?.('agents') || this.ctx?.agents;
      const coordAgent =
        this.liveHandles.get(member.sessionId)?.agent || agentsSvc?.get?.(member.sessionId) || null;
      const liveRoute = coordAgent ? readAgentModelRoute(coordAgent) : null;
      isAgyCoordinator = liveRoute?.provider
        ? isAgyModelRoute(liveRoute)
        : isAgyModelRoute({ provider: member.provider, model: member.model });
    }
    try {
      await this._deliverPromptToMember(
        store,
        member,
        this._formatWakeText(store, began.batch, began.stalledMembers, {
          agy: isAgy,
          agyCoordinator: isAgyCoordinator,
        }),
        store.coordinatorSessionId,
        isAgy
          ? { batch: began.batch, triggerAuthor: this._pickTriggerAuthor(store, member, began.batch) }
          : {}
      );
      const latestBeforeAck = store.getMember(member.name);
      store.ackWakeDelivery(member.name, began.maxSeq, {
        clearErrorStreak: latestBeforeAck?.wakeErrorPending === true,
      });
      return { name: member.name, woken: true, delivered_seq: began.maxSeq };
    } catch (err) {
      const message = extractErrorMessage(err) || 'unknown wake failure';
      try {
        store.failWakeDelivery(member.name, message, 'stopped');
        this._wakeUnblockedWaiters(store);
      } catch {
        // The board may already be closing during teardown; the failure is
        // still reported to the caller.
      }
      return { name: member.name, woken: false, error: message };
    }
  }

  /**
   * Single idle transition: park the member, then re-deliver a doorbell that
   * arrived while it was working (or unblock any peer waiting on a wait_for barrier).
   */
  handleMemberIdle(sessionId) {
    if (this.disposed) return;
    const resolved = this.stores.resolveSession(sessionId);
    if (!resolved) return;
    const store = resolved.store;
    const member = store.getMemberBySessionId(sessionId);
    if (!member || member.killed) return;
    if (store.state.done) {
      store.updateMemberRuntimeState(sessionId, {
        state: 'stopped',
        activity: '',
        pendingWakeup: false,
      });
      this._maybeReleaseDoneStoreLock(store);
      return;
    }
    store.updateMemberRuntimeState(sessionId, { state: 'waiting', activity: '' });
    const pending = member.pendingWakeup === true || store.hasUnreadDoorbell(member);
    if (pending) {
      Promise.resolve()
        .then(() => this._wakeMember(store, member))
        .catch(() => {
          // _wakeMember already records the failure on the board
        });
    }
    this._wakeUnblockedWaiters(store);
  }

  async executeSwarmTool(args, exec) {
    const action = String(args?.action || '').trim().toLowerCase();
    if (!action) {
      throw new Error('swarm 工具必须指定 action（status | models | add | model | kill | title | channel）');
    }

    if (action === 'models') {
      const callerRoute = readAgentModelRoute(exec?.agent);
      const showAll = Boolean(args?.all);
      const allModels = await this.listAvailableModels({ probeAgy: showAll });
      const nativeModels = allModels.filter((m) => m.backend !== AGY_BACKEND);
      const agyModels = allModels.filter((m) => m.backend === AGY_BACKEND);
      const filtered = showAll ? allModels : [...nativeModels.slice(0, 24), ...agyModels];
      return {
        current_model:
          callerRoute.provider && callerRoute.model
            ? `${callerRoute.provider}/${callerRoute.model}`
            : null,
        total_configured: allModels.length,
        models: filtered,
      };
    }

    const createIfCoord =
      action === 'add' || action === 'title' || action === 'channel' || action === 'status';
    const { store, coordinatorSessionId, callerName, agent: callerAgent } = this.resolveCaller(
      exec,
      createIfCoord
    );
    if (callerName === 'coordinator' && exec?.isAcpCoordinatorBridge !== true) {
      this._lastCoordinatorRouteEngine.set(coordinatorSessionId, 'dsh');
    }

    if (action === 'status') {
      const boardStatus = store.readBoard(callerName, { status: true });
      return {
        ...boardStatus,
        coordinator_session_id: coordinatorSessionId,
        panel_uri: buildSwarmResourceUri(coordinatorSessionId),
        graph_uri: buildSwarmResourceUri(coordinatorSessionId, 'graph'),
      };
    }

    if (action === 'title') {
      const res = store.setTitle(callerName, args.title);
      syncHostSessionTitle(this.ctx, callerAgent, res.title);
      return {
        status: 'ok',
        title: res.title,
        panel_uri: buildSwarmResourceUri(coordinatorSessionId),
      };
    }

    if (action === 'channel') {
      const subAction = args.channel_action || args.subaction || 'list';
      return store.manageChannel(callerName, {
        channelAction: subAction,
        channel: args.channel,
        topic: args.topic,
        member: args.member || args.name,
      });
    }

    if (action === 'kill') {
      const targetName = String(args?.name || '').trim().toLowerCase();
      if (!targetName) throw new Error('swarm kill 必须指定目标成员 name');
      const { member, alreadyKilled } = store.markMemberKilled(callerName, targetName);
      this._clearMonitorTasksForSession(member.sessionId);
      this._abortMember(member.sessionId, 'killed by swarm');
      if (member.backend === AGY_BACKEND) {
        this._stopAgyMember(store, member);
      }

      const liveHandle = this.liveHandles.get(member.sessionId);
      const agentsSvc = this.ctx?.get?.('agents') || this.ctx?.agents;
      const liveAgent = liveHandle?.agent || agentsSvc?.get?.(member.sessionId);
      this._cancelAgent(liveAgent, 'killed by swarm');
      if (liveHandle) {
        this.liveHandles.delete(member.sessionId);
        try {
          await liveHandle.dispose?.();
        } catch {
          // ignore
        }
      }

      // No manual worktree teardown: a `share` worktree belongs to the host's
      // WorktreeReclamation, which archives the session and only then removes a
      // tree with no uncommitted changes. Swarm never deletes user code.
      this._wakeUnblockedWaiters(store);
      this._maybeReleaseDoneStoreLock(store);

      return {
        status: alreadyKilled ? 'already_killed' : 'killed',
        name: member.name,
        workspace_cleaned: false,
      };
    }

    if (action === 'model') {
      const targetName = args?.name
        ? String(args.name).trim().toLowerCase()
        : callerName;
      store.assertPermission(callerName, 'model', targetName);

      const callerRoute = readAgentModelRoute(callerAgent);
      const targetRow = store.getMember(targetName);
      const targetIsAgy = targetRow?.backend === AGY_BACKEND;
      const requestedModelRaw = typeof args?.model === 'string' ? args.model.trim() : '';
      const requestIsAgy =
        isAgyModelSpec(requestedModelRaw) || (!requestedModelRaw && isAgyModelRoute(callerRoute));
      if (targetIsAgy || requestIsAgy) {
        return this._switchAgyMemberModel({
          store,
          callerName,
          callerAgent,
          callerRoute,
          targetName,
          targetRow,
          targetIsAgy,
          requestIsAgy,
          args,
          exec,
        });
      }
      const resolvedModel = await this.resolveRequestedModel(args?.model, callerRoute);
      const currentMember = store.getMember(targetName);
      // 硬断言：原生 DSH 会话热切绝不允许落入 agy-acp 路由（防任何裸名/别名绕过）。
      if (resolvedModel.backend === AGY_BACKEND || isAgyModelRoute(resolvedModel)) {
        throw new Error(
          `成员 "${currentMember.name}" 是 DSH 原生会话，不能切换到外部 ACP 模型 "${resolvedModel.modelDisplay}"（禁止 dsh ⇄ agy-acp 跨后端切换；请 kill 后重新 add）`
        );
      }
      const agentsSvc = this.ctx?.get?.('agents') || this.ctx?.agents;
      const targetAgent =
        (currentMember.sessionId === callerAgent?.id ? callerAgent : null) ||
        agentsSvc?.get?.(currentMember.sessionId) ||
        this.liveHandles.get(currentMember.sessionId)?.agent;

      const selection = {
        provider: resolvedModel.provider,
        model: resolvedModel.model,
        ...(resolvedModel.reasoningEffort
          ? { reasoningEffort: resolvedModel.reasoningEffort }
          : {}),
      };

      // A live agent switches first and only then updates the board: a failed
      // hot switch must not leave a fake "switched" record behind.
      let pendingModelSync = false;
      if (targetAgent) {
        const applied = await this._selectAgentModel(targetAgent, selection);
        if (!applied) {
          throw new Error(
            `成员 "${currentMember.name}" 的活跃 Agent 未提供 model.select，无法无损热切换模型`
          );
        }
      } else {
        // Cold member: never call the host sessionController (it rejects cold
        // sessions). Persist the intent and apply it right after the resume.
        pendingModelSync = true;
      }

      const { member, previousModelDisplay } = store.setMemberModel(
        callerName,
        targetName,
        resolvedModel,
        { pendingModelSync }
      );

      if (member.name !== callerName && member.lastError) {
        await this._deliverPromptToMember(
          store,
          member,
          `[swarm] 你的运行模型已由 @${callerName} 从 ${previousModelDisplay} 切换为 ${resolvedModel.modelDisplay}，对话历史完整保留，请继续未完成的工作。`,
          store.coordinatorSessionId
        );
      }

      return {
        status: 'switched',
        name: member.name,
        previous_model: previousModelDisplay,
        model: resolvedModel.modelDisplay,
        pending_model_sync: pendingModelSync,
      };
    }

    if (action === 'add') {
      // The WHOLE add body is one tracked in-flight operation: controller
      // dispose() must wait for it (including any late handle.dispose()).
      return this._trackOp(
        this._runAdd({ store, coordinatorSessionId, callerName, callerAgent, args, exec })
      );
    }

    throw new Error(
      `未知的 swarm action "${action}"（支持 status | models | add | model | kill | title | channel）`
    );
  }

  /**
   * Create one or more members.
   *
   * Contract points enforced here:
   * - The real delegation depth is `max(header.delegationDepth, subagentDepth)`
   *   and is persisted on the member + passed as `agentOptions.subagentDepth`.
   * - Every security-relevant `session.append` is mandatory (see setup): a
   *   failed append aborts the creation.
   * - After `resolveRequestedModel` awaits, a disposed/closed controller aborts
   *   BEFORE any workspace is prepared or child agent is created.
   * - A `share` worktree is created on the CHILD agent after the cancellation
   *   gate, and any later failure disposes the fresh handle so no live agent
   *   and no roster row survive a failed add.
   */
  async _runAdd({ store, coordinatorSessionId, callerName, callerAgent, args, exec }) {
    const specs = expandAddSpecs({
      name: args.name,
      brief: args.brief,
      n: args.n,
      tasks: args.tasks,
    });

    const callerRoute = readAgentModelRoute(callerAgent);
    const coordMember = store.getMember('coordinator');
    const fallbackRoute =
      callerRoute.provider && callerRoute.model
        ? callerRoute
        : {
            provider: coordMember?.provider || '',
            model: coordMember?.model || '',
            reasoningEffort: coordMember?.reasoningEffort || '',
          };
    const requestedModelRaw = typeof args.model === 'string' ? args.model.trim() : '';
    const hintedAgy =
      isAgyModelSpec(requestedModelRaw) ||
      (!requestedModelRaw && isAgyModelRoute(fallbackRoute));

    const agentsSvc = this.ctx?.get?.('agents') || this.ctx?.agents;
    const coordAgent =
      (callerName === 'coordinator' ? callerAgent : null) || agentsSvc?.get?.(coordinatorSessionId);

    // ---- Everything below up to the first await is synchronous on purpose:
    // the real depth and the caller policy capture must describe the caller as
    // it is right now, not after a later parent switch.
    const creatorAgent = callerAgent;
    const parentDepth = readAgentDelegationDepth(creatorAgent);
    const childDepth = parentDepth + 1;
    if (childDepth > MAX_SWARM_DELEGATION_DEPTH) {
      throw new Error(
        `Swarm 委派深度超限：调用方有效深度 ${parentDepth}，派生子成员后为 ${childDepth}，超过上限 ${MAX_SWARM_DELEGATION_DEPTH}`
      );
    }
    const delegatedPolicies = captureDelegatedPolicyOverrides(creatorAgent);
    const presetsSvc = this.ctx?.get?.('agentPresets') || this.ctx?.agentPresets;
    const composedPreset = presetsSvc?.composedPreset?.(creatorAgent?.ctx);
    const memberPresetRaw = composedPreset ?? creatorAgent?.session?.header?.agentPreset;
    const memberPreset =
      typeof memberPresetRaw === 'string' && memberPresetRaw ? memberPresetRaw : '';
    // Validate the workspace mode before any await: an unsupported mode must
    // never reach a model catalog call, let alone a worktree or child session.
    const requestedWorkspace = normalizeWorkspaceMode(args.workspace);
    // 在第一个 await 之前同步捕获父会话沙盒与 Plan 状态，并与 ACP 桥快照做单调收紧。
    let capturedSandboxMode = null;
    let capturedSandboxError = null;
    try {
      capturedSandboxMode = readStrictSandboxMode(this.ctx, creatorAgent);
    } catch (err) {
      capturedSandboxError = err;
    }
    const capturedPlanMode = readCallerPlanMode(this.ctx, creatorAgent);
    const snapshotSandboxMode =
      typeof exec?.securitySnapshot?.sandboxMode === 'string' &&
      Object.hasOwn(SANDBOX_RANK, exec.securitySnapshot.sandboxMode)
        ? exec.securitySnapshot.sandboxMode
        : null;
    const effectivePlanMode = capturedPlanMode || Boolean(exec?.securitySnapshot?.planMode);
    const effectiveSandboxMode = capturedSandboxError
      ? null
      : stricterSandboxMode(capturedSandboxMode, snapshotSandboxMode) || capturedSandboxMode;

    const forkRaw = typeof args.fork === 'string' ? args.fork.trim().toLowerCase() : args.fork;
    const forkRequested =
      forkRaw !== undefined &&
      forkRaw !== null &&
      forkRaw !== false &&
      forkRaw !== '' &&
      forkRaw !== 'false';
    if (
      forkRequested &&
      (exec?.isAcpCoordinatorBridge === true ||
        (callerName === 'coordinator' && isAgyModelRoute(callerRoute)))
    ) {
      throw new Error(
        'ACP 主会话协调员不支持 fork（ACP 完整工具轨迹运行在外部进程中，不能分叉残缺的 DSH 历史）；请去掉 fork 参数并在 brief 中写明完整上下文'
      );
    }

    const replaceKilled = args?.replaceKilled === true || args?.replace_killed === true;
    const reservedNames = [];
    try {
      const creatingSet = this.creatingNames.get(store.coordinatorSessionId);
      for (const spec of specs) {
        const existing = store.getMember(spec.name);
        if (existing) {
          if (existing.killed && replaceKilled) {
            // Delay archiving until model & policy validation succeed right before registerMember.
          } else {
            const suggested = store.suggestReplacementMemberName(spec.name, creatingSet);
            if (existing.killed) {
              throw new Error(
                `成员 "${spec.name}" 已在花名册中且已 kill（历史墓碑记录）。请改用建议名称 "${suggested}"，或在 swarm{action:"add"} 中传入 replaceKilled: true 归档旧记录后复用 "${spec.name}"。`
              );
            }
            throw new Error(
              `成员 "${spec.name}" 已存在于活跃花名册中（状态：${existing.state}），不可覆盖；请改用建议名称 "${suggested}"。`
            );
          }
        }
        if (!this._reserveName(store, spec.name)) {
          throw new Error(
            `成员 "${spec.name}" 正在由另一个并发的 swarm add 创建中，请勿重复提交同名成员`
          );
        }
        reservedNames.push(spec.name);
      }

      // 统一先解析出唯一最终路由，再按最终 backend / provider 分支（杜绝裸名或别名绕过）。
      const resolvedModel = await this.resolveRequestedModel(args.model, fallbackRoute);
      const isAgyTarget =
        resolvedModel.backend === AGY_BACKEND || isAgyModelRoute(resolvedModel);

      // Cancellation gate: the model catalog await is a real window in which a
      // controller dispose (or kill) can land. Abort BEFORE allocating any
      // workspace or child session instead of leaking both.
      if (this.disposed || store.closed) {
        throw new Error('Swarm 控制器已关闭，中止创建成员');
      }

      let agyPolicy = null;
      if (isAgyTarget) {
        if (!this._isAgyAcpAvailable()) {
          throw new Error(
            `当前宿主未安装或未启用 dsh-agy-acp 扩展（如 @local/dsh-agy-acp），无法拉起外部 ACP 成员 "${resolvedModel.modelDisplay}"；拒绝回落到原生 DSH Worker。`
          );
        }
        if (forkRequested) {
          throw new Error('agy-acp 外部成员不支持 fork（无法继承 DSH 会话历史），请去掉 fork 或改用 DSH 原生模型');
        }
        if (requestedWorkspace === 'share' && typeof this.config.workspacePrepare !== 'function') {
          throw new Error('agy-acp 外部成员暂不支持 workspace:"share"（宿主 worktree 只能绑定 DSH 会话），请使用 inherit');
        }
        for (const spec of specs) {
          if (isMonitorRoleOrName(spec.name)) {
            throw new Error(
              `agy-acp 外部成员不能担任 monitor（"${spec.name}" 需要 schedule / manage_task 宿主工具），请用 DSH 原生模型拉起 monitor`
            );
          }
        }
        if (capturedSandboxError) {
          throw capturedSandboxError;
        }
        agyPolicy = resolveAgyPolicy({
          sandboxMode: effectiveSandboxMode,
          planMode: effectivePlanMode,
          requestedMode: args.agy_mode,
        });
      } else {
        if (args.agy_mode !== undefined && args.agy_mode !== null && args.agy_mode !== '') {
          throw new Error('agy_mode 仅对 model:"agy-acp/<model>"（或 agy/<model>）的外部 ACP 成员生效');
        }
        if (!agentsSvc || typeof agentsSvc.create !== 'function') {
          throw new Error('宿主未提供 ctx.agents.create，无法创建 Swarm Worker 会话');
        }
        // 单调收紧原生 Worker 沙盒：与 ACP 桥快照取更严档位，且在 /plan 下锁死 read-only（杜绝借刀派生写权限原生 Worker）。
        if (delegatedPolicies) {
          if (snapshotSandboxMode) {
            delegatedPolicies.sandboxMode =
              stricterSandboxMode(delegatedPolicies.sandboxMode, snapshotSandboxMode) ||
              snapshotSandboxMode;
            delegatedPolicies.hasSecurityServices = true;
          }
          if (
            exec?.isAcpCoordinatorBridge === true ||
            exec?.securitySnapshot?.planMode === true ||
            hasPlanModeSource(this.ctx, creatorAgent)
          ) {
            if (effectivePlanMode === true) {
              delegatedPolicies.sandboxMode = 'read-only';
              delegatedPolicies.hasSecurityServices = true;
            }
          }
        }
      }

      // Only the CALLER's own history may be forked; a rejected fork target
      // fails before any child session or worktree is allocated.
      const forkData = isAgyTarget ? null : this.resolveCallerForkSeed(callerAgent, callerName, args.fork);
      if (
        forkData &&
        delegatedPolicies?.sandboxMode === undefined &&
        Array.isArray(forkData.seed) &&
        forkData.seed.some((ev) => ev?.type === 'sandbox/mode' || ev?.type === 'permission/preset')
      ) {
        throw new Error(
          '拒绝 fork：协调员历史中含有 sandbox/mode 或 permission/preset 安全事件，' +
            '但调用方没有可解析的 sandboxPolicy 有效模式，拒绝创建可能继承宽权限的子会话'
        );
      }

      const baseCwd = readAgentCwd(this.ctx, callerAgent);
      const requestedChannels = Array.isArray(args.channels) ? args.channels : [];

      const addedMembers = [];

      for (const spec of specs) {
        if (isAgyTarget) {
          addedMembers.push(
            await this._addAgyMember({
              store,
              coordinatorSessionId,
              callerName,
              spec,
              resolvedModel,
              agyPolicy,
              requestedWorkspace,
              baseCwd,
              requestedChannels,
              childDepth,
              replaceKilled,
            })
          );
          continue;
        }
        // 原生创建前最后一道硬断言：绝不允许 agy-acp 模型误入 ctx.agents.create。
        if (resolvedModel.backend === AGY_BACKEND || isAgyModelRoute(resolvedModel)) {
          throw new Error(
            `拒绝将外部 ACP 模型 "${resolvedModel.modelDisplay}" 派发给原生 DSH Worker`
          );
        }
        const childSessionId = crypto.randomUUID();
        const opAbort = this._memberAbort(childSessionId);
        let createdHandle = null;
        let registeredMember = null;
        try {
          // Register with the CALLER's cwd first: a `share` member only learns
          // its worktree path once the host has created it on the child session.
          const member = store.registerMember({
            name: spec.name,
            sessionId: childSessionId,
            addedBy: callerName,
            provider: resolvedModel.provider,
            model: resolvedModel.model,
            modelDisplay: resolvedModel.modelDisplay,
            reasoningEffort: resolvedModel.reasoningEffort,
            workspace: requestedWorkspace,
            workspaceDir: '',
            cwd: baseCwd,
            channels: requestedChannels,
            delegationDepth: childDepth,
            agentPreset: memberPreset,
            replaceKilled,
          });
          registeredMember = member;

          const agentOptions = {
            ...(resolvedModel.provider ? { provider: resolvedModel.provider } : {}),
            ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
            ...(resolvedModel.reasoningEffort
              ? { reasoningEffort: resolvedModel.reasoningEffort }
              : {}),
            // Host depth is max(header.delegationDepth, options.subagentDepth).
            subagentDepth: childDepth,
          };

          const isSeeded = Boolean(forkData && forkData.seed.length > 0);
          const meta = {
            ...(baseCwd ? { cwd: baseCwd } : {}),
            ...(memberPreset ? { agentPreset: memberPreset } : {}),
            parentSession: coordinatorSessionId,
            isSeeded,
            origin: 'subagent',
            delegationDepth: childDepth,
          };

          const handle = await this._trackOp(
            (async () => {
              const created = await agentsSvc.create({
                sessionId: childSessionId,
                meta,
                ...(forkData
                  ? {
                      seed: forkData.seed,
                      inheritedEventCount: forkData.inheritedEventCount,
                    }
                  : {}),
                agentOptions,
                signal: opAbort.signal,
                setup: this._buildWorkerSetup({
                  store,
                  coordinatorSessionId,
                  member,
                  agentOptions,
                  isFork: Boolean(forkData),
                  isCreate: true,
                  delegatedPolicies,
                  parentAgent: callerAgent,
                  parentAgentPreset: memberPreset,
                  signal: opAbort.signal,
                }),
              });
              const latestMember = store.getMemberBySessionId(childSessionId);
              if (this.disposed || store.closed || latestMember?.killed || opAbort.signal.aborted) {
                try {
                  await created?.dispose?.();
                } catch {
                  // ignore late-handle teardown failure
                }
                this.liveHandles.delete(childSessionId);
                throw new Error(
                  `成员 "${member.name}" 的创建在完成前已被取消（killed / controller dispose），迟到句柄已释放且未投递任何消息`
                );
              }
              return created;
            })()
          );
          createdHandle = handle;

          if (handle) {
            this.liveHandles.set(childSessionId, handle);
          }

          // A v3 NAMED catalog entry is only legal when the member name satisfies
          // the host `isAgentName` rule (lowercase alnum + '-', <=32 chars, never
          // 'lead', unique in this session); anything else falls back to v0.
          try {
            // Host `subagentCatalog` schema requires z.number().int().nonnegative().
            const rawCreatedAt = handle?.agent?.session?.header?.createdAt;
            const childCreatedAt =
              Number.isSafeInteger(rawCreatedAt) && rawCreatedAt >= 0 ? rawCreatedAt : Date.now();
            const takenNames = new Set();
            try {
              const parentEvents =
                typeof coordAgent?.session?.snapshotEvents === 'function'
                  ? coordAgent.session.snapshotEvents()
                  : [];
              for (const ev of Array.isArray(parentEvents) ? parentEvents : []) {
                if (ev?.type === 'subagent/catalog' && typeof ev?.data?.name === 'string') {
                  if (ev.data.name) takenNames.add(ev.data.name);
                }
              }
            } catch {
              // a read-only parent session simply contributes no reserved names
            }
            const namedOk =
              /^[a-z][a-z0-9-]{0,31}$/.test(member.name) &&
              member.name !== 'lead' &&
              !takenNames.has(member.name);
            coordAgent?.session?.append?.('subagent/catalog', {
              version: namedOk ? 3 : 0,
              childId: childSessionId,
              childCreatedAt,
              mode: 'continuable',
              label: member.name,
              ...(namedOk ? { name: member.name } : {}),
            });
          } catch {
            // ignore if mock coordinator session lacks append
          }

          if (requestedWorkspace === 'share') {
            // Host-native worktree. `ctx.worktrees.create(agent, ...)` switches
            // the PASSED agent's cwd and appends `plugin:worktree/created`, so it
            // must receive the freshly created CHILD agent — never the caller.
            const branchName = `swarm-${shortSha256(coordinatorSessionId, 8)}-${member.name}-${shortSha256(childSessionId, 4)}`;
            const childAgent = handle?.agent;
            if (!childAgent) {
              throw new Error(
                `成员 "${member.name}" 未返回可用的子代理句柄，无法创建 workspace:"share" 工作树`
              );
            }
            let wsPath = '';
            let wsDir = '';
            if (typeof this.config.workspacePrepare === 'function') {
              const customWs = await this.config.workspacePrepare({
                coordinatorSessionId,
                memberName: member.name,
                childSessionId,
                baseCwd,
                mode: 'share',
                branchName,
                agent: childAgent,
                signal: opAbort.signal,
              });
              wsPath = customWs?.path || customWs?.cwd || customWs?.workspaceDir || baseCwd;
              wsDir = customWs?.workspaceDir ?? wsPath;
              await this._setAgentWorkingDirectory(childAgent, wsPath, opAbort.signal);
            } else {
              const worktreesSvc = this.ctx?.get?.('worktrees') || this.ctx?.worktrees;
              if (!worktreesSvc || typeof worktreesSvc.create !== 'function') {
                throw new Error(
                  '宿主未提供 ctx.worktrees.create 服务，无法创建 workspace: "share" 隔离工作区'
                );
              }
              const wt = await worktreesSvc.create(childAgent, { name: branchName }, opAbort.signal);
              wsPath = wt?.path || '';
              wsDir = wsPath;
              if (!wsPath) {
                throw new Error(`ctx.worktrees.create 未返回工作树路径（分支 ${branchName}）`);
              }
            }
            const latest = store.getMemberBySessionId(childSessionId);
            if (this.disposed || store.closed || latest?.killed || opAbort.signal.aborted) {
              throw new Error(
                `成员 "${member.name}" 的隔离工作区创建在完成前已被取消（killed / controller dispose），未投递任何消息`
              );
            }
            member.cwd = wsPath;
            member.workspaceDir = wsDir;
            store._persistState();
          }

          member.state = 'working';
          const briefPost = store.postMessage(callerName, `@${member.name} ${spec.brief}`);
          member.lastReadSeq = briefPost.head;
          // The brief itself addressed this member; it must not stay pending.
          member.pendingWakeup = false;
          store._persistState();

          const workerAgent = handle?.agent || agentsSvc.get?.(childSessionId);
          if (workerAgent && typeof workerAgent.followup === 'function') {
            const initialPrompt = [
              `你已作为 \`${member.name}\` 启动。你的初始任务已记录在公共留言板 #${briefPost.message.seq}（由 @${callerName} 发布，当前留言板最新序号 #${briefPost.head}）：`,
              '',
              spec.brief,
              '',
              '完成后请在同一轮调用 post_message（带 @收件人）与 swarm_wait{since: <已读最大 seq>, mentions_only: true}。',
            ].join('\n');
            workerAgent.followup(makeUserMessage(initialPrompt, coordinatorSessionId));
          }

          addedMembers.push({
            name: member.name,
            sessionId: member.sessionId,
            model: member.modelDisplay,
            workspace: member.workspace,
            cwd: member.cwd,
            brief_seq: briefPost.message.seq,
          });
        } catch (err) {
          // Release the child handle this member just obtained, so a failed add
          // can never leak a live agent; the roster row is marked killed so the
          // failure stays auditable.
          if (createdHandle) {
            try {
              await createdHandle.dispose?.();
            } catch {
              // handle teardown is best effort
            }
            this.liveHandles.delete(childSessionId);
          }
          if (registeredMember) {
            try {
              if (!registeredMember.killed) {
                store.markMemberKilled('coordinator', registeredMember.name);
              }
            } catch {
              // rollback bookkeeping is best effort
            }
          }
          if (!registeredMember || registeredMember.killed) {
            this.memberAborts.delete(childSessionId);
          }
          throw err;
        }
      }

      const addResult = {
        status: 'added',
        coordinator_session_id: coordinatorSessionId,
        added: addedMembers,
        panel_uri: buildSwarmResourceUri(coordinatorSessionId),
        graph_uri: buildSwarmResourceUri(coordinatorSessionId, 'graph'),
      };

      // Optional one-step "spawn then sleep" for run_code/PTC callers: after
      // dispatching every new member, park the caller exactly like swarm_wait.
      if (args?.wait === true) {
        const callerMember = store.getMember(callerName);
        const callerCursor = Math.max(callerMember?.lastReadSeq || 0, callerMember?.waitSince || 0);
        const waitOutcome = store.prepareWait(callerName, {
          since: callerCursor,
          mentionsOnly: true,
          waitFor: args?.wait_for,
        });
        if (waitOutcome.action === 'immediate') {
          return {
            ...addResult,
            waiting: false,
            immediate_messages: waitOutcome.messages,
            ...(waitOutcome.stalled_members
              ? { stalled_members: waitOutcome.stalled_members }
              : {}),
            head: waitOutcome.head,
          };
        }
        if (exec?.isAcpCoordinatorBridge === true) {
          // ACP 主会话调用 add({ wait: true }) 后本轮仍需输出收尾文本，若宿主 Agent 仍在运行则保持 working，
          // 保留 prepareWait 落盘的 waitSince/waitFor/wakeMode，待真正转 idle 时由 handleMemberIdle 落回 waiting 或补发唤醒。
          if (callerAgent?.status === 'running') {
            store.updateMemberRuntimeState(coordinatorSessionId, { state: 'working' });
          }
          this._wakeUnblockedWaiters(store);
          return {
            ...addResult,
            status: 'parked',
            waiting: true,
            parked_for_acp: true,
            since: waitOutcome.since,
            wake_mode: waitOutcome.wakeMode,
            wait_for: waitOutcome.waitFor || [],
            head: waitOutcome.head,
            next_step:
              '等待屏障已登记。请勿再调用任何工具，直接向用户简短说明已派单并结束本轮回复，队友完成后系统会自动唤醒你。',
          };
        }
        if (typeof exec?.concludeTurn !== 'function') {
          throw new Error(
            '宿主未提供 exec.concludeTurn，swarm{action:"add", wait:true} 无法进入排他休眠（拒绝静默假休眠）'
          );
        }
        exec.concludeTurn();
        this._wakeUnblockedWaiters(store);
        return {
          ...addResult,
          waiting: true,
          since: waitOutcome.since,
          ...(waitOutcome.waitFor?.length > 0 ? { wait_for: waitOutcome.waitFor } : {}),
          head: waitOutcome.head,
        };
      }

      return addResult;
    } finally {
      for (const name of reservedNames) {
        this._releaseName(store, name);
      }
    }
  }

  async executePostMessageTool(args, exec) {
    const { store, coordinatorSessionId, callerName } = this.resolveCaller(exec, false);
    if (callerName === 'coordinator' && exec?.isAcpCoordinatorBridge !== true) {
      this._lastCoordinatorRouteEngine.set(coordinatorSessionId, 'dsh');
    }
    const outcome = store.postMessage(callerName, args.text, { channel: args.channel });
    const {
      message,
      head,
      markedDone,
      rewrittenDoneTag,
      offloaded,
      attachmentPath,
      originalLength,
    } = outcome;
    const receiptNotes = buildPostMessageReceiptNotes({
      rewrittenDoneTag: rewrittenDoneTag === true,
      textLength: message.text.length,
      offloaded: offloaded === true,
      attachmentPath: attachmentPath || '',
      originalLength: originalLength || 0,
    });

    if (markedDone) {
      this._clearAllMonitorTasksForSwarm(store);
      this._shutdownAgyMembersForDone(store);
      this._maybeReleaseDoneStoreLock(store);
      return {
        status: 'posted',
        seq: message.seq,
        channel: message.channel,
        marked_done: true,
        woken: [],
        ...receiptNotes,
        head,
      };
    }

    const { woken, wakeErrors, pending, steered } = await this._dispatchPostWakes(store, outcome);

    return {
      status: 'posted',
      seq: message.seq,
      channel: message.channel,
      woken,
      ...(pending.length > 0 ? { pending_wakeup: pending } : {}),
      ...(steered.length > 0 ? { step_notified: steered } : {}),
      ...(wakeErrors.length > 0 ? { wake_errors: wakeErrors } : {}),
      ...receiptNotes,
      head,
    };
  }

  /**
   * 把一次 postMessage 的门铃结果投递出去：忙碌成员下一步提醒 + 空闲成员唤醒。
   * 所有投递结算后才返回，"woken" 绝不谎报失败的唤醒。
   */
  async _dispatchPostWakes(store, outcome) {
    const { message, wakeTargets = [], pendingTargets = [] } = outcome;
    const steered = [];
    for (const busyMember of pendingTargets) {
      if (this._notifyBusyMemberNextStep(store, busyMember, message)) {
        steered.push(busyMember.name);
      }
    }
    const results = await Promise.all(
      wakeTargets.map((recipient) => this._wakeMember(store, recipient))
    );
    const woken = [];
    const wakeErrors = [];
    for (const result of results) {
      if (result.woken) woken.push(result.name);
      else if (result.error) wakeErrors.push({ name: result.name, error: result.error });
    }
    const pending = pendingTargets.map((m) => m.name);
    return { woken, wakeErrors, pending, steered };
  }

  /* ------------------------------------------------------------------ */
  /* 可选外部 agy-acp 队友生命周期与 MCP 留言板桥                         */
  /* ------------------------------------------------------------------ */

  /** 惰性创建 Swarm 专属 MCP 桥（listen 推迟到首个 agy-acp 轮次）。 */
  _ensureMcpBridge() {
    if (this.mcpBridge) return this.mcpBridge;
    this.mcpBridge = new SwarmMcpBridgeServer({
      baseDir: this.stores.baseDir,
      maxPostsPerTurn:
        Number.isSafeInteger(this.config.maxAgyPostsPerTurn) && this.config.maxAgyPostsPerTurn > 0
          ? this.config.maxAgyPostsPerTurn
          : MAX_POSTS_PER_TURN,
      resolveStore: (coordinatorSessionId) => this.stores.getOrLoadStore(coordinatorSessionId),
      isDisposed: () => this.disposed,
      onReadBoard: (context) => this._bridgeReadBoard(context),
      onPostMessage: (context) => this._bridgePostMessage(context),
      onSwarm: (context) => this._bridgeSwarm(context),
      onSwarmWait: (context) => this._bridgeSwarmWait(context),
    });
    return this.mcpBridge;
  }

  /** 按 coordinatorSessionId 反查当前在线主会话 Agent（供 ACP 协调员 MCP 桥调用）。 */
  _resolveCoordinatorAgentForBridge(coordinatorSessionId) {
    if (typeof coordinatorSessionId !== 'string' || !coordinatorSessionId) return null;
    let agentsSvc = null;
    try {
      agentsSvc = typeof this.ctx?.get === 'function' ? this.ctx.get('agents') : this.ctx?.agents;
    } catch {
      agentsSvc = null;
    }
    let live = null;
    try {
      live = agentsSvc?.get?.(coordinatorSessionId) || null;
    } catch {
      live = null;
    }
    if (!live) return null;
    const resolvedId = live.id || live.session?.id || live.session?.header?.id || '';
    if (resolvedId && resolvedId !== coordinatorSessionId) return null;
    return live;
  }

  /** 桥 swarm：仅协调员 Grant 可达，反查真实主会话 Agent 并透传 securitySnapshot。 */
  async _bridgeSwarm({ grant, args }) {
    const coordId = grant?.coordinatorSessionId || '';
    const coordAgent = this._resolveCoordinatorAgentForBridge(coordId);
    if (!coordAgent) {
      throw new Error(
        `主会话协调员 (${coordId || 'unknown'}) 当前未加载，无法执行 swarm 操作`
      );
    }
    return this.executeSwarmTool(args || {}, {
      agent: coordAgent,
      session: coordAgent.session,
      isAcpCoordinatorBridge: true,
      securitySnapshot: grant?.securitySnapshot || null,
    });
  }

  /** 桥 swarm_wait：仅协调员 Grant 可达，缺省 since 自动取当前已读游标，返回 parked_for_acp。 */
  async _bridgeSwarmWait({ store, grant, args }) {
    const coordId = grant?.coordinatorSessionId || '';
    const coordAgent = this._resolveCoordinatorAgentForBridge(coordId);
    if (!coordAgent) {
      throw new Error(
        `主会话协调员 (${coordId || 'unknown'}) 当前未加载，无法执行 swarm_wait`
      );
    }
    const normalizedArgs = { ...(args || {}) };
    if (normalizedArgs.since === undefined || normalizedArgs.since === null) {
      const coordRow = store?.getMember?.('coordinator');
      normalizedArgs.since = Math.max(coordRow?.lastReadSeq || 0, coordRow?.waitSince || 0);
    }
    return this.executeSwarmWaitTool(normalizedArgs, {
      agent: coordAgent,
      session: coordAgent.session,
      isAcpCoordinatorBridge: true,
      securitySnapshot: grant?.securitySnapshot || null,
    });
  }

  /** 消费当前 ACP 主会话轮次尾部的 `/swarm <任务>` 待注入标记。 */
  _consumeAcpCommandInjection(sessionId, messages) {
    if (!sessionId || !Array.isArray(messages) || this.pendingCommandInjections.size === 0) {
      return null;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'assistant' || msg.role === 'tool') break;
      if (typeof msg.id !== 'string' || !msg.id) continue;
      const hit = this.pendingCommandInjections.get(msg.id);
      if (hit && (!hit.sessionId || hit.sessionId === sessionId)) {
        this.pendingCommandInjections.delete(msg.id);
        return hit;
      }
    }
    return null;
  }

  /**
   * 为运行在 ACP 通道的主会话（协调员）按轮次挂载常驻免 `/swarm` 协调员 MCP 桥与权限白名单。
   * 挂接于 `agyAcp.registerChatTurnProvider('dsh-agy-swarm-coordinator', ...)`，
   * 仅通过标准 ACP `mcpServers` + 单次 `autoApproveToolNames` + 精确 `acceptMessage` 协作，
   * 不修改/不转发任何 DSH 系统提示词或原生工具目录。
   */
  async prepareAcpCoordinatorTurn(turnContext = {}) {
    if (this.disposed) return null;
    const sessionId =
      typeof turnContext?.sessionId === 'string' ? turnContext.sessionId.trim() : '';
    if (!sessionId) return null;

    // 双重并发防呆：同会话已有在途 ACP 轮次时绝不签发新 Grant，防止覆盖/吊销在途轮次 Token 与 authFile。
    const agySvc = this._getAgyService();
    if (agySvc?.hasActiveChatTurn?.(sessionId)) {
      return null;
    }

    // 严格排除非协调员的 Swarm Worker，避免任何子成员获得协调员管理权。
    const resolved = this.stores.resolveSession(sessionId);
    if (resolved && resolved.memberName !== 'coordinator') {
      return null;
    }

    // 若传入了非空 messages 但尾部无任何可投递的用户输入/合法 relay（例如纯 <system-reminder> 或未授权消息），
    // 直接跳过：既不签发无效 Token，也不提前消费 pendingCommandInjections 或重置跨引擎态势同步标记。
    if (
      Array.isArray(turnContext?.messages) &&
      turnContext.messages.length > 0 &&
      !hasDeliverableAcpTurnInput(turnContext.messages, sessionId)
    ) {
      return null;
    }

    const bridge = this._ensureMcpBridge();
    await bridge.ensureStarted();
    const nodePath = await this._resolveNodeExecutable();
    if (this.disposed || agySvc?.hasActiveChatTurn?.(sessionId)) return null;

    const authFilePath = bridge.defaultAuthFilePath(sessionId, 'coordinator');
    const serverName = makeSwarmCoordServerName({
      coordinatorSessionId: sessionId,
      nodePath,
      authFilePath,
    });

    const agent = turnContext?.agent || this._resolveCoordinatorAgentForBridge(sessionId);
    const livePlanMode = agent ? readCallerPlanMode(this.ctx, agent) : true;
    const effectivePlanMode = turnContext?.planMode === true || livePlanMode;
    let sandboxMode = 'read-only';
    try {
      if (agent) {
        sandboxMode = readStrictSandboxMode(this.ctx, agent);
      }
    } catch {
      sandboxMode = 'read-only';
    }

    const grant = bridge.issueTurnGrant({
      coordinatorSessionId: sessionId,
      memberName: 'coordinator',
      memberSessionId: sessionId,
      activationEpoch: 0,
      role: 'coordinator',
      securitySnapshot: {
        planMode: effectivePlanMode,
        sandboxMode,
      },
      authFilePath,
    });

    const slashMeta = this._consumeAcpCommandInjection(sessionId, turnContext?.messages);
    const existingStore = resolved?.store || this.stores.getOrLoadStore(sessionId);
    const hasActiveSwarm = Boolean(
      existingStore && existingStore.hasSwarm() && !existingStore.state?.done
    );
    const hasMapped = Boolean(agySvc?.hasMappedAcpSession?.(sessionId));
    const switchedFromNative = this._lastCoordinatorRouteEngine.get(sessionId) === 'dsh';
    this._lastCoordinatorRouteEngine.set(sessionId, 'acp');

    let promptPreamble = '';
    if (slashMeta) {
      promptPreamble = buildAgyCoordinatorPreamble({
        sessionId,
        panelUri: slashMeta.panelUri,
        graphUri: slashMeta.graphUri,
        bridgeServerName: serverName,
        isSlashCommand: true,
        hasActiveSwarm,
      });
    } else if (hasActiveSwarm && (!hasMapped || switchedFromNative)) {
      const activeMembers = existingStore.state.members
        .filter((m) => m.role !== 'coordinator' && !m.killed)
        .map((m) => m.name);
      promptPreamble = buildAgyCoordinatorPreamble({
        sessionId,
        bridgeServerName: serverName,
        isSlashCommand: false,
        hasActiveSwarm: true,
        activeMembers,
        head: existingStore.state.head || 0,
      });
    }

    const mcpServers = [
      {
        name: serverName,
        command: nodePath,
        args: [
          MCP_STDIO_ENTRY,
          '--role',
          'coordinator',
          '--server-name',
          serverName,
          '--auth-file',
          grant.authFilePath,
        ],
        env: [
          { name: 'DSH_SWARM_BRIDGE_AUTH_FILE', value: grant.authFilePath },
          { name: 'DSH_SWARM_BRIDGE_ROLE', value: 'coordinator' },
          { name: 'DSH_SWARM_BRIDGE_SERVER_NAME', value: serverName },
        ],
      },
    ];

    return {
      mcpServers,
      autoApproveToolNames: createSwarmCoordToolMatcher(serverName),
      acceptMessage: (msg) => isCoordinatorRelayMessageForSession(msg, sessionId),
      ...(promptPreamble ? { promptPreamble } : {}),
      dispose: () => {
        try {
          grant.revoke();
        } catch {
          // ignore
        }
      },
    };
  }

  /** 桥 read_board：身份固定取服务端 grant.memberName；协调员身份同步校验主会话在线。 */
  _bridgeReadBoard({ store, member, grant, callerName, args }) {
    if (grant?.role === 'coordinator') {
      const coordAgent = this._resolveCoordinatorAgentForBridge(grant.coordinatorSessionId);
      if (!coordAgent) {
        throw new Error(
          `主会话协调员 (${String(grant.coordinatorSessionId || '')}) 当前未加载，无法执行 read_board`
        );
      }
    }
    const toInt = (value) => (Number.isSafeInteger(value) ? value : undefined);
    const result = store.readBoard(callerName, {
      since: toInt(args.since),
      limit: toInt(args.limit),
      seqs: Array.isArray(args.seqs) ? args.seqs.filter((n) => Number.isSafeInteger(n)) : undefined,
      channel: typeof args.channel === 'string' && args.channel ? args.channel : undefined,
      status: args.status === true,
    });
    if (args.inbox_only === true && Array.isArray(result.messages)) {
      const fresh = store.getMember(member.name) || member;
      return {
        ...result,
        messages: result.messages.filter((msg) => store.doesMessageTriggerMember(fresh, msg, true)),
        inbox_only: true,
      };
    }
    return result;
  }

  /** 桥 post_message：作者固定取服务端 grant.memberName，并按门铃唤醒收件人；支持协调员 [done] 完整结项清理。 */
  async _bridgePostMessage({ store, grant, authorName, args }) {
    if (grant?.role === 'coordinator') {
      const coordAgent = this._resolveCoordinatorAgentForBridge(grant.coordinatorSessionId);
      if (!coordAgent) {
        throw new Error(
          `主会话协调员 (${String(grant.coordinatorSessionId || '')}) 当前未加载，无法执行 post_message`
        );
      }
    }
    const text = typeof args.text === 'string' ? args.text : '';
    const channel = typeof args.channel === 'string' && args.channel ? args.channel : undefined;
    const outcome = store.postMessage(authorName, text, { channel });
    const receiptNotes = buildPostMessageReceiptNotes({
      rewrittenDoneTag: outcome.rewrittenDoneTag === true,
      textLength: outcome.message.text.length,
      offloaded: outcome.offloaded === true,
      attachmentPath: outcome.attachmentPath || '',
      originalLength: outcome.originalLength || 0,
    });
    if (outcome.markedDone) {
      this._clearAllMonitorTasksForSwarm(store);
      this._shutdownAgyMembersForDone(store);
      this._maybeReleaseDoneStoreLock(store);
      return {
        status: 'posted',
        seq: outcome.message.seq,
        channel: outcome.message.channel,
        marked_done: true,
        done: true,
        woken: [],
        ...receiptNotes,
        head: outcome.head,
      };
    }
    const { woken, wakeErrors, pending, steered } = await this._dispatchPostWakes(store, outcome);
    return {
      status: 'posted',
      seq: outcome.message.seq,
      channel: outcome.message.channel,
      woken,
      ...(pending.length > 0 ? { pending_wakeup: pending } : {}),
      ...(steered.length > 0 ? { step_notified: steered } : {}),
      ...(wakeErrors.length > 0 ? { wake_errors: wakeErrors } : {}),
      ...receiptNotes,
      head: outcome.head,
    };
  }

  /** 判断唤醒该成员的触发消息是否全部来自 `[自动归档]` 帖（用于阻断双 ACP 成员自动归档乒乓死循环）。 */
  _isTriggeredOnlyByAutoArchive(store, member, batch) {
    if (!Array.isArray(batch) || batch.length === 0) return false;
    const triggering = [];
    for (const msg of batch) {
      try {
        if (store.doesMessageTriggerMember(member, msg, true)) triggering.push(msg);
      } catch {
        // ignore malformed message
      }
    }
    if (triggering.length === 0) return false;
    return triggering.every((msg) => isAutoArchivedMessage(msg));
  }

  /** 由最后一条命中该成员门铃的消息作者充当「触发者」（自动归档的默认收件人）。 */
  _pickTriggerAuthor(store, member, batch) {
    if (!Array.isArray(batch) || batch.length === 0) return '';
    for (let index = batch.length - 1; index >= 0; index -= 1) {
      const msg = batch[index];
      try {
        if (store.doesMessageTriggerMember(member, msg, true)) return msg.agent;
      } catch {
        // ignore malformed message
      }
    }
    return batch[batch.length - 1]?.agent || '';
  }

  /** 解析可用于拉起 Stdio MCP 子进程的纯 Node 可执行文件。 */
  async _resolveNodeExecutable() {
    const configured = typeof this.config.nodeExecutable === 'string' ? this.config.nodeExecutable.trim() : '';
    if (configured) {
      let stat = null;
      try {
        stat = fs.statSync(configured);
      } catch {
        stat = null;
      }
      if (!stat) {
        throw new Error(`配置项 nodeExecutable 指向的路径不存在：${configured}`);
      }
      if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
        throw new Error(`配置项 nodeExecutable 指向的是目录而非可执行文件：${configured}`);
      }
      return configured;
    }
    if (this._cachedNodePath) {
      return this._cachedNodePath;
    }
    let subprocess = null;
    try {
      subprocess = this.ctx?.get?.('subprocess') || this.ctx?.subprocess || null;
    } catch {
      subprocess = null;
    }
    const resolved = await resolveNodeExecutable({ subprocess });
    this._cachedNodePath = resolved;
    return resolved;
  }

  /** 拉起一个 agy-acp 外部成员（不创建 DSH 原生子会话）。 */
  async _addAgyMember({
    store,
    coordinatorSessionId,
    callerName,
    spec,
    resolvedModel,
    agyPolicy,
    requestedWorkspace,
    baseCwd,
    requestedChannels,
    childDepth,
    replaceKilled = false,
  }) {
    const agySvc = this._getAgyService();
    if (!agySvc || typeof agySvc.runDirectTurn !== 'function') {
      throw new Error(
        '当前宿主未安装或未启用 dsh-agy-acp 扩展（如 @local/dsh-agy-acp），无法拉起外部 ACP 成员'
      );
    }
    const memberSessionId = `agy-${crypto.randomUUID()}`;
    const agyWorkerName = makeAgyWorkerName(spec.name, coordinatorSessionId, memberSessionId);
    let registered = null;
    try {
      const member = store.registerMember({
        name: spec.name,
        sessionId: memberSessionId,
        addedBy: callerName,
        provider: 'agy-acp',
        model: resolvedModel.model,
        modelDisplay: resolvedModel.modelDisplay,
        reasoningEffort: resolvedModel.reasoningEffort,
        workspace: requestedWorkspace,
        workspaceDir: '',
        cwd: baseCwd,
        channels: requestedChannels,
        delegationDepth: childDepth,
        agentPreset: '',
        backend: AGY_BACKEND,
        agySessionId: null,
        agyWorkerName,
        agyMode: agyPolicy.mode,
        agyFullAccess: agyPolicy.fullAccess,
        agyAccessMode: agyPolicy.accessMode,
        replaceKilled,
      });
      registered = member;
      this._memberAbort(memberSessionId);

      if (requestedWorkspace === 'share' && typeof this.config.workspacePrepare === 'function') {
        const customWs = await this.config.workspacePrepare({
          coordinatorSessionId,
          memberName: member.name,
          childSessionId: memberSessionId,
          baseCwd,
          mode: 'share',
          branchName: `swarm-${shortSha256(coordinatorSessionId, 8)}-${member.name}-${shortSha256(memberSessionId, 4)}`,
          agent: null,
          signal: this._memberAbort(memberSessionId).signal,
        });
        const wsPath = customWs?.path || customWs?.cwd || customWs?.workspaceDir || baseCwd;
        member.cwd = wsPath;
        member.workspaceDir = customWs?.workspaceDir ?? wsPath;
        store._persistState();
      }
      if (this.disposed || store.closed || member.killed) {
        throw new Error(`成员 "${member.name}" 的创建在完成前已被取消（killed / controller dispose）`);
      }

      member.state = 'working';
      const briefPost = store.postMessage(callerName, `@${member.name} ${spec.brief}`);
      member.lastReadSeq = briefPost.head;
      member.pendingWakeup = false;
      store._persistState();

      const initialBody = [
        `你的初始任务已记录在公共留言板 #${briefPost.message.seq}（由 @${callerName} 发布，当前留言板最新序号 #${briefPost.head}）：`,
        '',
        spec.brief,
        '',
        `完成后请调用 post_message 并 @${callerName} 汇报结果，然后直接结束本轮。`,
      ].join('\n');
      await this._startAgyMemberTurn(store, member, initialBody, {
        triggerAuthor: callerName,
        isInitial: true,
      });

      return {
        name: member.name,
        sessionId: member.sessionId,
        model: member.modelDisplay,
        backend: AGY_BACKEND,
        agy_mode: member.agyMode,
        agy_worker: agyWorkerName,
        workspace: member.workspace,
        cwd: member.cwd,
        brief_seq: briefPost.message.seq,
      };
    } catch (err) {
      if (registered && !registered.killed) {
        try {
          store.markMemberKilled('coordinator', registered.name);
        } catch {
          // rollback bookkeeping is best effort
        }
        this._stopAgyMember(store, registered);
      }
      this.memberAborts.delete(memberSessionId);
      throw err;
    }
  }

  /**
   * 阶段一（等待就绪）：完成桥启动、Node 解析、父权限夹逼、终态闸门与 Token 签发，
   * 任一步失败直接抛错（绝不让 _wakeMember 过早 ackWakeDelivery）；
   * 阶段二（非阻塞后台）：接受派发后立即在后台启动 _executeAgyMemberTurn。
   */
  async _startAgyMemberTurn(store, member, bodyText, { batch, triggerAuthor, isInitial = false } = {}) {
    const agySvc = this._getAgyService();
    if (!agySvc || typeof agySvc.runDirectTurn !== 'function') {
      throw new Error(
        `当前宿主未安装或未启用 dsh-agy-acp 扩展，无法唤醒外部 ACP 成员 "${member.name}"`
      );
    }
    const existingTurn = this.agyTurns.get(member.sessionId);
    if (existingTurn && !existingTurn.abortController?.signal?.aborted) {
      throw new Error(`外部 ACP 成员 "${member.name}" 上一轮仍在运行，拒绝并发重入`);
    }

    const epoch = (member.activationEpoch || 0) + 1;
    const nextCount = (member.activationCount || 0) + 1;
    const turnAbort = new AbortController();
    const memberAbortSignal = this._memberAbort(member.sessionId).signal;
    const disposeSignal = this.disposeAbortController.signal;
    const forwardAbort = (reason) => {
      if (!turnAbort.signal.aborted) {
        try {
          turnAbort.abort(reason);
        } catch {
          // ignore
        }
      }
    };
    const onMemberAbort = () => forwardAbort(memberAbortSignal.reason || 'member aborted');
    const onDisposeAbort = () => forwardAbort(disposeSignal.reason || 'controller disposed');
    if (memberAbortSignal.aborted) forwardAbort(memberAbortSignal.reason);
    else memberAbortSignal.addEventListener('abort', onMemberAbort, { once: true });
    if (disposeSignal.aborted) forwardAbort(disposeSignal.reason);
    else disposeSignal.addEventListener('abort', onDisposeAbort, { once: true });
    const detachAbortListeners = () => {
      try {
        memberAbortSignal.removeEventListener('abort', onMemberAbort);
      } catch {
        // ignore
      }
      try {
        disposeSignal.removeEventListener('abort', onDisposeAbort);
      } catch {
        // ignore
      }
    };

    const turn = {
      epoch,
      coordinatorSessionId: store.coordinatorSessionId,
      memberName: member.name,
      agyWorkerName: member.agyWorkerName,
      acpSessionId: member.agySessionId || null,
      abortController: turnAbort,
      promise: null,
    };
    this.agyTurns.set(member.sessionId, turn);

    let grant = null;
    try {
      const bridge = this._ensureMcpBridge();
      await bridge.ensureStarted();
      const nodePath = await this._resolveNodeExecutable();
      const fresh = store.closed ? null : store.getMember(member.name);
      if (
        turnAbort.signal.aborted ||
        this.disposed ||
        store.closed ||
        Boolean(store.state?.done) ||
        !fresh ||
        fresh.killed
      ) {
        throw new Error(`外部 ACP 成员 "${member.name}" 在派发前已取消或停止`);
      }
      const turnPolicy = this._resolveAgyTurnPolicy(store, fresh);
      const hadPreviousSession = Boolean(fresh.agySessionId);
      const triggeredByAutoArchive =
        isInitial !== true && this._isTriggeredOnlyByAutoArchive(store, fresh, batch);
      const authFilePath = bridge.defaultAuthFilePath(store.coordinatorSessionId, fresh.name);
      const mcpServerName = makeSwarmBridgeServerName({
        coordinatorSessionId: store.coordinatorSessionId,
        memberSessionId: fresh.sessionId,
        memberName: fresh.name,
        nodePath,
        authFilePath,
      });
      const promptText = buildAgyWorkerPromptEnvelope({
        member: fresh,
        effectiveMode: turnPolicy.mode,
        coordinatorSessionId: store.coordinatorSessionId,
        body: bodyText,
        isInitial: isInitial === true || !hadPreviousSession,
        mcpServerName,
      });

      // 全部前置准备完成：落盘 epoch / working 并签发本轮 Token，至此正式接受派发。
      store.updateMemberAgyState(fresh.sessionId, {
        activationEpoch: epoch,
        activationCount: nextCount,
        agyLive: { runId: '', phase: 'queued', pid: 0, activity: AGY_PHASE_LABELS.queued },
      });
      this._clearTurnErrorCounted(fresh.sessionId);
      store.updateMemberRuntimeState(fresh.sessionId, {
        state: 'working',
        activity: AGY_PHASE_LABELS.queued,
      });
      grant = bridge.issueTurnGrant({
        coordinatorSessionId: store.coordinatorSessionId,
        memberName: fresh.name,
        memberSessionId: fresh.sessionId,
        activationEpoch: epoch,
        authFilePath,
      });

      turn.promise = this._trackOp(
        this._executeAgyMemberTurn({
          store,
          member: fresh,
          promptText,
          triggerAuthor: triggerAuthor || '',
          epoch,
          turnSignal: turnAbort.signal,
          detachAbortListeners,
          grant,
          turnPolicy,
          nodePath,
          mcpServerName,
          hadPreviousSession,
          triggeredByAutoArchive,
        })
      ).catch(() => {});
      return { epoch };
    } catch (err) {
      try {
        grant?.revoke();
      } catch {
        // ignore
      }
      detachAbortListeners();
      const current = this.agyTurns.get(member.sessionId);
      if (current && current.epoch === epoch) this.agyTurns.delete(member.sessionId);
      throw err;
    }
  }

  /** 轮次真正开跑前的统一闸门：命中终态时中止，不调 runDirectTurn。 */
  _abortAgyTurnIfStale(store, member, epoch, turnSignal) {
    const fresh = store.closed ? null : store.getMember(member.name);
    const stale =
      Boolean(turnSignal?.aborted) ||
      this.disposed ||
      store.closed ||
      Boolean(store.state?.done) ||
      !fresh ||
      fresh.killed ||
      (fresh.activationEpoch || 0) !== epoch;
    if (!stale) return false;
    const current = this.agyTurns.get(member.sessionId);
    if (current && current.epoch === epoch) this.agyTurns.delete(member.sessionId);
    if (!this.disposed && !store.closed && fresh && !fresh.killed) {
      try {
        store.updateMemberAgyState(fresh.sessionId, { agyLive: null });
        store.updateMemberRuntimeState(fresh.sessionId, { state: 'stopped', activity: '' });
        if (store.state.done) this._maybeReleaseDoneStoreLock(store);
        else this._wakeUnblockedWaiters(store);
      } catch {
        // ignore teardown errors
      }
    }
    return true;
  }

  /** 本轮实际运行权限 = 成员持久化权限 ∩ 在线协调员父会话当前策略（只收紧不提权；查协调员抛错 fail-closed 降为 plan）。 */
  _resolveAgyTurnPolicy(store, member) {
    let coordAgent = null;
    try {
      const agentsSvc =
        typeof this.ctx?.get === 'function' ? this.ctx.get('agents') : this.ctx?.agents;
      coordAgent = agentsSvc?.get?.(store.coordinatorSessionId) || null;
    } catch {
      return {
        mode: 'plan',
        planMode: true,
        fullAccess: false,
        accessMode: 'read-only',
        live: true,
      };
    }
    if (!coordAgent) return clampAgyTurnPolicy(member, null);
    const sandboxMode = readStrictSandboxMode(this.ctx, coordAgent);
    const planMode = readCallerPlanMode(this.ctx, coordAgent);
    return clampAgyTurnPolicy(member, { sandboxMode, planMode });
  }

  /** 已就绪 agy-acp 轮次的后台执行与终态收敛。 */
  async _executeAgyMemberTurn({
    store,
    member,
    promptText,
    triggerAuthor,
    epoch,
    turnSignal,
    detachAbortListeners,
    grant,
    turnPolicy,
    nodePath,
    mcpServerName,
    hadPreviousSession,
    triggeredByAutoArchive = false,
  }) {
    // 让出到下一个宏任务，保证 _wakeMember 的 ackWakeDelivery 先于任何收尾落盘。
    await new Promise((resolve) => setImmediate(resolve));
    let result = null;
    let failure = null;
    try {
      if (this._abortAgyTurnIfStale(store, member, epoch, turnSignal)) return;
      const agySvc = this._getAgyService();
      if (!agySvc || typeof agySvc.runDirectTurn !== 'function') {
        throw new Error('dsh-agy-acp 服务不可用');
      }

      let lastLiveSignature = '';
      let lastPhase = '';
      let lastPushAt = 0;
      const onProgress = (live) => {
        if (this.disposed || store.closed) return;
        const described = describeAgyProgress(live);
        if (!described) return;
        if (
          described.phase === 'done' ||
          described.phase === 'completed' ||
          described.phase === 'cancelled' ||
          described.phase === 'error'
        ) {
          return;
        }
        const signature =
          described.phase + '|' + String(described.pid) + '|' + described.runId + '|' + described.activity;
        if (signature === lastLiveSignature) return;
        const phaseChanged = described.phase !== lastPhase;
        const now = Date.now();
        if (!phaseChanged && now - lastPushAt < AGY_PROGRESS_THROTTLE_MS) return;
        lastLiveSignature = signature;
        lastPhase = described.phase;
        lastPushAt = now;
        try {
          // 仅更新内存态并推送 Typert 快照流，绝不在高频 onProgress 里写盘 state.json。
          store.updateMemberLiveTransient(member.sessionId, {
            agyLive: described,
            activity: redactActivityText(described.activity),
          });
        } catch {
          // 阶段展示失败绝不影响本轮
        }
      };

      const fresh = store.getMember(member.name) || member;
      const effectiveAccessMode =
        turnPolicy.accessMode === 'danger-full-access' ? 'full-access' : turnPolicy.accessMode;
      const allowedWriteRoots = fresh.cwd ? [fresh.cwd] : [];
      const bridgeServerName =
        typeof mcpServerName === 'string' && SWARM_MCP_SERVER_NAME_RE.test(mcpServerName)
          ? mcpServerName
          : makeSwarmBridgeServerName({
              coordinatorSessionId: store.coordinatorSessionId,
              memberSessionId: fresh.sessionId,
              memberName: fresh.name,
              nodePath,
              authFilePath: grant.authFilePath,
            });
      const autoApproveToolNames = createSwarmBridgeToolMatcher(bridgeServerName);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (this._abortAgyTurnIfStale(store, member, epoch, turnSignal)) return;
        const currentMember = store.getMember(member.name) || fresh;
        result = null;
        failure = null;
        try {
          result = await agySvc.runDirectTurn({
            workerKey: currentMember.agyWorkerName,
            cwd: currentMember.cwd || undefined,
            modelId: currentMember.model,
            mode: turnPolicy.mode,
            accessMode: effectiveAccessMode,
            allowedWriteRoots,
            prompt: promptText,
            acpSessionId: currentMember.agySessionId || undefined,
            mcpServers: [
              {
                name: bridgeServerName,
                command: nodePath,
                args: [MCP_STDIO_ENTRY, '--auth-file', grant.authFilePath],
                env: [{ name: 'DSH_SWARM_BRIDGE_AUTH_FILE', value: grant.authFilePath }],
              },
            ],
            autoApproveToolNames,
            signal: turnSignal,
            onProgress,
          });
        } catch (err) {
          failure = err;
          if (err && err.partial && typeof err.partial === 'object') result = err.partial;
        }

        const completed =
          !failure && result && result.ok !== false && result.status === 'completed';
        if (
          completed ||
          attempt >= 1 ||
          (grant?.grantState?.postCount || 0) > 0 ||
          turnSignal?.aborted ||
          this.disposed ||
          store.closed ||
          store.state?.done ||
          !isAgyQuotaExhaustedError(failure, result)
        ) {
          break;
        }

        const liveMember = store.getMember(member.name);
        if (!liveMember || liveMember.killed || (liveMember.activationEpoch || 0) !== epoch) {
          break;
        }
        const fallbackSpec = resolveQuotaFallbackSpec(this.config, liveMember);
        if (!fallbackSpec) break;

        let resolvedFallback = null;
        try {
          resolvedFallback = this._resolveAgyModel(fallbackSpec);
        } catch {
          break;
        }
        if (
          !resolvedFallback ||
          !resolvedFallback.model ||
          resolvedFallback.model.toLowerCase() === String(liveMember.model || '').toLowerCase() ||
          !isSwarmModelAllowed(this.config, resolvedFallback)
        ) {
          break;
        }

        if (result?.tainted === true) {
          try {
            store.updateMemberAgyState(liveMember.sessionId, { agySessionId: null });
          } catch {
            // ignore
          }
        }
        const { previousModelDisplay } = store.setMemberModel(
          'coordinator',
          liveMember.name,
          resolvedFallback,
          { pendingModelSync: false, allowWorking: true }
        );
        try {
          store.postMessage(
            'coordinator',
            `[配额自动降级] ${liveMember.name} 模型 ${previousModelDisplay} 触发配额耗尽/429，已自动热切至 ${resolvedFallback.modelDisplay} 并重试本轮。`,
            { suppressDoorbells: true }
          );
        } catch {
          // 公告写盘失败不阻塞降级重试
        }
      }
    } catch (err) {
      failure = err;
      if (err && err.partial && typeof err.partial === 'object') result = err.partial;
    } finally {
      try {
        grant?.revoke();
      } catch {
        // ignore
      }
      try {
        detachAbortListeners?.();
      } catch {
        // ignore
      }
      const current = this.agyTurns.get(member.sessionId);
      if (current && current.epoch === epoch) this.agyTurns.delete(member.sessionId);
    }

    try {
      this._settleAgyTurn({
        store,
        member,
        result,
        failure,
        grant,
        triggerAuthor,
        epoch,
        hadPreviousSession,
        triggeredByAutoArchive,
      });
    } catch {
      // 收尾记账失败不得冒成未处理拒绝
    }
  }

  /** 四象限终态与未发帖纯文本兜底矩阵。 */
  _settleAgyTurn({
    store,
    member,
    result,
    failure,
    grant,
    triggerAuthor,
    epoch,
    hadPreviousSession = false,
    triggeredByAutoArchive = false,
  }) {
    if (this.disposed || store.closed) return;
    const fresh = store.getMember(member.name);
    // 先校验存活状态与激活代次，再写任何状态：彻底杜绝旧轮覆盖新轮 agySessionId 或误清 agyLive。
    if (!fresh || fresh.killed) return;
    if ((fresh.activationEpoch || 0) !== epoch) return;

    const tainted = result?.tainted === true;
    const resumeFailed =
      hadPreviousSession && (result?.resumed === false || result?.contextReset === true);
    const resumeSucceeded = !tainted && hadPreviousSession && result?.resumed === true;
    const returnedSessionId = tainted
      ? null
      : typeof result?.acpSessionId === 'string' && result.acpSessionId
        ? result.acpSessionId
        : typeof result?.agySessionId === 'string' && result.agySessionId
          ? result.agySessionId
          : '';
    const lastTurnTokens = extractAgyTurnUsage(result);
    try {
      store.updateMemberAgyState(fresh.sessionId, {
        ...(tainted ? { agySessionId: null } : returnedSessionId ? { agySessionId: returnedSessionId } : {}),
        agyLive: null,
        ...(resumeFailed
          ? { agyContextReset: true, agyNotice: AGY_RESUME_RESET_NOTICE }
          : resumeSucceeded
            ? { agyContextReset: false, agyNotice: '' }
            : {}),
        ...(lastTurnTokens
          ? { agyUsage: mergeAgyUsage(fresh.agyUsage, lastTurnTokens) }
          : {}),
      });
    } catch {
      // 账单与阶段展示失败不影响终态收敛
    }

    if (store.state.done) {
      store.updateMemberRuntimeState(fresh.sessionId, { state: 'stopped', activity: '' });
      this._maybeReleaseDoneStoreLock(store);
      return;
    }

    const postCount = grant?.grantState?.postCount || 0;
    const outputText =
      typeof result?.text === 'string'
        ? result.text
        : typeof result?.outputText === 'string'
          ? result.outputText
          : '';
    const completed =
      !failure &&
      result &&
      result.ok !== false &&
      result.status === 'completed';

    // 象限 4：失败 / 取消 —— 绝不代发残缺文本
    if (!completed) {
      const baseDetail =
        (failure ? extractErrorMessage(failure) : '') ||
        (result?.error ? String(result.error) : '') ||
        (result?.detail ? String(result.detail) : '') ||
        `agy 轮次未成功（${String(result?.status || 'unknown')}）`;
      const detail = resumeFailed ? `${AGY_RESUME_RESET_NOTICE}；${baseDetail}` : baseDetail;
      store.updateMemberRuntimeState(fresh.sessionId, {
        state: 'stopped',
        activity: '',
        lastError: redactErrorText(detail),
      });
      this._wakeUnblockedWaiters(store);
      return;
    }

    // 象限 1：已主动发帖，直接进入休眠
    if (postCount > 0) {
      store.updateMemberRuntimeState(fresh.sessionId, { lastError: '', activity: '' });
      this.handleMemberIdle(fresh.sessionId);
      return;
    }

    const trimmed = outputText.trim();
    // 象限 3：空输出异常（若有 deniedActions 则附去重脱敏摘要）
    if (!trimmed) {
      const baseEmpty = formatAgyEmptyTurnError(result);
      const detail = resumeFailed ? `${AGY_RESUME_RESET_NOTICE}；${baseEmpty}` : baseEmpty;
      store.updateMemberRuntimeState(fresh.sessionId, {
        state: 'stopped',
        activity: '',
        lastError: redactErrorText(detail),
      });
      this._wakeUnblockedWaiters(store);
      return;
    }

    // 象限 1b：显式静默休眠标记（如被误唤醒且经核对确实无需回复时仅输出 `[noop]` / `[休眠]`）
    if (isAgySilentNoopOutput(trimmed)) {
      store.updateMemberRuntimeState(fresh.sessionId, { lastError: '', activity: '' });
      this.handleMemberIdle(fresh.sessionId);
      return;
    }

    // 象限 2：漏调 post_message 的纯文本回复 → 自动归档到 #main。
    // 若本轮仅由另一条 `[自动归档]` 帖触发，则静默归档（不补 @收件人、不触发 _dispatchPostWakes），
    // 彻底阻断双 ACP 成员之间的「自动归档乒乓死循环」。
    store.updateMemberRuntimeState(fresh.sessionId, { lastError: '', activity: '' });
    let outcome = null;
    try {
      const archiveBody = resumeFailed ? `[注：${AGY_RESUME_RESET_NOTICE}]\n${trimmed}` : trimmed;
      outcome = this._autoArchiveAgyOutput(store, fresh, archiveBody, triggerAuthor, {
        suppressWake: triggeredByAutoArchive,
      });
    } catch (err) {
      store.updateMemberRuntimeState(fresh.sessionId, {
        lastError: redactErrorText(`自动归档 agy 回复失败：${extractErrorMessage(err)}`),
      });
    }
    this.handleMemberIdle(fresh.sessionId);
    if (outcome && !triggeredByAutoArchive) {
      this._dispatchPostWakes(store, outcome).catch(() => {});
    }
  }

  /**
   * 把漏调 post_message 的纯文本回复归档到 #main：
   * - `suppressWake === true`：剥离正文内全部 `@` 门铃为裸名，并显式 `suppressDoorbells: true` 写盘
   *   （保证 `board.jsonl` 持久化 `mentions: []` / `broadcast: false` / `channelMentions: []`，杜绝活跃同伴转 idle 或 prepareWait 时被残留门铃唤醒）；
   * - 首次自动归档：绝不向任何同伴 worker 补 `@${triggerAuthor}` 或保留 `@peer`（全部剥为裸名）；
   *   仅当正文非空且非 `[noop]`/纯过渡待命语句时，至多补 `@coordinator` 提醒协调员。
   */
  _autoArchiveAgyOutput(store, member, trimmed, _triggerAuthor, { suppressWake = false } = {}) {
    const membersMap = store._membersMap();
    const channelsMap = store._channelsMap();
    if (suppressWake || isAgyTransitionalAutoArchiveOutput(trimmed)) {
      const stripped = stripDoorbellsToBareNames(trimmed, membersMap, channelsMap, {
        keepCoordinator: false,
      });
      return store.postMessage(member.name, `${AGY_AUTO_ARCHIVE_TAG}\n\n${stripped}`, {
        suppressDoorbells: true,
      });
    }

    const sanitized = stripDoorbellsToBareNames(trimmed, membersMap, channelsMap, {
      keepCoordinator: true,
    });
    let mentionsCoordinator = false;
    let parseable = true;
    try {
      const bells = parseMessageDoorbells(sanitized, membersMap, channelsMap);
      mentionsCoordinator = bells.mentions.includes('coordinator');
    } catch {
      parseable = false;
    }
    if (parseable && mentionsCoordinator) {
      return store.postMessage(member.name, `${AGY_AUTO_ARCHIVE_TAG}\n${sanitized}`);
    }
    const body = parseable ? sanitized : fenceAroundText(sanitized);
    return store.postMessage(member.name, `@coordinator ${AGY_AUTO_ARCHIVE_TAG}\n\n${body}`);
  }

  /** 吊销 Token 并调用 ctx.agyAcp.stopWorker 停止外部成员轮次。 */
  _stopAgyMember(store, member) {
    if (!member || member.backend !== AGY_BACKEND) return;
    const runningTurn = this.agyTurns.get(member.sessionId);
    if (runningTurn) {
      if (runningTurn.abortController && !runningTurn.abortController.signal.aborted) {
        try {
          runningTurn.abortController.abort('agy member stopped');
        } catch {
          // ignore
        }
      }
      this.agyTurns.delete(member.sessionId);
    }
    try {
      this.mcpBridge?.revokeMemberGrants(store.coordinatorSessionId, member.name);
    } catch {
      // ignore
    }
    const agySvc = this._getAgyService();
    if (!agySvc || !member.agyWorkerName) return;
    try {
      agySvc.stopWorker?.(member.agyWorkerName, member.agySessionId || undefined);
    } catch {
      // ignore
    }
  }

  /** [done] 结项：abort 本轮信号、吊销 Token、stopWorker 并清空瞬态 agyLive。 */
  _shutdownAgyMembersForDone(store) {
    for (const member of store.state.members) {
      if (member.killed || member.backend !== AGY_BACKEND) continue;
      this._abortMember(member.sessionId, 'swarm marked [done]');
      this.memberAborts.delete(member.sessionId);
      this._stopAgyMember(store, member);
      if (member.state === 'working') {
        try {
          store.updateMemberAgyState(member.sessionId, { agyLive: null });
          store.updateMemberRuntimeState(member.sessionId, { state: 'stopped', activity: '' });
        } catch {
          // ignore
        }
      }
    }
  }

  /** swarm{action:"model"} 的 agy-acp 分支：仅允许 agy-acp ⇄ agy-acp 同后端热切。 */
  async _switchAgyMemberModel({
    store,
    callerName,
    callerAgent,
    callerRoute,
    targetName,
    targetRow,
    targetIsAgy,
    requestIsAgy,
    args,
    exec = null,
  }) {
    const requestedRaw = typeof args?.model === 'string' ? args.model.trim() : '';
    if (requestedRaw && describeModelRuleState(this.config, requestedRaw).blocked) {
      assertSwarmModelAllowed(this.config, requestedRaw);
    }
    if (!targetIsAgy && requestIsAgy) {
      if (!this._isAgyAcpAvailable()) {
        throw new Error(
          `当前宿主未安装或未启用 dsh-agy-acp 扩展（如 @local/dsh-agy-acp），无法切换到外部 ACP 模型 "${requestedRaw || 'agy-acp'}"`
        );
      }
      throw new Error(
        `成员 "${targetRow?.name || targetName}" 是 DSH 原生会话，不能切换到外部 ACP 模型（禁止 dsh ⇄ agy-acp 跨后端切换；请 kill 后重新 add）`
      );
    }
    if (targetIsAgy && !requestIsAgy) {
      throw new Error(
        `成员 "${targetRow.name}" 是外部 ACP 成员，只能切换到 agy-acp/<model>（或 agy/<model>），禁止 agy-acp ⇄ dsh 跨后端切换`
      );
    }
    const effectiveSpec =
      requestedRaw || (callerRoute?.model ? `agy-acp/${callerRoute.model}` : 'agy-acp');
    const resolvedModel = this._resolveAgyModel(effectiveSpec);
    assertSwarmModelAllowed(
      this.config,
      { ...resolvedModel, requested: requestedRaw },
      { inherited: requestedRaw === '' }
    );
    let modePatch = {};
    if (args?.agy_mode !== undefined && args.agy_mode !== null && args.agy_mode !== '') {
      const liveSandboxMode = readStrictSandboxMode(this.ctx, callerAgent);
      const effectiveSandboxMode =
        stricterSandboxMode(liveSandboxMode, exec?.securitySnapshot?.sandboxMode) || liveSandboxMode;
      const effectivePlanMode =
        readCallerPlanMode(this.ctx, callerAgent) || Boolean(exec?.securitySnapshot?.planMode);
      const policy = resolveAgyPolicy({
        sandboxMode: effectiveSandboxMode,
        planMode: effectivePlanMode,
        requestedMode: args.agy_mode,
      });
      modePatch = {
        agyMode: policy.mode,
        agyFullAccess: policy.fullAccess,
        agyAccessMode: policy.accessMode,
      };
    }
    const { member, previousModelDisplay } = store.setMemberModel(callerName, targetName, resolvedModel, {
      pendingModelSync: false,
    });
    if (Object.keys(modePatch).length > 0) {
      store.updateMemberAgyState(member.sessionId, modePatch);
    }

    if (member.name !== callerName && member.lastError) {
      await this._deliverPromptToMember(
        store,
        member,
        `[swarm] 你的运行模型已由 @${callerName} 从 ${previousModelDisplay} 切换为 ${resolvedModel.modelDisplay}，ACP 会话历史完整保留，请继续未完成的工作。`,
        store.coordinatorSessionId,
        { triggerAuthor: callerName }
      );
    }

    return {
      status: 'switched',
      name: member.name,
      backend: AGY_BACKEND,
      previous_model: previousModelDisplay,
      model: resolvedModel.modelDisplay,
      reasoning_effort: resolvedModel.reasoningEffort,
      agy_mode: member.agyMode,
      pending_model_sync: false,
    };
  }

  async executeReadBoardTool(args, exec) {
    const { store, coordinatorSessionId, callerName } = this.resolveCaller(exec, false);
    if (callerName === 'coordinator' && exec?.isAcpCoordinatorBridge !== true) {
      this._lastCoordinatorRouteEngine.set(coordinatorSessionId, 'dsh');
    }
    return store.readBoard(callerName, {
      since: args?.since,
      limit: args?.limit,
      seqs: args?.seqs,
      channel: args?.channel,
      status: args?.status,
    });
  }

  async executeSwarmWaitTool(args, exec) {
    const { store, coordinatorSessionId, callerName } = this.resolveCaller(exec, false);
    if (callerName === 'coordinator' && exec?.isAcpCoordinatorBridge !== true) {
      this._lastCoordinatorRouteEngine.set(coordinatorSessionId, 'dsh');
    }
    const outcome = store.prepareWait(callerName, {
      since: args?.since,
      mentionsOnly: args?.mentions_only,
      waitFor: args?.wait_for,
    });

    if (outcome.action === 'immediate') {
      return {
        status: 'woken_immediately',
        head: outcome.head,
        messages: outcome.messages,
        ...(outcome.stalled_members ? { stalled_members: outcome.stalled_members } : {}),
      };
    }

    if (exec?.isAcpCoordinatorBridge === true) {
      // ACP 主会话调用 swarm_wait 后本轮仍需输出收尾文本，若宿主 Agent 仍在运行则保持 working，
      // 保留 prepareWait 落盘的 waitSince/waitFor/wakeMode，待真正转 idle 时由 handleMemberIdle 落回 waiting 或补发唤醒。
      if (exec?.agent?.status === 'running') {
        store.updateMemberRuntimeState(coordinatorSessionId, { state: 'working' });
      }
      this._wakeUnblockedWaiters(store);
      return {
        status: 'parked',
        waiting: true,
        parked_for_acp: true,
        since: outcome.since,
        wake_mode: outcome.wakeMode,
        wait_for: outcome.waitFor || [],
        head: outcome.head,
        next_step:
          '等待屏障已登记。请勿再调用任何工具，直接向用户简短说明当前进度并结束本轮回复，队友完成并 @coordinator 后宿主会自动唤醒你。',
      };
    }

    if (typeof exec?.concludeTurn !== 'function') {
      throw new Error(
        '宿主未提供 exec.concludeTurn，swarm_wait 无法进入排他休眠：拒绝静默返回 waiting 的假休眠'
      );
    }
    exec.concludeTurn();
    this._wakeUnblockedWaiters(store);

    return {
      status: 'waiting',
      since: outcome.since,
      wake_mode: outcome.wakeMode,
      ...(outcome.waitFor?.length > 0 ? { wait_for: outcome.waitFor } : {}),
      head: outcome.head,
    };
  }
}

// AGY probing and stateful actions must stay behind the exclusive barrier.
function isSwarmModelsCatalogQuery(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.hasOwn(args, 'action') && args.action === 'models' &&
    (args.all === false || !('all' in args)) &&
    Object.keys(args).every(key => key === 'action' || key === 'all');
}

function createSwarmTools(controller) {
  const swarmTool = buildToolCompat({
    name: 'swarm',
    deferLoading: true,
    description:
      'Manage the Swarm of agents collaborating on a shared message board. Actions: status, models, add, model, kill, title, channel.',
    isConcurrencySafe: isSwarmModelsCatalogQuery,
    // Static legacy fallback stays exclusive; per-call hosts use the predicate above.
    executionMode: 'exclusive',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'models', 'add', 'model', 'kill', 'title', 'channel'],
        description: 'Operation: status, models, add, model, kill, title, or channel.',
      },
      name: {
        type: 'string',
        description: 'Member roster name (for add, model, kill) or base prefix when n > 1 / tasks is set.',
      },
      brief: {
        type: 'string',
        description: 'Public assignment posted as @<name> on the board when adding a worker.',
      },
      fork: {
        oneOf: [{ type: 'boolean' }, { type: 'string' }],
        description:
          'Pass true (or "coordinator") to fork conversation history from the current coordinator session.',
      },
      model: {
        type: 'string',
        description:
          'Optional model ("provider/model" or model ID) for add or model switch; omit on add to inherit the coordinator current DSH route. ' +
          'Any model configured in this DSH installation can be dispatched unless the Swarm model-dispatch settings forbid it; ' +
          'call swarm{action:"models"} to see the live catalog. ' +
          'A model disabled by those settings is rejected outright and never silently replaced.',
      },
      agy_mode: {
        type: 'string',
        enum: ['plan', 'accept-edits', 'auto', 'default'],
        description:
          'Optional session mode for members backed by an optional external ACP extension. Defaults to accept-edits under a writable parent; forced to plan when the caller is in Plan mode or a read-only sandbox (explicit write modes are rejected). ' +
          'Passing agy_mode to a native DSH member raises an error.',
      },
      workspace: {
        type: 'string',
        enum: ['inherit', 'share'],
        description: 'Workspace mode for add: inherit (default) or share (host git worktree).',
      },
      n: {
        type: 'integer',
        description: 'Number of homogeneous copies (<name>-1 .. <name>-<n>) for add.',
      },
      tasks: {
        type: 'array',
        items: { type: 'string' },
        description: 'Per-worker task shards (<name>-1 .. <name>-<k>) combined with brief for add.',
      },
      channels: {
        type: 'array',
        items: { type: 'string' },
        description: 'Initial #channels to subscribe newly added worker(s) to (main is always included).',
      },
      title: {
        type: 'string',
        description: 'Short swarm title for the UI (coordinator only, for action:"title").',
      },
      all: {
        type: 'boolean',
        description: 'List every configured model across providers (for action:"models").',
      },
      channel_action: {
        type: 'string',
        enum: ['create', 'subscribe', 'unsubscribe', 'list', 'archive'],
        description: 'Sub-action when action:"channel".',
      },
      channel: {
        type: 'string',
        description: 'Channel name (without #) when action:"channel".',
      },
      topic: {
        type: 'string',
        description: 'Optional channel topic when creating a channel.',
      },
      member: {
        type: 'string',
        description: 'Target member name for channel subscribe/unsubscribe (defaults to caller).',
      },
      wait: {
        type: 'boolean',
        description:
          'Only for action:"add": after dispatching every new member, immediately park the caller like swarm_wait (concludeTurn) so one run_code step can spawn and sleep.',
      },
      wait_for: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional member names (or group prefixes) to wait for when wait: true; stays asleep until all listed members have posted (or stopped).',
      },
      replaceKilled: {
        type: 'boolean',
        description:
          'Only for action:"add": when name collides with a previously killed (tombstoned) member, archive the killed record under <name>@killed-<ts> and register the fresh member under <name>.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const lines = [JSON.stringify(value, null, 2)];
        if (value?.status === 'added' && value?.panel_uri) {
          lines.push(
            '',
            `Swarm 侧栏链接：[打开 Swarm 面板](${value.panel_uri}) | [查看 @mention 拓扑图](${value.graph_uri})`
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta: (args, value) => ({
        action: args?.action || '',
        coordinatorSessionId: value?.coordinator_session_id || '',
        panelUri: value?.panel_uri || '',
        graphUri: value?.graph_uri || '',
        added: Array.isArray(value?.added) ? value.added.map((m) => m.name) : [],
        title: value?.title || '',
      }),
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Swarm · ${args?.action || 'action'}${args?.name ? ` (${args.name})` : ''}`,
      kind: 'other',
      content: [
        {
          type: 'text',
          text: args?.brief ? String(args.brief) : JSON.stringify(args || {}),
        },
      ],
    }),
    execute: (args, exec) => controller.executeSwarmTool(args, exec),
  });

  const postMessageTool = buildToolCompat({
    name: 'post_message',
    deferLoading: false,
    description:
      'Post a message to the shared Swarm message board. Include @<name>, @<prefix>, @#<channel>, or @all to wake sleeping recipients.',
    isConcurrencySafe: () => false,
    executionMode: 'exclusive',
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: 'Message body to post on the board.',
      },
      channel: {
        type: 'string',
        description: 'Target channel name (defaults to "main").',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => controller.executePostMessageTool(args, exec),
  });

  const readBoardTool = buildToolCompat({
    name: 'read_board',
    deferLoading: false,
    description:
      'Read messages from the shared Swarm message board (oldest first). Pass the last seq you read as `since` to read incremental updates.',
    isConcurrencySafe: () => true,
    executionMode: 'parallel',
    parameters: {
      since: {
        type: 'integer',
        description: 'Return messages with seq > since (oldest first). Omit for most recent messages.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of messages to return (default 20).',
      },
      seqs: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Return exact messages by sequence number, ignoring since and limit.',
      },
      channel: {
        type: 'string',
        description: 'Optional single channel filter.',
      },
      status: {
        type: 'boolean',
        description: 'Return full member roster and cursor status instead of messages.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: (args, exec) => controller.executeReadBoardTool(args, exec),
  });

  const swarmWaitTool = buildToolCompat({
    name: 'swarm_wait',
    deferLoading: false,
    description:
      'Sleep at zero token cost until a board message arrives after `since` matching your wake filter. Concludes your turn immediately (exclusive barrier drains parallel post_message first).',
    isConcurrencySafe: () => false,
    executionMode: 'exclusive',
    parameters: {
      since: {
        type: 'integer',
        required: true,
        description: 'Highest board sequence number you have actually read (never pass unread head).',
      },
      mentions_only: {
        type: 'boolean',
        description: 'Wake only on @your-name, @your-prefix, @#your-channel, or @all (default true). Pass false to wake on any visible channel post.',
      },
      wait_for: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional member names or group prefixes: stay asleep until ALL listed members have posted after since (or stopped), then wake with the combined batch.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => {
        if (value?.status === 'woken_immediately') {
          return [
            {
              type: 'text',
              text: `留言板在 #${args?.since} 之后已有满足条件的唤醒消息（未进入休眠）：\n${JSON.stringify(value, null, 2)}`,
            },
          ];
        }
        const waitTargets =
          Array.isArray(value?.wait_for) && value.wait_for.length > 0
            ? `，汇聚等待 [${value.wait_for.join(', ')}] 全员就绪`
            : '';
        return [
          {
            type: 'text',
            text: `已进入零消耗休眠（等待 #${value?.since} 之后的 ${value?.wake_mode === 'all' ? '任意可见消息' : '@点名或 @all 消息'}${waitTargets}）。`,
          },
        ];
      },
    },
    execute: (args, exec) => controller.executeSwarmWaitTool(args, exec),
  });

  // Discovery is scoped; execution still resolves the live Monitor again.
  const scheduleTool = buildToolCompat({
    name: 'schedule',
    deferLoading: false,
    description:
      'Schedule a Swarm monitor recurring cron job (CronExpression) or one-shot timer (DurationSeconds) that wakes this monitor session.',
    isConcurrencySafe: () => false,
    parameters: {
      CronExpression: {
        type: 'string',
        description: '5-field cron expression (e.g. "*/3 * * * *")',
      },
      DurationSeconds: {
        type: 'integer',
        description: 'Seconds to wait for a one-shot timer',
      },
      IsDaemon: {
        type: 'boolean',
        description: 'Keep firing across turns until cancelled or swarm finishes',
      },
      Prompt: {
        type: 'string',
        required: true,
        description: 'Notification prompt delivered when triggered',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, val) => [{ type: 'text', text: JSON.stringify(val) }],
    },
    execute: (args, exec) => controller.executeMonitorScheduleTool(args, exec),
  });

  const manageTaskTool = buildToolCompat({
    name: 'manage_task',
    deferLoading: false,
    description: 'List or kill active Swarm monitor scheduled tasks.',
    isConcurrencySafe: () => false,
    parameters: {
      Action: {
        type: 'string',
        required: true,
        enum: ['list', 'kill', 'status'],
        description: 'Action to perform: list, status, or kill',
      },
      TaskId: {
        type: 'string',
        description: 'TaskId returned by schedule',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, val) => [{ type: 'text', text: JSON.stringify(val) }],
    },
    execute: (args, exec) => controller.executeMonitorManageTaskTool(args, exec),
  });

  return {
    swarmTool,
    postMessageTool,
    readBoardTool,
    swarmWaitTool,
    scheduleTool,
    manageTaskTool,
  };
}

const REMOTE_METHOD_DESCRIPTOR_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

function mountSwarmRemoteService(ctx, controller) {
  const typertProto = tryRequire('@deepseek-ai/dsh-typert-protocol');

  const attachRemotePrototypeMarkers = (Proto) => {
    if (typertProto && typeof typertProto.Remote === 'function') {
      // 宿主协议的装饰器会做名称 / 上下文字段校验；版本漂移时退回手写描述符，
      // 绝不能因为一个可选元数据步骤让整个 Swarm 服务挂不上。
      try {
        let initGet;
        typertProto.Remote(Proto.getSwarmSnapshot, {
          name: 'getSwarmSnapshot',
          private: false,
          static: false,
          addInitializer(fn) {
            initGet = fn;
          },
        });
        let initWatch;
        const streamDec = typertProto.Remote({ mode: 'stream' });
        streamDec(Proto.watchSwarm, {
          name: 'watchSwarm',
          private: false,
          static: false,
          addInitializer(fn) {
            initWatch = fn;
          },
        });
        let initModels;
        typertProto.Remote(Proto.getSwarmModels, {
          name: 'getSwarmModels',
          private: false,
          static: false,
          addInitializer(fn) {
            initModels = fn;
          },
        });
        return { initGet, initWatch, initModels };
      } catch {
        // fall through to the hand-written descriptor below
      }
    }

    try {
      Object.defineProperty(Proto, REMOTE_METHOD_DESCRIPTOR_KEY, {
        configurable: true,
        value: Object.freeze({
          version: 1,
          methods: Object.freeze([
            Object.freeze({
              method: 'getSwarmSnapshot',
              invocation: Object.freeze({ kind: 'direct' }),
            }),
            Object.freeze({
              method: 'watchSwarm',
              mode: 'stream',
              invocation: Object.freeze({ kind: 'direct' }),
            }),
            Object.freeze({
              method: 'getSwarmModels',
              invocation: Object.freeze({ kind: 'direct' }),
            }),
          ]),
        }),
      });
    } catch {
      // 原型不可扩展 / 已有不可重定义描述符：服务本身依旧可用，放弃元数据声明。
    }
    return null;
  };

  if (typertProto && typeof typertProto.TypertRemoteService === 'function') {
    class SwarmRemoteService extends typertProto.TypertRemoteService {
      constructor(hostCtx) {
        super(hostCtx, SWARM_SERVICE_NAME);
      }

      async getSwarmSnapshot(request) {
        const parsed = parseSwarmRequest('getSwarmSnapshot', request);
        return controller.getSwarmSnapshot(parsed.sessionId);
      }

      async *watchSwarm(request, signal) {
        const parsed = parseSwarmRequest('watchSwarm', request);
        yield* controller.watchSwarm(parsed.sessionId, signal);
      }

      /**
       * 设置页「模型派发权限控制」的数据源：只读取宿主已发现的模型目录，零子进程启动。
       */
      async getSwarmModels(request) {
        parseSwarmModelsRequest(request);
        return parseSwarmModelsResult(await controller.listSwarmModelsResult());
      }
    }
    const initializers = attachRemotePrototypeMarkers(SwarmRemoteService.prototype);
    if (initializers) {
      const protoProxy = Object.create(SwarmRemoteService.prototype);
      initializers.initGet?.call(protoProxy);
      initializers.initWatch?.call(protoProxy);
      initializers.initModels?.call(protoProxy);
    }
    try {
      return new SwarmRemoteService(ctx);
    } catch {
      // 宿主 Cordis / Typert 契约漂移（例如 TypertRemoteService 构造签名变化）时
      // 退回插件自带实现：degrade gracefully，绝不让 apply 直接抛错。
    }
  }

  class SwarmRemoteServiceFallback {
    constructor(hostCtx) {
      this.ctx = hostCtx;
      this.name = SWARM_SERVICE_NAME;
      this.typertRemote = Object.freeze({
        service: this,
        serviceKey: SWARM_SERVICE_NAME,
        namespace: SWARM_SERVICE_NAME,
      });
      if (
        hostCtx?.root?.reflect?.props &&
        !Object.hasOwn(hostCtx.root.reflect.props, 'invocation') &&
        typeof hostCtx.root.accessor === 'function'
      ) {
        hostCtx.root.accessor('invocation', { get: () => undefined });
      }
      if (typeof hostCtx?.reflect?.provide === 'function') {
        hostCtx.reflect.provide(SWARM_SERVICE_NAME, this);
      } else if (typeof hostCtx?.provide === 'function') {
        hostCtx.provide(SWARM_SERVICE_NAME, this);
      } else if (hostCtx && typeof hostCtx === 'object') {
        hostCtx[SWARM_SERVICE_NAME] = this;
      }
    }

    async getSwarmSnapshot(request) {
      const parsed = parseSwarmRequest('getSwarmSnapshot', request);
      return controller.getSwarmSnapshot(parsed.sessionId);
    }

    async *watchSwarm(request, signal) {
      const parsed = parseSwarmRequest('watchSwarm', request);
      yield* controller.watchSwarm(parsed.sessionId, signal);
    }

    async getSwarmModels(request) {
      parseSwarmModelsRequest(request);
      return parseSwarmModelsResult(await controller.listSwarmModelsResult());
    }
  }
  attachRemotePrototypeMarkers(SwarmRemoteServiceFallback.prototype);
  return new SwarmRemoteServiceFallback(ctx);
}

function injectService(ctx, serviceName, callback) {
  if (typeof ctx?.inject === 'function') {
    ctx.inject([serviceName], (subCtx) => callback(subCtx));
  } else if (ctx && (ctx[serviceName] || ctx.get?.(serviceName))) {
    callback(ctx);
  }
}

/**
 * RC1 tools.include() accepts a live { get, getAll } source. This is the
 * pull equivalent of pipeline.AgentToolRegistry.set(agent, names): reading
 * the exact live Agent and current roster on every lookup needs no mirror,
 * initial agents.list() scan or create / restore / role change event races.
 * Only the unscoped catalog (for restrictions and ordering) sees all names.
 */
function mountSwarmTools(tools, controller) {
  const scoped = typeof tools.include === 'function';
  if (!scoped && !(typeof tools.resolve === 'function' && typeof tools.executable === 'function')) {
    throw new Error('Swarm: 宿主缺少 tools.include 或旧版工具激活接口，拒绝注册无条件工具');
  }
  let active = true;
  const unregister = [];
  const dispose = () => {
    active = false; // invalidate step snapshots even if only the tools service was replaced
    for (const off of unregister.splice(0).reverse()) off();
  };
  const bind = (definition) => ({
    ...definition,
    async execute(args, exec) {
      if (!active || controller.disposed) throw new Error('Swarm 工具已卸载');
      return definition.execute(args, exec);
    },
  });
  const defs = createSwarmTools(controller);
  const board = [defs.postMessageTool, defs.readBoardTool, defs.swarmWaitTool].map(bind);
  const monitor = [defs.scheduleTool, defs.manageTaskTool].map(bind);
  try {
    unregister.push(tools.register(bind(defs.swarmTool)));
    if (scoped) {
      const all = [...board, ...monitor];
      const names = new Set(all.map(tool => tool.name));
      const getAll = (scope) => {
        if (!active || controller.disposed) return [];
        if (scope === undefined) return all;
        const resolved = controller.resolveToolMember(scope);
        if (!resolved) return [];
        return resolved.monitor ? all : board;
      };
      unregister.push(tools.include({
        getAll,
        get: (name, scope) => names.has(name) ? getAll(scope).find(t => t.name === name) : undefined,
      }));
    } else {
      // rc5 is the only host with step activation. Never retry a failed RC1
      // include as register(tool, { when }): it silently ignores the condition.
      const boardWhen = { when: ({ agent }) => active && controller.shouldExposeBoardTools(agent) };
      const monitorWhen = { when: ({ agent }) => active && controller.isMonitorAgent(agent) };
      for (const tool of board) unregister.push(tools.register(tool, boardWhen));
      for (const tool of monitor) unregister.push(tools.register(tool, monitorWhen));
    }
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

function registerHostEventListeners(ctx, controller) {
  if (typeof ctx?.on !== 'function') return;

  // Host contract: 'agent/status' is dispatched by @deepseek-ai/dsh-scope as
  // `scopeTarget(base, agent)` bound to the listener `this`, and the payload
  // carries ONLY { status }. A plain `function` (never an arrow) is mandatory
  // so `this` is the scope carrier that `carrierKeyOf` can resolve.
  ctx.on(
    'agent/status',
    function (payload) {
      const dshScope = resolveDshScope();
      let carrierAgent = null;
      if (dshScope && typeof dshScope.carrierKeyOf === 'function') {
        try {
          carrierAgent = dshScope.carrierKeyOf(this);
        } catch {
          carrierAgent = null;
        }
      }
      const agent = payload?.agent || carrierAgent || payload;
      const sessionId = payload?.sessionId || agent?.id || agent?.session?.id;
      const status = payload?.status || agent?.status;
      if (!sessionId || !status) return;
      const resolved = controller.stores.resolveSession(sessionId);
      if (!resolved) return;
      if (status === 'running') {
        resolved.store.updateMemberRuntimeState(sessionId, { state: 'working' });
      } else if (status === 'idle') {
        // Only a real idle status means the inbox is drained; turn/end alone can
        // still have a queued next turn in the inbox.
        controller.handleMemberIdle(sessionId);
      }
    },
    { global: true }
  );

  // Host contract: 'session/event' receives (session, event). The first
  // argument is a Session, NOT an Agent.
  ctx.on(
    'session/event',
    (first, second) => {
      const session = second !== undefined ? first : first?.session;
      const event = second !== undefined ? second : first?.event;
      const sessionId = session?.id || session?.header?.id || first?.sessionId;
      if (!sessionId || !event?.type) return;
      if (event.type === 'agent/inbox/spliced') {
        controller.syncInboxSpliceForCommandInjections(sessionId, event.data);
      }
      const resolved = controller.stores.resolveSession(sessionId);
      if (!resolved) return;

      if (event.type === 'turn/start') {
        controller._clearTurnErrorCounted(sessionId);
      } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        resolved.store.updateMemberRuntimeState(sessionId, {
          state: 'working',
          activity: redactActivityText(formatToolActivity(event.data)),
        });
      } else if (event.type === 'tool/result' || event.type === 'step/end') {
        resolved.store.updateMemberRuntimeState(sessionId, {
          activity: '',
        });
      } else if (event.type === 'turn/end') {
        const reason = event.data?.reason;
        const errText =
          reason?.kind === 'error' || reason?.error
            ? extractErrorMessage(reason.error || reason.message || reason)
            : undefined;
        // Never park before judging: an error is recorded as an error first (deduped per turn).
        if (errText !== undefined) {
          const countError = controller._markTurnErrorCounted(sessionId);
          resolved.store.updateMemberRuntimeState(sessionId, {
            activity: '',
            lastError: redactErrorText(errText),
            countError,
          });
        } else {
          const isCancelled = reason?.kind === 'cancelled' || reason?.kind === 'aborted';
          resolved.store.updateMemberRuntimeState(sessionId, {
            activity: '',
            ...(isCancelled ? {} : { lastError: '' }),
          });
        }
        controller._clearTurnErrorCounted(sessionId);
        // `turn/end` alone NEVER means idle. Only park-and-replay when the real
        // live agent has no running turn and no queued inbox work, and when this
        // member is not mid wake-delivery.
        const agentsSvc = ctx?.get?.('agents') || ctx?.agents;
        const liveAgent =
          controller.liveHandles.get(sessionId)?.agent ||
          agentsSvc?.get?.(sessionId) ||
          (second !== undefined ? first?.agent : first?.agent);
        const memberRow = resolved.store.getMemberBySessionId(sessionId);
        const midDelivery = memberRow
          ? resolved.store._wakingMembers.has(memberRow.name)
          : false;
        if (!midDelivery && !hasPendingAgentWork(liveAgent)) {
          controller.handleMemberIdle(sessionId);
        }
      }
    },
    { global: true }
  );

  // agent/pre-step is a WATERFALL event: inject the /swarm coordinator skill
  // instructions as a separate `skill-invocation` context message so the user's
  // submitted prompt stays untouched in both Chat bubbles and session titles.
  ctx.on(
    'agent/pre-step',
    async function (payload, next) {
      const decision =
        typeof next === 'function'
          ? await next()
          : {
              kind: 'enter',
              messages: Array.isArray(payload?.messages) ? payload.messages : [],
            };
      try {
        if (!decision || decision.kind === 'reject') return decision;
        const dshScope = resolveDshScope();
        let carrierAgent = null;
        if (dshScope && typeof dshScope.carrierKeyOf === 'function') {
          try {
            carrierAgent = dshScope.carrierKeyOf(this);
          } catch {
            carrierAgent = null;
          }
        }
        const agent = payload?.agent || carrierAgent || null;
        const baseMessages = Array.isArray(decision.messages)
          ? decision.messages
          : Array.isArray(payload?.messages)
            ? payload.messages
            : [];
        const injection = controller.consumeCommandSkillInjectionForStep(
          agent,
          baseMessages,
          payload?.messages
        );
        if (!injection) return decision;
        return {
          ...decision,
          messages: [...baseMessages, injection],
        };
      } catch {
        // Never allow Swarm context injection to break the host pre-step waterfall
        return decision;
      }
    },
    { global: true }
  );

  // agent/request-error is a WATERFALL event: the listener must always return
  // next() so an unrelated failure can never truncate the host retry chain.
  ctx.on(
    'agent/request-error',
    async (payload, next) => {
      try {
        const agent = payload?.agent;
        const sessionId =
          payload?.sessionId || agent?.id || agent?.session?.id || agent?.session?.header?.id;
        if (sessionId) {
          const resolved = controller.stores.resolveSession(sessionId);
          if (resolved) {
            const failure = payload?.failure ?? payload?.error;
            const errMsg = extractFailureMessage(failure);
            if (errMsg) {
              const countError = controller._markTurnErrorCounted(sessionId);
              resolved.store.updateMemberRuntimeState(sessionId, {
                lastError: redactErrorText(errMsg),
                countError,
              });
            }
          }
        }
      } catch {
        // Swarm bookkeeping must never break the host waterfall
      }
      return typeof next === 'function' ? next() : undefined;
    },
    { global: true }
  );

  ctx.on('workspace/session-stop', ({ sessionId } = {}) => {
    if (!sessionId) return;
    try {
      controller.mcpBridge?.revokeMemberGrants(sessionId, 'coordinator');
    } catch {
      // ignore
    }
    const store = controller.stores.getOrLoadStore(sessionId);
    if (!store) return;
    controller._clearAllMonitorTasksForSwarm(store);
    const agentsSvc = ctx?.get?.('agents') || ctx?.agents;
    for (const member of store.state.members) {
      if (member.role === 'coordinator' || member.killed) continue;
      controller._abortMember(member.sessionId, 'workspace/session-stop');
      // 释放已触发的控制器，避免非 killed 成员在 stop 后因永久 aborted 句柄无法再次被唤醒。
      controller.memberAborts.delete(member.sessionId);
      if (member.backend === AGY_BACKEND) {
        controller._stopAgyMember(store, member);
        if (member.state === 'working') {
          try {
            store.updateMemberAgyState(member.sessionId, { agyLive: null });
            store.updateMemberRuntimeState(member.sessionId, { state: 'stopped', activity: '' });
          } catch {
            // ignore
          }
        }
        continue;
      }
      const live =
        controller.liveHandles.get(member.sessionId)?.agent || agentsSvc?.get?.(member.sessionId);
      controller._cancelAgent(live, 'workspace/session-stop');
    }
  });

  ctx.on(
    'agent/disposed',
    ({ agent } = {}) => {
      const sessionId = agent?.id || agent?.session?.id || agent?.session?.header?.id;
      if (!sessionId) return;
      controller.liveHandles.delete(sessionId);
      const resolved = controller.stores.resolveSession(sessionId);
      if (!resolved) return;
      const member = resolved.store.getMemberBySessionId(sessionId);
      if (!member || member.killed || member.role === 'coordinator') return;
      resolved.store.updateMemberRuntimeState(sessionId, { state: 'stopped', activity: '' });
    },
    { global: true }
  );
}

/**
 * 设置页保存后的热更新入口：只替换运行期字段，保留 controller 与成员状态，
 * 绝不中断正在执行的成员轮次。
 *
 * 传入的是局部补丁时（例如只改 `allowedModels`），未提到的运行期字段沿用
 * 当前值而不是回落到默认值——否则单独调整白名单会静默清空黑名单。
 */
function applyVolatileConfig(controller, rawConfig) {
  if (!controller || typeof controller.applyConfig !== 'function') return false;
  const incoming = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const merged = { ...(controller.config || {}), ...incoming };
  controller.applyConfig(normalizeSwarmConfig(merged));
  return true;
}

/**
 * 本插件在插件详情页自带内联配置面板（plugins.bundle.config, key: 'dsh-agy-swarm'），
 * 因此关闭宿主自动生成的重复配置表单。
 * 必须用 `typeof ctx.inject === 'function'` 守卫：既不污染 plugin.inject 数组，
 * 也不破坏最小 fakeCtx（无 settings 服务）的挂载单测。
 */
function mountDedicatedSettings(ctx) {
  if (typeof ctx?.inject !== 'function') return;
  try {
    ctx.inject(['settings'], (settingsCtx) => {
      const settings = settingsCtx && settingsCtx.settings;
      if (!settings || typeof settings.configure !== 'function') return;
      const configure = () => settings.configure({ auto: false }, ctx.fiber);
      if (typeof settingsCtx.effect === 'function') {
        settingsCtx.effect(configure, 'dsh-swarm: dedicated settings page');
      } else {
        configure();
      }
    });
  } catch {
    // 宿主未提供 settings 服务时保持自动表单，绝不因此中断插件挂载
  }
}

function apply(ctx, config = {}) {
  const controller = new SwarmHostController(ctx, config);
  mountDedicatedSettings(ctx);

  // 契约 0.3：Config 字段全部 .volatile()，设置页保存后由 loader 广播热更新，
  // 这里把最新值同步进运行中的 controller（不中断成员轮次）。
  if (typeof ctx?.on === 'function') {
    let lastSnapshot = JSON.stringify(normalizeSwarmConfig(config));
    ctx.on('loader/volatile-update', () => {
      let snapshot;
      try {
        snapshot = JSON.stringify(normalizeSwarmConfig(config));
      } catch {
        return;
      }
      if (snapshot === lastSnapshot) return;
      lastSnapshot = snapshot;
      applyVolatileConfig(controller, config);
    });
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => controller.dispose(), 'dsh-swarm: dispose controller');
  }

  // ONE host-level registration for the worker brief: the section resolves the
  // calling agent per turn and returns '' for every non-worker session, so the
  // roster's cwd/channels stay authoritative without per-child closures.
  injectService(ctx, 'systemPrompt', (pctx) => {
    const section = {
      name: 'dsh-swarm-worker',
      order: 850,
      text: ({ agent } = {}) => controller.getWorkerSystemPromptForAgent(agent),
    };
    if (typeof pctx.effect === 'function') {
      pctx.effect(() => {
        const dispose = pctx.systemPrompt.section(section);
        return typeof dispose === 'function' ? dispose : () => {};
      }, 'dsh-swarm: worker system prompt');
    } else {
      pctx.systemPrompt.section(section);
    }
  });

  injectService(ctx, 'tools', (tctx) => {
    const mount = () => mountSwarmTools(tctx.tools, controller);
    if (typeof tctx.effect === 'function') tctx.effect(mount, 'dsh-swarm: scoped tools');
    else mount();
  });

  injectService(ctx, 'commands', (cctx) => {
    const cmdDef = {
      name: 'swarm',
      description: '启动或查看多智能体公共留言板协作集群 (/swarm [<任务描述> | status])',
      input: {
        hint: '[<任务目标> | status]',
        attachments: true,
      },
      handler: (invocation) => {
        const agent = invocation?.agent;
        const sessionId = agent?.id || agent?.session?.id;
        if (!sessionId) {
          return { kind: 'error', text: '无法获取当前会话 Agent。' };
        }
        const rawInput = String(invocation.rawInput || '').trim();
        const lower = rawInput.toLowerCase();
        const route = readAgentModelRoute(agent);
        if (!isAgyModelRoute(route)) {
          controller._lastCoordinatorRouteEngine.set(sessionId, 'dsh');
        }
        const store = controller.stores.getOrCreateStore(sessionId);
        store.ensureCoordinator({
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort,
          cwd: readAgentCwd(cctx, agent),
          currentTurn: readAgentTurnNumber(cctx, agent),
        });

        const panelUri = buildSwarmResourceUri(sessionId);
        const graphUri = buildSwarmResourceUri(sessionId, 'graph');
        const attachments = Array.isArray(invocation.attachments) ? invocation.attachments : [];

        if (lower === 'status' && attachments.length > 0) {
          return {
            kind: 'error',
            text: '查看状态（/swarm status）不能携带附件；如需带附件发起任务，请输入 /swarm <任务描述>。',
          };
        }

        if (lower === 'status' || (rawInput === '' && attachments.length === 0)) {
          const snap = store.toSnapshot();
          const activeCount = snap.members.filter(
            (m) => m.role !== 'coordinator' && !m.killed
          ).length;
          return {
            kind: 'success',
            text: [
              `Swarm 集群已就绪（标题：${snap.title || '未命名'}，活跃 Worker：${activeCount}，留言 #${snap.head}）`,
              `右侧栏入口：${panelUri} （拓扑图：${graphUri}）`,
              rawInput === ''
                ? '用法：输入 `/swarm <你的多智能体协作任务>` 即可驱动协调员组建集群并行推进。'
                : '',
            ]
              .filter(Boolean)
              .join('\n'),
          };
        }

        // 保持用户原始输入完全不被篡改；Swarm 技能说明与面板链接通过 `agent/pre-step`
        // 作为独立的 `skill-invocation` 上下文消息注入本轮模型请求。
        const userContent = [
          ...attachments,
          ...(rawInput ? [{ type: 'text', text: rawInput }] : []),
        ];
        const userMsg = createUserMessageCompat({
          content: userContent,
          source: { kind: 'user' },
        });
        controller.queueCommandSkillInjection(userMsg.id, {
          sessionId,
          panelUri,
          graphUri,
          commandId: invocation?.commandId || '',
        });
        agent.followup(userMsg);

        return {
          kind: 'success',
          text: `已启动 /swarm 协作流程并提交任务。面板地址：${panelUri}`,
        };
      },
    };

    if (typeof cctx.effect === 'function') {
      cctx.effect(() => cctx.commands.register(cmdDef), 'dsh-swarm: /swarm command');
    } else {
      cctx.commands.register(cmdDef);
    }
  });

  // Register `swarm` and `swarm-monitor` runtime skills (hyphenated per DSH SKILL_NAME regex)
  injectService(ctx, 'skills', (sctx) => {
    const hasNativeCommands = Boolean(sctx.get?.('commands') || sctx.commands);
    const registerSkill = (def) => {
      if (typeof sctx.effect === 'function') {
        sctx.effect(() => sctx.skills.register(def), `dsh-swarm: skill ${def.name}`);
      } else {
        sctx.skills.register(def);
      }
    };

    registerSkill({
      name: 'swarm',
      description:
        '组建并协调多智能体 Swarm 协作集群：通过共享 #seq 公共留言板、@name 门铃唤醒、热分叉与隔离工作区并行完成复杂任务。',
      source: 'runtime',
      content: buildCoordinatorSkillContent({ agyAcpAvailable: controller._isAgyAcpAvailable() }),
      invocation: {
        modelInvocable: true,
        userInvocable: !hasNativeCommands,
      },
    });

    registerSkill({
      name: 'swarm-monitor',
      description:
        '仅供 Swarm 巡检守护成员 (monitor) 加载：定期检查全员停摆并精准点名唤醒破局成员。',
      source: 'runtime',
      content: MONITOR_SKILL_CONTENT,
      invocation: {
        modelInvocable: true,
        userInvocable: false,
      },
    });
  });

  injectService(ctx, 'typert', (tctx) => {
    const reg = () =>
      tctx.typert.register({
        package: SWARM_TYPERT_PACKAGE,
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: SWARM_METHODS.map((m) =>
          SWARM_REMOTE.descriptors.find((d) => d.method === m)
        ),
      });
    if (typeof tctx.effect === 'function') {
      tctx.effect(reg, 'dsh-swarm: typert host descriptors');
    } else {
      reg();
    }
  });

  injectService(ctx, 'agyAcp', (actx) => {
    const agySvc = actx?.get?.('agyAcp') || actx?.agyAcp;
    if (!agySvc || typeof agySvc.registerChatTurnProvider !== 'function') return;
    const register = () =>
      agySvc.registerChatTurnProvider('dsh-agy-swarm-coordinator', (turnContext) =>
        controller.prepareAcpCoordinatorTurn(turnContext)
      );
    if (typeof actx.effect === 'function') {
      actx.effect(register, 'dsh-swarm: acp coordinator chat turn provider');
    } else {
      register();
    }
  });

  const remoteService = mountSwarmRemoteService(ctx, controller);
  registerHostEventListeners(ctx, controller);

  return { controller, remoteService };
}

module.exports = {
  name: PLUGIN_ID,
  apply,
  Config,
  SwarmHostController,
  createSwarmTools,
  mountSwarmRemoteService,
  buildBalancedForkSeed,
  parseCronIntervalMs,
  formatToolActivity,
  hasPendingAgentWork,
  readAgentDelegationDepth,
  captureDelegatedPolicyOverrides,
  setDshScopeForTests,
  SWARM_MCP_SERVER_NAME,
  SWARM_COORD_MCP_SERVER_NAME,
  SWARM_COORD_TOOL_NAMES,
  SWARM_BRIDGE_AUTO_APPROVE_TOOLS,
  AGY_BACKEND,
  AGY_MODES,
  MCP_STDIO_ENTRY,
  AGY_PROGRESS_THROTTLE_MS,
  AGY_AUTO_ARCHIVE_TAG,
  LONG_POST_WARN_THRESHOLD,
  isAgySilentNoopOutput,
  isAgyTransitionalAutoArchiveOutput,
  isAutoArchivedMessage,
  isAgyQuotaExhaustedError,
  buildPostMessageReceiptNotes,
  normalizeQuotaFallbackModels,
  resolveQuotaFallbackSpec,
  normalizeWorkerDoneTag,
  stripDoorbellsToBareNames,
  AGY_EMPTY_TURN_MESSAGE,
  AGY_RESUME_RESET_NOTICE,
  formatAgyEmptyTurnError,
  SWARM_CONFIG_DEFAULTS,
  normalizeSwarmConfig,
  applyVolatileConfig,
  // 模型派发权限（开源默认完全放行，规则由用户在设置页决定）
  normalizeModelRuleList,
  isSwarmModelAllowed,
  assertSwarmModelAllowed,
  describeModelRuleState,
  AGY_PHASE_LABELS,
  describeAgyProgress,
  extractAgyTurnUsage,
  mergeAgyUsage,
  makeSwarmBridgeServerName,
  makeSwarmCoordServerName,
  createSwarmBridgeToolMatcher,
  createSwarmCoordToolMatcher,
  isCoordinatorRelayMessageForSession,
  isSwarmBridgeToolName,
  isAgyModelSpec,
  isAgyModelRoute,
  makeAgyWorkerName,
  resolveAgyPolicy,
  readCallerPlanMode,
  readStrictSandboxMode,
  clampAgyTurnPolicy,
  resolveNodeExecutable,
};
