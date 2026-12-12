/**
 * 可选外部 ACP 队友后端（`dsh-agy-acp`）契约与端到端离线回归套件。
 *
 * 严格按 `ctx.agyAcp` 共享契约（config / normalizeModelSpec / peekModels / listModels /
 * runDirectTurn / stopWorker）使用零外部进程的契约级替身验证：
 *   1. 软探测与未安装防呆（含显式 agy-acp/*、agy/* 简写与继承协调员默认路由）；
 *   2. 模型目录零子进程 peekModels、all:true 惰性探测与降级、getSwarmModels、白/黑名单过滤；
 *   3. 能力边界（禁 fork / share / monitor / 原生传 agy_mode）与父会话权限夹逼（含实时收紧）；
 *   4. SwarmMcpBridgeServer 五重校验、SHA-256 + timingSafeEqual、身份防伪与 Token 吊销删文件；
 *   5. mcp-stdio-entry.js 对齐 ACP 线协议（server/discover -> -32601、initialize、tools/list、
 *      tools/call、NDJSON 与 Content-Length 自适应、字符串 id 保真、环境变量授权文件读取）；
 *   6. 门铃唤醒、mcpServers 精确 schema（不含 type、env 为键值对象数组）、autoApproveToolNames、
 *      四种结局（主动发帖 / 纯文本自动归档 / 空轮次 deniedActions 脱敏 / 失败取消不代发）；
 *   7. 热切模型（仅同后端）、kill / [done] / dispose 吊销与 stopWorker、agyLive / agyUsage 与 client.js 渲染。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const diskAttachment = (value) => value.startsWith('~' + path.sep)
  ? path.join(os.homedir(), value.slice(2)) : value;

const swarm = require('../index.js');
const clientMod = require('../client.js');
const protocol = require('../src/protocol.js');
const { BoardStore } = require('../src/board-store.js');
const prompts = require('../src/prompts.js');
const { SwarmMcpBridgeServer, MAX_POSTS_PER_TURN } = require('../src/mcp-bridge-server.js');
const mcpStdio = require('../src/mcp-stdio-entry.js');

/* ------------------------------------------------------------------ */
/* 契约级 ctx.agyAcp 替身（使用中立占位模型名，零私有模型硬编码）         */
/* ------------------------------------------------------------------ */

const STUB_MODELS = Object.freeze([
  Object.freeze({ id: 'stub-alpha-high', name: 'Stub Alpha (High)' }),
  Object.freeze({ id: 'stub-beta-low', name: 'Stub Beta (Low)' }),
  Object.freeze({ id: 'stub-gamma-medium', name: 'Stub Gamma (Medium)' }),
]);

const STUB_ALIASES = Object.freeze({
  alpha: 'stub-alpha-high',
  beta: 'stub-beta-low',
  gamma: 'stub-gamma-medium',
});

class ContractAgyAcpStub {
  constructor(options = {}) {
    this.config = { defaultMode: 'default', ...options.config };
    this.models = options.models || [...STUB_MODELS];
    this.probedModels = options.probedModels || [
      ...this.models,
      { id: 'stub-delta-xhigh', name: 'Stub Delta (XHigh)' },
    ];
    this.failListModels = options.failListModels === true;
    this.peekCalls = 0;
    this.listCalls = [];
    this.turnCalls = [];
    this.stopCalls = [];
    this.turnHandler = options.turnHandler || null;
  }

  normalizeModelSpec(rawSpec) {
    const clean = String(rawSpec ?? '').trim();
    const stripped = clean.replace(/^agy-acp\//i, '').replace(/^agy\//i, '').trim();
    const lower = stripped.toLowerCase();
    if (!lower) return { ok: false, error: '缺少模型 ID' };
    const aliased = STUB_ALIASES[lower] || stripped;
    const known = [...this.models, ...this.probedModels].find(
      (m) => m.id.toLowerCase() === aliased.toLowerCase()
    );
    if (!known) {
      return {
        ok: false,
        error: `未知模型 "${stripped}"（可用：${this.models.map((m) => m.id).join(', ')}）`,
      };
    }
    return {
      ok: true,
      modelId: known.id,
      canonicalKey: `agy-acp/${known.id}`,
    };
  }

  peekModels() {
    this.peekCalls += 1;
    return this.models.map((m) => ({ id: m.id, name: m.name }));
  }

  async listModels(opts = {}) {
    this.listCalls.push(opts);
    if (this.failListModels) {
      throw new Error('acp probe failed');
    }
    const source = opts?.probe ? this.probedModels : this.models;
    return source.map((m) => ({ id: m.id, name: m.name }));
  }

  async runDirectTurn(opts) {
    this.turnCalls.push(opts);
    if (typeof this.turnHandler === 'function') {
      return this.turnHandler(opts, this);
    }
    return {
      ok: true,
      status: 'completed',
      acpSessionId: opts.acpSessionId || `acp-sess-${this.turnCalls.length}`,
      text: '',
      thinking: '',
      stopReason: 'end_turn',
      deniedActions: [],
      toolCount: 0,
      turnUsageSummary: null,
    };
  }

  stopWorker(workerKey, acpSessionId) {
    this.stopCalls.push({ workerKey, acpSessionId: acpSessionId || null });
    return { ok: true };
  }
}

/* ------------------------------------------------------------------ */
/* 通用测试辅助                                                        */
/* ------------------------------------------------------------------ */

function waitFor(predicate, { timeoutMs = 3000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const value = predicate();
        if (value) {
          resolve(value);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor timed out'));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function httpPostJson({ url, token, body, contentType = 'application/json', method = 'POST', rawPath = null }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      'Content-Type': contentType,
      'Content-Length': payload.length,
    };
    if (token !== null && token !== undefined) {
      headers.Authorization = token.startsWith('Bearer ') || token.startsWith('Basic ') ? token : `Bearer ${token}`;
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath || parsed.pathname,
        method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function createSwarmHarness({
  agyAcp = null,
  sandboxMode = 'workspace-write',
  includeSandboxPolicy = true,
  planMode = false,
  includePlanModeService = true,
  sessionProjections = null,
  coordinatorRoute = { provider: 'vendor', model: 'model-a' },
  llmProviders = ['vendor'],
  config = {},
} = {}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-agy-'));
  const state = {
    sandboxMode,
    planMode,
    createdAgents: [],
    followups: [],
  };
  const coordAgent = {
    id: 'coord-1',
    cwd: baseDir,
    session: { id: 'coord-1', header: { id: 'coord-1', cwd: baseDir } },
    model: { current: () => coordinatorRoute },
    followup(msg) {
      state.followups.push({ target: 'coord-1', msg });
    },
  };
  const agentsMap = new Map([['coord-1', coordAgent]]);
  const ctx = {
    llm: {
      async listProviders() {
        return llmProviders;
      },
      async listModels(provider) {
        if (provider === 'vendor') {
          return [
            { id: 'model-a', name: 'Model A' },
            { id: 'model-b', name: 'Model B' },
          ];
        }
        if (provider === 'agy-acp') {
          return [{ id: 'stub-alpha-high', name: 'Should Not Leak As Native' }];
        }
        return [];
      },
    },
    agents: {
      get(id) {
        return agentsMap.get(id) || null;
      },
      async create(opts) {
        state.createdAgents.push(opts);
        const childId = opts.sessionId || `child-${state.createdAgents.length}`;
        const child = {
          id: childId,
          cwd: baseDir,
          session: { id: childId, header: { id: childId, cwd: baseDir } },
          model: {
            current: () => ({ provider: 'vendor', model: 'model-a' }),
            async select() {},
          },
          followup(msg) {
            state.followups.push({ target: childId, msg });
          },
          cancel() {},
        };
        agentsMap.set(childId, child);
        return { agent: child, dispose: async () => {} };
      },
    },
    workingDirectory: {
      get(session) {
        return session?.header?.cwd || baseDir;
      },
    },
    ...(includeSandboxPolicy
      ? {
          sandboxPolicy: {
            resolve() {
              return { mode: state.sandboxMode };
            },
          },
        }
      : {}),
    ...(includePlanModeService
      ? {
          planMode: {
            get() {
              return { active: state.planMode };
            },
          },
        }
      : {}),
    ...(sessionProjections ? { sessionProjections } : {}),
    ...(agyAcp ? { agyAcp } : {}),
    get(name) {
      return this[name];
    },
  };

  const controller = new swarm.SwarmHostController(ctx, { baseDir, ...config });
  const execCoord = { agent: coordAgent };
  return {
    baseDir,
    ctx,
    controller,
    coordAgent,
    execCoord,
    state,
    async cleanup() {
      await controller.dispose();
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 1. 软探测、未安装防呆与模型目录 / 权限闸门                            */
/* ------------------------------------------------------------------ */

test('1. 未安装 dsh-agy-acp 时：严禁落入原生 Worker（显式/简写/继承默认路由均报错），models 零假条目', async () => {
  const h = createSwarmHarness({
    agyAcp: null,
    // 即使 llm.listProviders 含 agy-acp，也绝不允许暴露或落入原生 Worker
    llmProviders: ['vendor', 'agy-acp'],
  });
  try {
    const listed = await h.controller.executeSwarmTool({ action: 'models', all: true }, h.execCoord);
    assert.deepEqual(
      listed.models.map((m) => m.key),
      ['vendor/model-a', 'vendor/model-b'],
      '未装 dsh-agy-acp 时不得返回任何 agy-acp 条目'
    );

    const dir = await h.controller.listSwarmModelsResult();
    assert.ok(dir.models.every((m) => m.backend === 'dsh'));

    for (const model of ['agy-acp/stub-alpha-high', 'agy/alpha']) {
      await assert.rejects(
        () => h.controller.executeSwarmTool({ action: 'add', name: 'rev', brief: 'check', model }, h.execCoord),
        (err) => /dsh-agy-acp/.test(err.message) && /@local\/dsh-agy-acp/.test(err.message),
        '未装扩展时必须明确提示安装 @local/dsh-agy-acp'
      );
    }
    assert.equal(h.state.createdAgents.length, 0, '绝不能创建原生 DSH Worker');

    // 继承协调员默认路由为 agy-acp/* 时，省略 model 的 add 同样必须当场报错
    const inherited = createSwarmHarness({
      agyAcp: null,
      coordinatorRoute: { provider: 'agy-acp', model: 'stub-alpha-high' },
    });
    try {
      await assert.rejects(
        () => inherited.controller.executeSwarmTool({ action: 'add', name: 'rev', brief: 'check' }, inherited.execCoord),
        /dsh-agy-acp/,
        '继承 agy-acp 默认路由且未装扩展时必须报错拒绝'
      );
      assert.equal(inherited.state.createdAgents.length, 0);
    } finally {
      await inherited.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

test('2. 挂载 ctx.agyAcp 后：peekModels 零子进程、all:true 探测与失败降级、getSwarmModels 与白/黑名单过滤', async () => {
  const agyAcp = new ContractAgyAcpStub();
  const h = createSwarmHarness({
    agyAcp,
    llmProviders: ['vendor', 'agy-acp'],
    config: { blockedModels: ['agy-acp/stub-beta-low'] },
  });
  try {
    // 默认 models：只调 peekModels（零子进程），且不与 llm 中的 agy-acp 重复，并过滤黑名单
    const defModels = await h.controller.executeSwarmTool({ action: 'models' }, h.execCoord);
    assert.equal(agyAcp.listCalls.length, 0, '默认 models 必须零子进程，不得调 listModels');
    assert.ok(agyAcp.peekCalls >= 1);
    const agyKeys = defModels.models.filter((m) => m.backend === 'agy-acp').map((m) => m.key);
    assert.deepEqual(agyKeys, ['agy-acp/stub-alpha-high', 'agy-acp/stub-gamma-medium']);

    // all: true：调用 listModels({ probe: true })
    const allModels = await h.controller.executeSwarmTool({ action: 'models', all: true }, h.execCoord);
    assert.deepEqual(agyAcp.listCalls, [{ probe: true }]);
    assert.ok(
      allModels.models.some((m) => m.key === 'agy-acp/stub-delta-xhigh' && m.backend === 'agy-acp'),
      'all:true 必须并入探测结果'
    );

    // listModels 失败时降级回 peekModels
    agyAcp.failListModels = true;
    const fallbackModels = await h.controller.executeSwarmTool({ action: 'models', all: true }, h.execCoord);
    assert.ok(fallbackModels.models.some((m) => m.key === 'agy-acp/stub-alpha-high'));
    agyAcp.failListModels = false;

    // getSwarmModels（设置页数据源）：零子进程，返回 backend:'agy-acp' 全量条目并标 allowed/blocked
    const prevListCount = agyAcp.listCalls.length;
    const settingsDir = await h.controller.listSwarmModelsResult();
    assert.equal(agyAcp.listCalls.length, prevListCount, 'getSwarmModels 严禁触发 listModels 探测');
    const betaEntry = settingsDir.models.find((m) => m.key === 'agy-acp/stub-beta-low');
    assert.ok(betaEntry);
    assert.equal(betaEntry.backend, 'agy-acp');
    assert.equal(betaEntry.blocked, true);
    assert.equal(betaEntry.allowed, false);

    // agy/<alias> 归一化并受黑名单拦截
    await assert.rejects(
      () => h.controller.resolveRequestedModel('agy/beta'),
      /禁用规则/,
      'agy/beta 归一化为 agy-acp/stub-beta-low 后必须被黑名单拦下'
    );
    const resolvedAlias = await h.controller.resolveRequestedModel('agy/alpha');
    assert.equal(resolvedAlias.backend, 'agy-acp');
    assert.equal(resolvedAlias.provider, 'agy-acp');
    assert.equal(resolvedAlias.model, 'stub-alpha-high');
    assert.equal(resolvedAlias.modelDisplay, 'agy-acp/stub-alpha-high');

    // 严格白名单模式同样约束 agy-acp/*（含 agy/* 简写规则）
    swarm.applyVolatileConfig(h.controller, {
      strictAllowlist: true,
      allowedModels: ['agy/stub-alpha-high'],
      blockedModels: [],
    });
    const okAlpha = await h.controller.resolveRequestedModel('agy-acp/stub-alpha-high');
    assert.equal(okAlpha.modelDisplay, 'agy-acp/stub-alpha-high');
    await assert.rejects(
      () => h.controller.resolveRequestedModel('agy-acp/stub-gamma-medium'),
      /白名单/
    );
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 3. 能力边界与父会话权限夹逼                                          */
/* ------------------------------------------------------------------ */

test('3. 能力边界（禁 fork/share/monitor/原生 agy_mode）与父会话权限夹逼（含实时收紧）', async () => {
  const agyAcp = new ContractAgyAcpStub();
  const h = createSwarmHarness({ agyAcp, sandboxMode: 'workspace-write', planMode: false });
  try {
    // 原生 DSH 成员传 agy_mode 必须报错
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'native-w', brief: 'work', model: 'vendor/model-a', agy_mode: 'plan' },
          h.execCoord
        ),
      /agy_mode 仅对/
    );

    // 外部 ACP 成员拒绝 fork / share / monitor
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'v1', brief: 'review', model: 'agy-acp/stub-alpha-high', fork: true },
          h.execCoord
        ),
      /不支持 fork/
    );
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'v2', brief: 'review', model: 'agy-acp/stub-alpha-high', workspace: 'share' },
          h.execCoord
        ),
      /不支持 workspace:"share"/
    );
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'monitor', brief: 'watch', model: 'agy-acp/stub-alpha-high' },
          h.execCoord
        ),
      /不能担任 monitor/
    );

    // 父会话处于 Plan 模式时：显式 accept-edits / auto 越权报错；未传强制 plan
    h.state.planMode = true;
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'v3', brief: 'edit', model: 'agy-acp/stub-alpha-high', agy_mode: 'accept-edits' },
          h.execCoord
        ),
      /Plan 模式.*越权/
    );
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'v3b', brief: 'edit', model: 'agy-acp/stub-alpha-high', agy_mode: 'auto' },
          h.execCoord
        ),
      /Plan 模式.*越权/
    );

    const addedInPlan = await h.controller.executeSwarmTool(
      { action: 'add', name: 'reviewer-plan', brief: 'audit', model: 'agy-acp/stub-alpha-high' },
      h.execCoord
    );
    assert.equal(addedInPlan.added[0].agy_mode, 'plan', '父会话 Plan 模式必须强制 agy_mode=plan');
    await waitFor(() => agyAcp.turnCalls.length >= 1);
    assert.equal(agyAcp.turnCalls[0].mode, 'plan');

    // workspace-write 沙盒下禁止 agy_mode: "auto"
    h.state.planMode = false;
    h.state.sandboxMode = 'workspace-write';
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'add', name: 'builder-auto-deny', brief: 'build', model: 'agy-acp/stub-alpha-high', agy_mode: 'auto' },
          h.execCoord
        ),
      /workspace-write.*禁止.*auto/
    );

    // danger-full-access 沙盒允许 auto → 切到 workspace-write 实时夹逼为 accept-edits → 切到 read-only 实时夹逼为 plan
    h.state.sandboxMode = 'danger-full-access';
    const addedAuto = await h.controller.executeSwarmTool(
      { action: 'add', name: 'builder-auto', brief: 'build', model: 'agy-acp/stub-alpha-high', agy_mode: 'auto' },
      h.execCoord
    );
    assert.equal(addedAuto.added[0].agy_mode, 'auto');
    await waitFor(() => agyAcp.turnCalls.length >= 2);
    assert.equal(agyAcp.turnCalls[1].mode, 'auto');
    assert.equal(agyAcp.turnCalls[1].accessMode, 'full-access');
    assert.deepEqual(agyAcp.turnCalls[1].allowedWriteRoots, [h.baseDir]);

    const store = h.controller.stores.getOrLoadStore('coord-1');
    await waitFor(() => store.getMember('builder-auto').state !== 'working');
    h.state.sandboxMode = 'workspace-write';
    await h.controller.executePostMessageTool({ text: '@builder-auto 在 workspace-write 下复核' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 3);
    assert.equal(agyAcp.turnCalls[2].mode, 'accept-edits', 'workspace-write 下必须将 auto 实时夹逼为 accept-edits');
    assert.equal(agyAcp.turnCalls[2].accessMode, 'workspace-write');
    assert.match(agyAcp.turnCalls[2].prompt, /本轮模式：`accept-edits`.*收紧.*保存上限 `auto`/);

    await waitFor(() => store.getMember('builder-auto').state !== 'working');
    assert.equal(store.getMember('builder-auto').agyMode, 'auto', 'workspace-write 不应改写保存上限');
    h.state.sandboxMode = 'read-only';
    await h.controller.executePostMessageTool({ text: '@builder-auto 再检查一下' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 4);
    assert.equal(agyAcp.turnCalls[3].mode, 'plan', '父会话收紧为 read-only 后，后续轮次必须实时夹逼到 plan');
    assert.equal(agyAcp.turnCalls[3].accessMode, 'read-only');
    assert.match(agyAcp.turnCalls[3].prompt, /本轮模式：`plan`.*收紧.*保存上限 `auto`/);
    assert.match(agyAcp.turnCalls[3].prompt, /本轮 `plan` 只读边界.*不写盘/);
    await waitFor(() => store.getMember('builder-auto').state !== 'working');
    assert.equal(store.getMember('builder-auto').agyMode, 'auto', 'read-only 不应改写保存上限');
    assert.equal(store.getMember('builder-auto').agyAccessMode, 'danger-full-access', '夹逼不得覆盖持久化 agyAccessMode');
    assert.equal(store.getMember('builder-auto').agyFullAccess, true, '夹逼不得覆盖持久化 agyFullAccess');

    // 父会话重新放宽回 danger-full-access：下一轮恢复原保存上限 auto，提示词同步回到非收紧态
    h.state.sandboxMode = 'danger-full-access';
    await h.controller.executePostMessageTool({ text: '@builder-auto 权限放宽后继续' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 5);
    assert.equal(agyAcp.turnCalls[4].mode, 'auto', '父会话恢复 danger-full-access 后下轮应恢复原保存上限 auto');
    assert.equal(agyAcp.turnCalls[4].accessMode, 'full-access');
    assert.match(agyAcp.turnCalls[4].prompt, /本轮模式：`auto`；/);
    assert.doesNotMatch(agyAcp.turnCalls[4].prompt, /临时收紧/);
  } finally {
    await h.cleanup();
  }

  // 缺 sandboxPolicy 时 fail-closed 拒绝
  const noSandbox = createSwarmHarness({ agyAcp, includeSandboxPolicy: false });
  try {
    await assert.rejects(
      () =>
        noSandbox.controller.executeSwarmTool(
          { action: 'add', name: 'v-nosb', brief: 'x', model: 'agy-acp/stub-alpha-high' },
          noSandbox.execCoord
        ),
      /sandboxPolicy/
    );
  } finally {
    await noSandbox.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 4. MCP 留言板桥五重校验、身份防伪与 Token 吊销                       */
/* ------------------------------------------------------------------ */

test('4. SwarmMcpBridgeServer：五重校验、SHA-256/timingSafeEqual、身份防伪与 Token 吊销删文件', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-bridge-'));
  let fakeNow = 1_700_000_000_000;
  let disposed = false;
  const store = new BoardStore('coord-b', { baseDir });
  store.ensureCoordinator({ provider: 'vendor', model: 'model-a' });
  const member = store.registerMember({
    name: 'verifier',
    sessionId: 'agy-verifier-1',
    backend: 'agy-acp',
    agyMode: 'plan',
  });
  store.updateMemberAgyState(member.sessionId, { activationEpoch: 2 });

  const bridge = new SwarmMcpBridgeServer({
    baseDir,
    maxPostsPerTurn: 2,
    now: () => fakeNow,
    isDisposed: () => disposed,
    resolveStore: (id) => (id === 'coord-b' ? store : null),
    onReadBoard: ({ store: s, callerName, args }) => s.readBoard(callerName, args),
    onPostMessage: ({ store: s, authorName, args }) => {
      const outcome = s.postMessage(authorName, args.text, { channel: args.channel });
      return { status: 'posted', seq: outcome.message.seq, author: authorName, head: outcome.head };
    },
  });

  try {
    await bridge.ensureStarted();
    const grant = bridge.issueTurnGrant({
      coordinatorSessionId: 'coord-b',
      memberName: 'verifier',
      memberSessionId: member.sessionId,
      activationEpoch: 2,
      ttlMs: 60_000,
    });
    assert.ok(fs.existsSync(grant.authFilePath), '签发后必须原子落盘 auth 文件');
    const authPayload = JSON.parse(fs.readFileSync(grant.authFilePath, 'utf8'));
    assert.equal(authPayload.url, bridge.url);
    assert.equal(authPayload.token, grant.token);
    assert.equal(grant.token.length, 64, '32 字节随机十六进制 Token');

    // 路径 / 方法 / Content-Type / 未知工具校验
    const badPath = await httpPostJson({ url: bridge.url, rawPath: '/other', token: grant.token, body: {} });
    assert.equal(badPath.status, 404);
    const badCt = await httpPostJson({ url: bridge.url, token: grant.token, contentType: 'text/plain', body: '{}' });
    assert.equal(badCt.status, 415);
    const badTool = await httpPostJson({
      url: bridge.url,
      token: grant.token,
      body: { tool: 'delete_board', arguments: {} },
    });
    assert.equal(badTool.status, 400);
    const forbiddenCoordTool = await httpPostJson({
      url: bridge.url,
      token: grant.token,
      body: { tool: 'swarm_wait', arguments: {} },
    });
    assert.equal(forbiddenCoordTool.status, 403);

    // 校验 1：错误 Token / 无 Token -> 401
    const noAuth = await httpPostJson({ url: bridge.url, token: null, body: { tool: 'read_board', arguments: {} } });
    assert.equal(noAuth.status, 401);
    const wrongAuth = await httpPostJson({
      url: bridge.url,
      token: '0'.repeat(64),
      body: { tool: 'read_board', arguments: {} },
    });
    assert.equal(wrongAuth.status, 401);

    // 正常发帖 + 身份防伪（伪造 author/agent/caller 一律被忽略）
    const post1 = await httpPostJson({
      url: bridge.url,
      token: grant.token,
      body: {
        tool: 'post_message',
        arguments: { text: '@coordinator 核验通过 #1', author: 'coordinator', agent: 'coordinator' },
      },
    });
    assert.equal(post1.status, 200);
    assert.equal(post1.json.result.author, 'verifier', '作者身份必须强制取服务端 grant.memberName');
    assert.equal(store.messages.at(-1).agent, 'verifier');

    // 校验 5：发帖上限（maxPostsPerTurn = 2）-> 第 3 条 429
    const post2 = await httpPostJson({
      url: bridge.url,
      token: grant.token,
      body: { tool: 'post_message', arguments: { text: '@coordinator 补充 #2' } },
    });
    assert.equal(post2.status, 200);
    const post3 = await httpPostJson({
      url: bridge.url,
      token: grant.token,
      body: { tool: 'post_message', arguments: { text: '@coordinator 超限 #3' } },
    });
    assert.equal(post3.status, 429);

    // 校验 4：activationEpoch 变更 -> 409
    store.updateMemberAgyState(member.sessionId, { activationEpoch: 3 });
    const staleEpoch = await httpPostJson({
      url: bridge.url,
      token: grant.token,
      body: { tool: 'read_board', arguments: {} },
    });
    assert.equal(staleEpoch.status, 409);
    store.updateMemberAgyState(member.sessionId, { activationEpoch: 2 });

    // 校验 5b：Swarm 结项 [done] 禁止发帖 -> 409
    store.postMessage('coordinator', '[done] 全部完工');
    const grantAfterDone = bridge.issueTurnGrant({
      coordinatorSessionId: 'coord-b',
      memberName: 'verifier',
      memberSessionId: member.sessionId,
      activationEpoch: 2,
      ttlMs: 60_000,
    });
    const postWhenDone = await httpPostJson({
      url: bridge.url,
      token: grantAfterDone.token,
      body: { tool: 'post_message', arguments: { text: 'late post' } },
    });
    assert.equal(postWhenDone.status, 409);

    // 校验 3：成员被 kill -> 403
    store.markMemberKilled('coordinator', 'verifier');
    const afterKill = await httpPostJson({
      url: bridge.url,
      token: grantAfterDone.token,
      body: { tool: 'read_board', arguments: {} },
    });
    assert.equal(afterKill.status, 403);

    // 校验 2：控制器释放 -> 410
    disposed = true;
    const afterDispose = await httpPostJson({
      url: bridge.url,
      token: grantAfterDone.token,
      body: { tool: 'read_board', arguments: {} },
    });
    assert.equal(afterDispose.status, 410);
    disposed = false;

    // 校验 1b：Token 过期 -> 401 且自动吊销删文件
    fakeNow += 120_000;
    const expired = await httpPostJson({
      url: bridge.url,
      token: grantAfterDone.token,
      body: { tool: 'read_board', arguments: {} },
    });
    assert.equal(expired.status, 401);
    assert.equal(fs.existsSync(grantAfterDone.authFilePath), false, '吊销/过期后 auth 文件必须立即删除');
  } finally {
    await bridge.close();
    store.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 5. Stdio MCP 入口协议实测（NDJSON + Content-Length + server/discover）*/
/* ------------------------------------------------------------------ */

test('5. mcp-stdio-entry.js：server/discover 返回 -32601、initialize/tools/list/tools/call、双帧自适应与字符串 id 保真', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-stdio-'));
  const store = new BoardStore('coord-stdio', { baseDir });
  store.ensureCoordinator({ provider: 'vendor', model: 'model-a' });
  const member = store.registerMember({
    name: 'scout',
    sessionId: 'agy-scout-1',
    backend: 'agy-acp',
    agyMode: 'plan',
  });
  store.updateMemberAgyState(member.sessionId, { activationEpoch: 1 });
  store.postMessage('coordinator', '@scout 请查收初始消息');

  const bridge = new SwarmMcpBridgeServer({
    baseDir,
    resolveStore: () => store,
    onReadBoard: ({ store: s, callerName, args }) => s.readBoard(callerName, args),
    onPostMessage: ({ store: s, authorName, args }) => {
      const o = s.postMessage(authorName, args.text, { channel: args.channel });
      return { status: 'posted', seq: o.message.seq, head: o.head };
    },
  });

  try {
    await bridge.ensureStarted();
    const grant = bridge.issueTurnGrant({
      coordinatorSessionId: 'coord-stdio',
      memberName: 'scout',
      memberSessionId: member.sessionId,
      activationEpoch: 1,
    });

    // (A) NDJSON 模式（对齐 agy acp 真实握手顺序：server/discover -> initialize -> notifications/initialized -> tools/list -> tools/call）
    const inA = new PassThrough();
    const outA = new PassThrough();
    const responsesA = [];
    let bufA = '';
    outA.on('data', (chunk) => {
      bufA += chunk.toString('utf8');
      let nl;
      while ((nl = bufA.indexOf('\n')) >= 0) {
        const line = bufA.slice(0, nl).trim();
        bufA = bufA.slice(nl + 1);
        if (line) responsesA.push(JSON.parse(line));
      }
    });
    const sessionA = mcpStdio.createMcpStdioSession({
      readable: inA,
      writable: outA,
      authFile: grant.authFilePath,
    });

    inA.write(JSON.stringify({ jsonrpc: '2.0', id: 'disc-1', method: 'server/discover', params: {} }) + '\n');
    inA.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'acp-client', version: '1.0' } },
      }) + '\n'
    );
    inA.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    inA.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    inA.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-read',
        method: 'tools/call',
        params: { name: 'read_board', arguments: { since: 0 } },
      }) + '\n'
    );
    inA.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-post',
        method: 'tools/call',
        params: { name: 'post_message', arguments: { text: '@coordinator 已收到' } },
      }) + '\n'
    );
    inA.end();
    await sessionA.done;

    assert.equal(sessionA.framing, 'ndjson');
    const byId = new Map(responsesA.map((r) => [r.id, r]));
    assert.equal(byId.get('disc-1').error.code, -32601, 'server/discover 必须返回 -32601 优雅降级');
    assert.equal(byId.get('init-1').id, 'init-1', '字符串 id 必须原样保留');
    assert.equal(byId.get('init-1').result.protocolVersion, '2025-11-25');
    assert.equal(byId.get('init-1').result.serverInfo.name, 'dsh_swarm_bridge');
    assert.deepEqual(
      byId.get(2).result.tools.map((t) => t.name),
      ['read_board', 'post_message'],
      '仅暴露 read_board 与 post_message 两个工具'
    );
    const readPayload = JSON.parse(byId.get('call-read').result.content[0].text);
    assert.equal(readPayload.messages.length, 1);
    const postPayload = JSON.parse(byId.get('call-post').result.content[0].text);
    assert.equal(postPayload.status, 'posted');
    assert.equal(store.messages.at(-1).agent, 'scout');

    // (B) Content-Length 帧模式 + Token 吊销后自动报错
    grant.revoke();
    const inB = new PassThrough();
    const outB = new PassThrough();
    const chunksB = [];
    outB.on('data', (c) => chunksB.push(c));
    const sessionB = mcpStdio.createMcpStdioSession({
      readable: inB,
      writable: outB,
      authFile: grant.authFilePath,
    });
    const sendCl = (obj) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      inB.write(`Content-Length: ${body.length}\r\n\r\n`);
      inB.write(body);
    };
    sendCl({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_board', arguments: {} } });
    inB.end();
    await sessionB.done;
    assert.equal(sessionB.framing, 'content-length');
    const rawOutB = Buffer.concat(chunksB).toString('utf8');
    assert.ok(rawOutB.startsWith('Content-Length: '));
    const bodyB = JSON.parse(rawOutB.slice(rawOutB.indexOf('\r\n\r\n') + 4));
    assert.equal(bodyB.result.isError, true, '吊销删文件后 tools/call 必须返回 isError:true');
  } finally {
    await bridge.close();
    store.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 6. 门铃唤醒、MCP Schema、四种结局与 agyLive / agyUsage 累计           */
/* ------------------------------------------------------------------ */

test('6. 端到端门铃唤醒：严格 mcpServers schema、autoApproveToolNames、四种结局与会话续聊', async () => {
  const seenAuthFiles = [];
  const seenServerNames = [];
  let turnIndex = 0;

  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      turnIndex += 1;
      // 校验 mcpServers 严格符合 #6 实测 schema（无 type 字段，env 为 [{ name, value }] 数组）
      assert.equal(Array.isArray(opts.mcpServers), true);
      assert.equal(opts.mcpServers.length, 1);
      const srv = opts.mcpServers[0];
      assert.match(srv.name, /^dsh_swarm_bridge_[0-9a-f]{8}$/, '每个外部 ACP 成员必须使用专属随机/哈希后缀桥服务名');
      seenServerNames.push(srv.name);
      if (turnIndex >= 2) {
        assert.equal(srv.name, seenServerNames[0], '同一成员跨轮续聊必须保持同一 MCP 桥服务名，避免残留旧子进程');
      }
      assert.ok(opts.prompt.includes(srv.name), '提示词必须指引成员使用本轮专属 MCP 桥服务名');
      assert.equal(Object.prototype.hasOwnProperty.call(srv, 'type'), false, 'mcpServers 不得含 type:"stdio"');
      assert.equal(Array.isArray(srv.env), true, 'env 必须是键值对象数组');
      const authEnv = srv.env.find((item) => item.name === 'DSH_SWARM_BRIDGE_AUTH_FILE');
      assert.ok(authEnv && typeof authEnv.value === 'string' && fs.existsSync(authEnv.value));
      seenAuthFiles.push(authEnv.value);

      // 校验 autoApproveToolNames 仅放行本轮签发的 srv.name 对应工具，拒绝裸默认名与其他后缀
      assert.equal(typeof opts.autoApproveToolNames, 'function');
      assert.equal(opts.autoApproveToolNames(`mcp_${srv.name}_read_board`), true);
      assert.equal(opts.autoApproveToolNames(`mcp_${srv.name}_post_message`), true);
      assert.equal(
        opts.autoApproveToolNames('call_mcp_tool', { args: { ServerName: srv.name, ToolName: 'post_message' } }),
        true
      );
      assert.equal(opts.autoApproveToolNames('mcp_dsh_swarm_bridge_read_board'), false, '不得放行未绑定本轮服务名的裸默认名');
      assert.equal(opts.autoApproveToolNames(`mcp_${srv.name}_18461a6e_read_board`), false, '不得放行追加伪造后缀的工具名');
      assert.equal(opts.autoApproveToolNames('run_command'), false);
      assert.equal(opts.autoApproveToolNames('mcp_other_server_tool'), false);

      // 推送 onProgress（含敏感文本验证脱敏）
      opts.onProgress?.({
        runId: `run-${turnIndex}`,
        phase: 'thinking',
        pid: 4321,
        activity: 'inspect Authorization: Bearer secret1234567890',
      });

      if (turnIndex === 1) {
        // 象限 1：主动通过真实 HTTP 桥发帖
        const auth = JSON.parse(fs.readFileSync(authEnv.value, 'utf8'));
        const res = await httpPostJson({
          url: auth.url,
          token: auth.token,
          body: { tool: 'post_message', arguments: { text: '@coordinator 第一轮核验通过' } },
        });
        assert.equal(res.status, 200);
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-sess-persist-1',
          text: 'internal summary',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 1,
          turnUsageSummary: {
            inputTokens: 1000,
            cacheReadTokens: 3000,
            outputTokens: 500,
            reasoningTokens: 200,
            totalTokens: 4500,
          },
        };
      }

      if (turnIndex === 2) {
        // 象限 2：漏调 post_message 的纯文本完成 → 自动补 @触发者 归档到 #main，且应携带上次 acpSessionId 续聊
        assert.equal(opts.acpSessionId, 'acp-sess-persist-1', '第二轮必须复用上一轮 acpSessionId 续聊');
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-sess-persist-1',
          text: '第二轮纯文本结论（忘记调 post_message）',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 0,
          turnUsageSummary: {
            inputTokens: 500,
            cacheReadTokens: 1500,
            outputTokens: 300,
            reasoningTokens: 100,
            totalTokens: 2300,
          },
        };
      }

      if (turnIndex === 3) {
        // 象限 3：空输出 + deniedActions（含敏感凭据，必须脱敏写入 lastError）
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-sess-persist-1',
          text: '   ',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [
            { name: 'run_command', reason: 'denied in plan mode: Authorization: Bearer topsecret987654321' },
            { name: 'run_command', reason: 'denied in plan mode: Authorization: Bearer topsecret987654321' },
          ],
          toolCount: 0,
          turnUsageSummary: null,
        };
      }

      // 象限 4：失败/取消，带半截文本 → 绝不代发！
      return {
        ok: false,
        status: 'failed',
        acpSessionId: 'acp-sess-persist-1',
        text: 'half-baked output that must NOT be posted',
        thinking: '',
        stopReason: 'error',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
        error: 'transport error token=sk-live-abcdef1234567890',
      };
    },
  });

  const h = createSwarmHarness({ agyAcp });
  try {
    // 轮次 1（象限 1：主动发帖）
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'verifier', brief: '审查 PR', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = h.controller.stores.getOrLoadStore('coord-1');
    await waitFor(() => store.getMember('verifier').state === 'waiting');
    assert.equal(fs.existsSync(seenAuthFiles[0]), false, '轮次结束必须吊销并删除 auth 文件');
    assert.equal(store.getMember('verifier').agyLive, null, '轮次结束必须清空瞬态 agyLive');
    assert.equal(store.getMember('verifier').agySessionId, 'acp-sess-persist-1');
    assert.equal(store.getMember('verifier').agyUsage.turns, 1);
    assert.equal(store.getMember('verifier').agyUsage.totalInput, 4000, 'totalInput = inputTokens + cacheReadTokens');
    assert.equal(store.getMember('verifier').agyUsage.cacheRead, 3000);
    assert.equal(store.getMember('verifier').agyUsage.cacheHitRate, 0.75);
    assert.equal(store.getMember('verifier').agyUsage.totalOutput, 500);
    assert.equal(store.getMember('verifier').agyUsage.thinking, 200);
    assert.ok(store.messages.some((m) => m.agent === 'verifier' && m.text.includes('第一轮核验通过')));

    // 轮次 2（象限 2：纯文本自动归档 + 累计 usage）
    await h.controller.executePostMessageTool({ text: '@verifier 再复核一下边界' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 2 && store.getMember('verifier').state === 'waiting');
    const archived = store.messages.find(
      (m) => m.agent === 'verifier' && m.text.includes(swarm.AGY_AUTO_ARCHIVE_TAG)
    );
    assert.ok(archived, '漏调 post_message 的纯文本必须自动归档');
    assert.ok(archived.text.includes('@coordinator'), '归档必须自动补 @触发者');
    assert.equal(store.getMember('verifier').agyUsage.turns, 2);
    assert.equal(store.getMember('verifier').agyUsage.totalInput, 6000);
    assert.equal(store.getMember('verifier').agyUsage.cacheRead, 4500);

    // 轮次 3（象限 3：空输出 + deniedActions 脱敏写入 lastError）
    await h.controller.executePostMessageTool({ text: '@verifier 跑个命令看看' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 3 && store.getMember('verifier').state === 'stopped');
    const err3 = store.getMember('verifier').lastError;
    assert.ok(err3.includes('run_command'), 'lastError 必须记录被拒工具名');
    assert.ok(err3.includes('2 次'), '重复拒绝必须去重并标注总次数');
    assert.ok(!err3.includes('topsecret987654321'), 'deniedActions 原因必须经 redactSensitiveText 脱敏');
    assert.ok(err3.includes('[REDACTED]'));

    // 轮次 4（象限 4：失败/取消绝不代发半截文本）
    const msgCountBeforeFail = store.messages.length;
    await h.controller.executePostMessageTool({ text: '@verifier 再试一次' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 4 && store.getMember('verifier').state === 'stopped');
    assert.equal(
      store.messages.filter((m) => m.text.includes('half-baked output')).length,
      0,
      '失败轮次绝不能代发半截文本'
    );
    assert.equal(store.messages.length, msgCountBeforeFail + 1, '除了 coordinator 的唤醒帖，不应多出任何代发帖');
    const err4 = store.getMember('verifier').lastError;
    assert.ok(!err4.includes('sk-live-abcdef1234567890'), 'lastError 必须脱敏');
    assert.ok(err4.includes('[REDACTED]'));
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 7. 热切模型、kill / [done] / dispose 清理与 client.js 面板渲染        */
/* ------------------------------------------------------------------ */

test('7. 热切模型、kill / [done] / dispose 完整吊销 Token 与 stopWorker，以及 client.js 渲染适配', async () => {
  let releasePendingTurn = null;
  let capturedAuthFile = '';
  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      capturedAuthFile = opts.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
      opts.onProgress?.({ runId: 'run-live', phase: 'tool', pid: 9999, activity: 'read_file' });
      await new Promise((resolve) => {
        releasePendingTurn = resolve;
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        ok: false,
        status: 'cancelled',
        acpSessionId: 'acp-sess-kill',
        text: '',
        thinking: '',
        stopReason: 'cancelled',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });

  const h = createSwarmHarness({ agyAcp });
  try {
    // 拉起一个原生 DSH 成员与一个 agy-acp 成员
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'native-dev', brief: 'dev', model: 'vendor/model-a' },
      h.execCoord
    );
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-rev', brief: 'review', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = h.controller.stores.getOrLoadStore('coord-1');
    await waitFor(() => agyAcp.turnCalls.length === 1 && capturedAuthFile && fs.existsSync(capturedAuthFile));

    // 校验实时 agyLive 快照
    const liveSnap = h.controller.getSwarmSnapshot('coord-1');
    const liveMember = liveSnap.members.find((m) => m.name === 'acp-rev');
    assert.equal(liveMember.backend, 'agy-acp');
    assert.equal(liveMember.agyMode, 'plan');
    assert.equal(liveMember.agyLive.phase, 'tool');
    assert.equal(liveMember.agyLive.pid, 9999);

    // 将 native-dev 置为 waiting 休眠后测试跨后端热切拒绝（原生成员 -> agy-acp）
    h.controller.handleMemberIdle(store.getMember('native-dev').sessionId);
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'model', name: 'native-dev', model: 'agy-acp/stub-beta-low' },
          h.execCoord
        ),
      /跨后端切换/
    );

    // kill 立即吊销 Token 删文件、调用 stopWorker 并清空 agyLive
    await h.controller.executeSwarmTool({ action: 'kill', name: 'acp-rev' }, h.execCoord);
    assert.equal(fs.existsSync(capturedAuthFile), false, 'kill 后 auth 文件必须立即删除');
    assert.ok(agyAcp.stopCalls.length >= 1, 'kill 必须调用 ctx.agyAcp.stopWorker');
    assert.equal(store.getMember('acp-rev').agyLive, null, 'kill 后瞬态 agyLive 必须清空');

    // 再起一个外部成员，先放行让其进入 waiting，测试同后端热切与反向跨后端拒绝，随后再唤醒并测试 [done] 结项清理
    capturedAuthFile = '';
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-done', brief: 'check', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    await waitFor(() => agyAcp.turnCalls.length === 2 && capturedAuthFile && fs.existsSync(capturedAuthFile));
    // 让本轮先结束进入 stopped（或 waiting）后测试热切
    releasePendingTurn?.();
    await waitFor(() => store.getMember('acp-done').state !== 'working');
    await assert.rejects(
      () =>
        h.controller.executeSwarmTool(
          { action: 'model', name: 'acp-done', model: 'vendor/model-b' },
          h.execCoord
        ),
      /跨后端切换/
    );
    const switched = await h.controller.executeSwarmTool(
      { action: 'model', name: 'acp-done', model: 'agy/beta' },
      h.execCoord
    );
    assert.equal(switched.status, 'switched');
    assert.equal(switched.backend, 'agy-acp');
    assert.equal(switched.model, 'agy-acp/stub-beta-low');

    // 因为上一轮是 cancelled (有 lastError)，热切后自动重新拉起一轮；等待新轮次启动后执行 [done] 结项清理
    await waitFor(() => agyAcp.turnCalls.length === 3 && capturedAuthFile && fs.existsSync(capturedAuthFile));
    const stopCountBeforeDone = agyAcp.stopCalls.length;
    await h.controller.executePostMessageTool({ text: '[done] 结项收工' }, h.execCoord);
    assert.equal(fs.existsSync(capturedAuthFile), false, '[done] 结项必须吊销并删除 auth 文件');
    assert.ok(agyAcp.stopCalls.length > stopCountBeforeDone, '[done] 结项必须调用 stopWorker');
    assert.equal(store.getMember('acp-done').agyLive, null);
    releasePendingTurn?.();
  } finally {
    await h.cleanup();
  }

  // client.js 渲染与交互验证：openMemberSession 拦截外部成员、openMemberAcpMonitor 打开右侧栏、MembersView 渲染 agyLive/agyUsage
  const opened = [];
  const mockCtx = {
    uiWorkspace: {
      openSession(arg) {
        opened.push(['session', arg]);
      },
    },
    sidebarRight: {
      openResource(addr, opts) {
        opened.push(['resource', addr, opts]);
      },
    },
    slots: { inject: (_n, cb) => cb(), register: () => () => {} },
    resources: { register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    configForms: { whileServed: () => () => {}, get: () => ({ getSnapshot: () => ({ status: 'ready', value: {} }), subscribe: () => () => {} }) },
    locale: { register: () => () => {}, bind: () => (k) => k },
    effect: (fn) => {
      const off = fn();
      return () => typeof off === 'function' && off();
    },
    get(name) {
      return this[name];
    },
  };
  const snap = protocol.normalizeSwarmSnapshot({
    hasSwarm: true,
    coordinatorSessionId: 'coord-ui',
    title: 'UI Test',
    head: 2,
    members: [
      {
        name: 'acp-ui',
        sessionId: 'agy-ui-1',
        backend: 'agy-acp',
        agyWorkerName: 'acp-ui-deadbeef',
        provider: 'agy-acp',
        model: 'stub-alpha-high',
        modelDisplay: 'agy-acp/stub-alpha-high',
        agyMode: 'plan',
        agyContextReset: true,
        agyNotice: swarm.AGY_RESUME_RESET_NOTICE,
        state: 'working',
        agyLive: { runId: 'r-ui', phase: 'tool', pid: 7788, activity: 'read_file' },
        agyUsage: {
          turns: 2,
          stepCount: 4,
          totalInput: 4000,
          cacheRead: 3000,
          totalOutput: 600,
          thinking: 120,
          cacheHitRate: 0.75,
        },
      },
    ],
    messages: [],
  });
  const extMember = snap.members[0];
  assert.equal(extMember.agyWorkerName, 'acp-ui-deadbeef', '快照必须透传 agyWorkerName');
  const openRes = clientMod.openMemberSession(mockCtx, snap, extMember);
  assert.equal(openRes.ok, false);
  assert.equal(openRes.reason, 'external-agy');
  const monRes = clientMod.openMemberAcpMonitor(mockCtx, snap, extMember);
  assert.equal(monRes.ok, true);
  assert.equal(
    monRes.address,
    'dsh-resource://agy-acp/acp-ui-deadbeef',
    'ACP 监控链接必须按 member.agyWorkerName 对齐 runDirectTurn 快照，绝不能指向 coordinatorSessionId'
  );
  assert.equal(opened[0][0], 'resource');
  assert.equal(opened[0][1], 'dsh-resource://agy-acp/acp-ui-deadbeef');

  // 使用纯 React mock 渲染 SwarmPaneBody（members tab）验证 agyLive/agyUsage/agyContextReset DOM 节点
  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    useSyncExternalStore: (_sub, get) => get(),
  };
  let capturedPaneBody = null;
  mockCtx.slots.register = (spec, comp) => {
    if (spec.name === 'sidebar.right.pane.tab') capturedPaneBody = comp;
    return () => {};
  };
  const plugin = new clientMod.SwarmClientPlugin(mockCtx, { React: mockReact });
  try {
    assert.ok(capturedPaneBody, '必须注册 sidebar.right.pane.tab');
    const renderTree = (node) => {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') return renderTree(node.type(node.props));
      return {
        ...node,
        children: (node.children || []).flat(Infinity).map(renderTree),
      };
    };
    const flatten = (node, out = []) => {
      if (!node || typeof node !== 'object') return out;
      out.push(node);
      for (const c of node.children || []) flatten(c, out);
      return out;
    };
    const root = renderTree(
      capturedPaneBody({
        tab: {
          contentId: 'dsh-resource://swarm/coord-ui?tab=members',
          navigation: { params: { tab: 'members' } },
        },
        useResource: () => ({ status: 'live', value: snap }),
      })
    );
    const nodes = flatten(root);
    assert.ok(nodes.some((n) => n.props?.['data-swarm-backend'] === 'agy-acp'));
    assert.ok(nodes.some((n) => n.props?.['data-agy-phase'] === 'tool'));
    assert.ok(nodes.some((n) => n.props?.['data-role'] === 'agy-tokens' && String(n.children).includes('4.0K')));
    assert.ok(nodes.some((n) => n.props?.['data-role'] === 'agy-cache' && String(n.children).includes('75%')));
    assert.ok(
      nodes.some(
        (n) =>
          n.props?.['data-role'] === 'agy-context-reset' &&
          String(n.children).includes('ACP 历史会话未能恢复')
      ),
      '成员卡片必须渲染上下文重置提示'
    );
    assert.ok(nodes.some((n) => n.props?.['data-action'] === 'open-acp-monitor'));
  } finally {
    await plugin.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* 8. onProgress 高频回调零写盘风暴 + phase 立即推送 + ≥500ms 节流       */
/* ------------------------------------------------------------------ */

test('8. onProgress 高频思考/工具 chunk 零写盘风暴（不调 _persistState），phase 切换即时推流', async () => {
  let persistDuringProgress = 0;
  let notifyDuringProgress = 0;
  let counting = false;
  let releaseTurn = null;
  let progressReady = null;
  const progressDone = new Promise((resolve) => {
    progressReady = resolve;
  });

  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      counting = true;
      // 模拟 100 次高频 thinking chunk（<500ms 窗口内）
      for (let i = 0; i < 100; i += 1) {
        opts.onProgress?.({ runId: 'r-storm', phase: 'thinking', pid: 101, activity: `thought-${i}` });
      }
      // 切换到 tool phase：必须立即推送一次内存流
      for (let i = 0; i < 50; i += 1) {
        opts.onProgress?.({ runId: 'r-storm', phase: 'tool', pid: 101, activity: `tool-${i}` });
      }
      // 切换到 responding phase：立即推送一次内存流
      opts.onProgress?.({ runId: 'r-storm', phase: 'responding', pid: 101, activity: 'writing' });
      // 终态前导事件不触发额外推流
      opts.onProgress?.({ runId: 'r-storm', phase: 'completed', pid: 101, activity: 'done' });
      counting = false;
      progressReady();
      await new Promise((resolve) => {
        releaseTurn = resolve;
      });
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-sess-storm',
        resumed: false,
        text: 'storm test finished',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 1,
        turnUsageSummary: null,
      };
    },
  });

  const h = createSwarmHarness({ agyAcp });
  try {
    const store = h.controller.stores.getOrCreateStore('coord-1');
    const origPersist = store._persistState.bind(store);
    store._persistState = (...args) => {
      if (counting) persistDuringProgress += 1;
      return origPersist(...args);
    };
    const unsub = store.subscribe(() => {
      if (counting) notifyDuringProgress += 1;
    });

    await h.controller.executeSwarmTool(
      { action: 'add', name: 'thinker', brief: 'think deeply', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    await progressDone;

    assert.equal(persistDuringProgress, 0, '150+ 次高频 onProgress 期间绝不能调用 _persistState 写盘 state.json');
    assert.equal(notifyDuringProgress, 3, '三次 phase 切换（thinking -> tool -> responding）各自即时推流一次，同 phase 内严格节流');
    const midSnap = h.controller.getSwarmSnapshot('coord-1');
    const midMember = midSnap.members.find((m) => m.name === 'thinker');
    assert.equal(midMember.agyLive.phase, 'responding', '内存态快照必须实时反映最新 phase');

    unsub();
    releaseTurn();
    await waitFor(() => store.getMember('thinker').state === 'waiting');
    assert.equal(store.getMember('thinker').agyLive, null, '终态结算后清空 agyLive');
    // 首次建会话（原本无 acpSessionId）时 resumed:false 不应误报“历史会话未能恢复”
    assert.equal(store.getMember('thinker').agyContextReset, false);
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 9. Resume 失败提示（原本有 acpSessionId 但 resumed:false）             */
/* ------------------------------------------------------------------ */

test('9. Resume 失败提示：原本有 acpSessionId 但 resumed:false 时写入可见提示，下次 resumed:true 自动清除', async () => {
  let turn = 0;
  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-sess-old',
          resumed: false,
          text: '首轮完成',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 0,
          turnUsageSummary: null,
        };
      }
      if (turn === 2) {
        assert.equal(opts.acpSessionId, 'acp-sess-old');
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-sess-new',
          resumed: false,
          contextReset: true,
          text: '新会话完成第二轮',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 0,
          turnUsageSummary: null,
        };
      }
      assert.equal(opts.acpSessionId, 'acp-sess-new');
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-sess-new',
        resumed: true,
        text: '续聊成功第三轮',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });

  const h = createSwarmHarness({ agyAcp });
  try {
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'rev-resume', brief: 'first', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = h.controller.stores.getOrLoadStore('coord-1');
    await waitFor(() => turn >= 1 && store.getMember('rev-resume').state === 'waiting');
    assert.equal(store.getMember('rev-resume').agySessionId, 'acp-sess-old');
    assert.equal(store.getMember('rev-resume').agyContextReset, false, '首轮新建会话不触发重置提示');

    // 第二轮：携带 acp-sess-old，返回 resumed: false → 必须清晰提示
    await h.controller.executePostMessageTool({ text: '@rev-resume 第二轮' }, h.execCoord);
    await waitFor(() => turn >= 2 && store.getMember('rev-resume').state === 'waiting');
    assert.equal(store.getMember('rev-resume').agySessionId, 'acp-sess-new');
    assert.equal(store.getMember('rev-resume').agyContextReset, true);
    assert.equal(store.getMember('rev-resume').agyNotice, swarm.AGY_RESUME_RESET_NOTICE);

    const statusOut = store.readBoard('coordinator', { status: true });
    const statusRow = statusOut.members.find((m) => m.name === 'rev-resume');
    assert.equal(statusRow.context_reset, true);
    assert.equal(statusRow.notice, swarm.AGY_RESUME_RESET_NOTICE);
    assert.ok(statusRow.agy_worker && statusRow.agy_worker.startsWith('rev-resume-'));

    const snap = h.controller.getSwarmSnapshot('coord-1');
    const snapMember = snap.members.find((m) => m.name === 'rev-resume');
    assert.equal(snapMember.agyContextReset, true);
    assert.equal(snapMember.agyNotice, swarm.AGY_RESUME_RESET_NOTICE);

    const archiveMsg = store.messages.find((m) => m.agent === 'rev-resume' && m.text.includes('新会话完成第二轮'));
    assert.ok(archiveMsg && archiveMsg.text.includes(swarm.AGY_RESUME_RESET_NOTICE));

    // 第三轮：携带 acp-sess-new，返回 resumed: true → 自动清除重置提示
    await h.controller.executePostMessageTool({ text: '@rev-resume 第三轮' }, h.execCoord);
    await waitFor(() => turn >= 3 && store.getMember('rev-resume').state === 'waiting');
    assert.equal(store.getMember('rev-resume').agyContextReset, false);
    assert.equal(store.getMember('rev-resume').agyNotice, '');
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 10. Astra 加固：Plan fail-closed、精确桥工具名、cacheWriteTokens、/swarm 拦截 */
/* ------------------------------------------------------------------ */

test('10. Plan 严格 fail-closed、精确桥工具名、cacheWriteTokens 计入、/swarm 拦截 AGY 协调员与无 workerKey 禁跳监控', async () => {
  // (A) readCallerPlanMode 严格 fail-closed：服务缺失 / 获取抛错 / 方法抛错 / 未知返回形状全部判 true
  assert.equal(swarm.readCallerPlanMode({}, {}), true, '缺少 planMode 服务必须 fail-closed 返回 true');
  assert.equal(
    swarm.readCallerPlanMode({ get() { throw new Error('boom'); } }, {}),
    true,
    'ctx.get 抛错必须 fail-closed 返回 true'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { unknownKey: 123 }; } } }, {}),
    true,
    '返回不可识别对象形状必须 fail-closed 返回 true'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return null; } } }, {}),
    true,
    '返回 null 必须 fail-closed 返回 true'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { active: false }; } } }, {}),
    false,
    '明确返回 { active: false } 才判非 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return false; } } }, {}),
    false,
    '明确返回 boolean false 才判非 Plan'
  );

  // (B) 精确桥工具名（禁止宽泛前缀放行）
  assert.equal(swarm.isSwarmBridgeToolName('mcp_dsh_swarm_bridge_read_board'), true);
  assert.equal(swarm.isSwarmBridgeToolName('mcp_dsh_swarm_bridge_post_message'), true);
  assert.equal(swarm.isSwarmBridgeToolName('mcp_dsh_swarm_bridge_evil'), false, '严禁宽泛前缀放行');
  assert.equal(swarm.isSwarmBridgeToolName('mcp_dsh_swarm_bridge_'), false);

  // (C) normalizeAgyTurnTokens / mergeAgyUsage 保留并计入 cacheWriteTokens
  const turnTokens = protocol.normalizeAgyTurnTokens({
    inputTokens: 1000,
    cacheReadTokens: 2000,
    cacheWriteTokens: 500,
    outputTokens: 300,
    reasoningTokens: 100,
  });
  assert.equal(turnTokens.totalInput, 3500, 'totalInput = inputTokens + cacheReadTokens + cacheWriteTokens');
  assert.equal(turnTokens.cacheRead, 2000);
  assert.equal(turnTokens.cacheWrite, 500);
  const merged = swarm.mergeAgyUsage(null, turnTokens);
  assert.equal(merged.cacheWrite, 500);
  assert.equal(merged.totalInput, 3500);

  // (D) /swarm 命令现已允许 agy-acp 主聊天会话直接作为 Swarm 协调员并入队任务
  const registeredCommands = [];
  const followups = [];
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-cmd-guard-'));
  try {
    const fakeCtx = {
      commands: {
        register(def) {
          registeredCommands.push(def);
          return () => {};
        },
      },
      get(name) {
        return this[name];
      },
    };
    const { controller } = swarm.apply(fakeCtx, { baseDir });
    try {
      const cmd = registeredCommands.find((c) => c.name === 'swarm');
      assert.ok(cmd);
      const agyCoordAgent = {
        id: 'sess-agy-main',
        session: { id: 'sess-agy-main', header: { id: 'sess-agy-main', cwd: baseDir } },
        model: { current: () => ({ provider: 'agy-acp', model: 'stub-alpha-high' }) },
        followup(msg) {
          followups.push(msg);
        },
      };
      const res = cmd.handler({ agent: agyCoordAgent, rawInput: '帮我拉集群写代码', attachments: [] });
      assert.equal(res.kind, 'success');
      assert.equal(followups.length, 1, 'ACP 主会话执行 /swarm 必须正常入队用户任务');
      assert.equal(controller.pendingCommandInjections.has(followups[0].id), true);
    } finally {
      await controller.dispose();
    }
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }

  // (E) client.js：无 agyWorkerName 时 openMemberAcpMonitor 绝不回退 coordinator/global
  const opened = [];
  const resNoKey = clientMod.openMemberAcpMonitor(
    { sidebarRight: { openResource: (...a) => opened.push(a) }, get(k) { return this[k]; } },
    { coordinatorSessionId: 'coord-x' },
    { name: 'acp-nokey', backend: 'agy-acp', sessionId: 'agy-1', agyWorkerName: '' }
  );
  assert.equal(resNoKey.ok, false);
  assert.equal(opened.length, 0, '缺少 agyWorkerName 时绝不打开 coordinator/global 监控页');
});

/* ------------------------------------------------------------------ */
/* 11. Astra 加固：stop 后可再次唤醒、派发前失败不提前 ack、桥并发上限 429 */
/* ------------------------------------------------------------------ */

test('11. workspace/session-stop 后可再次唤醒、派发前失败不提前 ack 且脱敏、桥在途并发上限 429', async () => {
  let turnNum = 0;
  let releaseFirst = null;
  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      turnNum += 1;
      if (turnNum === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          ok: false,
          status: 'cancelled',
          acpSessionId: 'acp-stop-1',
          text: '',
          thinking: '',
          stopReason: 'cancelled',
          deniedActions: [],
          toolCount: 0,
          turnUsageSummary: null,
        };
      }
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-stop-2',
        text: 'stop 后恢复成功',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });

  const listeners = new Map();
  const h = createSwarmHarness({ agyAcp });
  h.ctx.on = (event, fn) => {
    const arr = listeners.get(event) || [];
    arr.push(fn);
    listeners.set(event, arr);
    return () => {};
  };
  const { controller } = swarm.apply(h.ctx, { baseDir: h.baseDir });

  try {
    await controller.executeSwarmTool(
      { action: 'add', name: 'resilient', brief: 'work 1', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = controller.stores.getOrLoadStore('coord-1');
    await waitFor(() => agyAcp.turnCalls.length === 1);

    // 触发 workspace/session-stop：中止首轮并释放 abort controller
    for (const fn of listeners.get('workspace/session-stop') || []) {
      fn({ sessionId: 'coord-1' });
    }
    releaseFirst?.();
    await waitFor(() => store.getMember('resilient').state === 'stopped');

    // stop 后再次 @ 唤醒必须成功（绝不卡死在永久 aborted controller 上）
    await controller.executePostMessageTool({ text: '@resilient 恢复继续干活' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length === 2 && store.getMember('resilient').state === 'waiting');
    assert.ok(store.messages.some((m) => m.agent === 'resilient' && m.text.includes('stop 后恢复成功')));

    // 派发前准备失败（sandboxPolicy 抛含敏感 Token 异常）→ 不提前 ackWakeDelivery，且 lastError 脱敏
    const cursorBeforeFail = store.getMember('resilient').lastReadSeq;
    const origResolve = h.ctx.sandboxPolicy.resolve;
    h.ctx.sandboxPolicy.resolve = () => {
      throw new Error('sandbox error Authorization: Bearer supersecret99999999');
    };
    const wakeOut = await controller.executePostMessageTool({ text: '@resilient 准备失败测试' }, h.execCoord);
    assert.ok(Array.isArray(wakeOut.wake_errors) && wakeOut.wake_errors.length === 1);
    const failedRow = store.getMember('resilient');
    assert.equal(failedRow.lastReadSeq, cursorBeforeFail, '派发前失败绝不能提前推进 lastReadSeq 游标');
    assert.equal(failedRow.pendingWakeup, true, '派发前失败必须保留 pendingWakeup 以便后续重试');
    assert.ok(!failedRow.lastError.includes('supersecret99999999'), 'failWakeDelivery 写入的 lastError 必须脱敏');
    assert.ok(failedRow.lastError.includes('[REDACTED]'));
    h.ctx.sandboxPolicy.resolve = origResolve;
  } finally {
    await controller.dispose();
    await h.cleanup();
  }

  // SwarmMcpBridgeServer 每 grant 在途并发上限（maxConcurrentPerGrant = 2）
  const bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-conc-'));
  const store2 = new BoardStore('coord-c', { baseDir: bridgeDir });
  store2.ensureCoordinator({ provider: 'vendor', model: 'model-a' });
  const m2 = store2.registerMember({ name: 'c1', sessionId: 'agy-c1', backend: 'agy-acp', agyMode: 'plan' });
  store2.updateMemberAgyState(m2.sessionId, { activationEpoch: 1 });
  const resolvers = [];
  const bridge = new SwarmMcpBridgeServer({
    baseDir: bridgeDir,
    maxConcurrentPerGrant: 2,
    resolveStore: () => store2,
    onReadBoard: () =>
      new Promise((resolve) => {
        resolvers.push(() => resolve({ messages: [], head: 0 }));
      }),
    onPostMessage: () => ({ status: 'posted', seq: 1, head: 1 }),
  });
  try {
    await bridge.ensureStarted();
    const grant = bridge.issueTurnGrant({
      coordinatorSessionId: 'coord-c',
      memberName: 'c1',
      memberSessionId: m2.sessionId,
      activationEpoch: 1,
    });
    const r1 = httpPostJson({ url: bridge.url, token: grant.token, body: { tool: 'read_board', arguments: {} } });
    const r2 = httpPostJson({ url: bridge.url, token: grant.token, body: { tool: 'read_board', arguments: {} } });
    await waitFor(() => resolvers.length === 2);
    const r3 = await httpPostJson({ url: bridge.url, token: grant.token, body: { tool: 'read_board', arguments: {} } });
    assert.equal(r3.status, 429);
    assert.equal(r3.json.code, 'SWARM_BRIDGE_CONCURRENCY_LIMIT');
    resolvers.splice(0).forEach((fn) => fn());
    const [res1, res2] = await Promise.all([r1, r2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
  } finally {
    await bridge.close();
    store2.close();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 12. 终轮外科手术边界：stale epoch 保护、tainted 清 ID、Plan 严格形态、 */
/*     查 coordinator 抛错降 plan、裸名回退 AGY 先归一化、桥派发前复核吊销 */
/* ------------------------------------------------------------------ */

test('12. 终轮外科手术边界：stale epoch 保护、tainted 清 ID、Plan 严格形态与裸名回退 AGY 先归一化', async () => {
  // (A) readCallerPlanMode：{ active: undefined } / 未知 mode 字符串必须 fail-closed 判 true
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { active: undefined }; } } }, {}),
    true,
    '{ active: undefined } 必须 fail-closed 判为 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { mode: 'mystery-mode' }; } } }, {}),
    true,
    '未知 mode 字符串必须 fail-closed 判为 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { mode: 'default' }; } } }, {}),
    false,
    '已知非 Plan mode 字符串才允许判 false'
  );

  // (B) _resolveAgyTurnPolicy 查 coordinator 抛错 → fail-closed 降为 plan + read-only
  const agyAcp = new ContractAgyAcpStub();
  const h = createSwarmHarness({
    agyAcp,
    config: { blockedModels: ['agy-acp/stub-alpha-high'] },
  });
  try {
    // (C) 裸模型名回退到 agy-acp fallbackRoute → 先经 _resolveAgyModel 归一化，再命中黑名单
    await assert.rejects(
      () =>
        h.controller.resolveRequestedModel('alpha', {
          provider: 'agy-acp',
          model: 'stub-beta-low',
        }),
      /禁用规则/,
      '裸别名回退到 agy-acp 时必须先归一化为 agy-acp/stub-alpha-high 再过权限闸门'
    );

    const store = h.controller.stores.getOrCreateStore('coord-1');
    store.ensureCoordinator({ provider: 'vendor', model: 'model-a' });
    const member = store.registerMember({
      name: 'guard-m',
      sessionId: 'agy-guard-m',
      backend: 'agy-acp',
      agyWorkerName: 'guard-m-11223344',
      agySessionId: 'acp-sess-old',
      agyMode: 'accept-edits',
      agyAccessMode: 'workspace-write',
    });
    store.updateMemberAgyState(member.sessionId, {
      activationEpoch: 5,
      agyLive: { runId: 'r-new', phase: 'tool', pid: 555, activity: 'new-turn' },
    });

    // (D) 旧 epoch 迟到 _settleAgyTurn 绝不覆盖新轮 agySessionId 或清掉新轮 agyLive
    h.controller._settleAgyTurn({
      store,
      member,
      result: { ok: true, status: 'completed', acpSessionId: 'acp-sess-stale', text: 'late' },
      failure: null,
      grant: { grantState: { postCount: 1 } },
      triggerAuthor: 'coordinator',
      epoch: 4,
      hadPreviousSession: true,
    });
    assert.equal(store.getMember('guard-m').agySessionId, 'acp-sess-old', '旧代次不得覆盖 agySessionId');
    assert.equal(store.getMember('guard-m').agyLive?.runId, 'r-new', '旧代次不得清空新轮 agyLive');

    // (E) result.tainted === true 必须显式清空 agySessionId = null
    h.controller._settleAgyTurn({
      store,
      member,
      result: {
        ok: false,
        status: 'failed',
        tainted: true,
        acpSessionId: 'acp-sess-old',
        error: 'idle timeout',
      },
      failure: null,
      grant: { grantState: { postCount: 0 } },
      triggerAuthor: 'coordinator',
      epoch: 5,
      hadPreviousSession: true,
    });
    assert.equal(store.getMember('guard-m').agySessionId, null, 'tainted 轮次必须清空已污染的 agySessionId');

    // (F) 查 coordinator 抛错时 _resolveAgyTurnPolicy fail-closed 降为 plan
    h.ctx.agents.get = () => {
      throw new Error('agents service error');
    };
    const policy = h.controller._resolveAgyTurnPolicy(store, store.getMember('guard-m'));
    assert.equal(policy.mode, 'plan');
    assert.equal(policy.accessMode, 'read-only');
  } finally {
    await h.cleanup();
  }

  // (G) MCP 桥：读 body 窗口内被吊销时，_dispatch 二次复核返回 401 且不执行工具
  const bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-recheck-'));
  const store3 = new BoardStore('coord-r', { baseDir: bridgeDir });
  store3.ensureCoordinator({ provider: 'vendor', model: 'model-a' });
  const m3 = store3.registerMember({ name: 'r1', sessionId: 'agy-r1', backend: 'agy-acp', agyMode: 'plan' });
  store3.updateMemberAgyState(m3.sessionId, { activationEpoch: 1 });
  let toolInvoked = 0;
  const bridge = new SwarmMcpBridgeServer({
    baseDir: bridgeDir,
    resolveStore: () => store3,
    onReadBoard: () => {
      toolInvoked += 1;
      return { messages: [], head: 0 };
    },
    onPostMessage: () => ({ status: 'posted', seq: 1, head: 1 }),
  });
  try {
    await bridge.ensureStarted();
    const grant = bridge.issueTurnGrant({
      coordinatorSessionId: 'coord-r',
      memberName: 'r1',
      memberSessionId: m3.sessionId,
      activationEpoch: 1,
    });
    const parsed = new URL(bridge.url);
    const bodyText = JSON.stringify({ tool: 'read_board', arguments: {} });
    const statusPromise = new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: '/rpc',
          method: 'POST',
          agent: false,
          headers: {
            Authorization: `Bearer ${grant.token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyText),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.on('error', reject);
      // 先发请求头和前一半 body，让服务端通过 _authenticate 进入 _readBody 等待
      req.write(bodyText.slice(0, 10));
      setTimeout(() => {
        grant.revoke();
        req.end(bodyText.slice(10));
      }, 40);
    });
    const resp = await statusPromise;
    assert.equal(resp.status, 401, '读 body 期间被吊销的 Token 必须在 _dispatch 复核返回 401');
    assert.equal(toolInvoked, 0, '被吊销后绝不能执行工具回调');
  } finally {
    await bridge.close();
    store3.close();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 13. 任务 2：桥工具名窄授权矩阵 + readCallerPlanMode 宿主真实签名    */
/* ------------------------------------------------------------------ */

test('13. 任务 2：isSwarmBridgeToolName 窄授权矩阵与 readCallerPlanMode 宿主真实签名', () => {
  const isBridge = swarm.isSwarmBridgeToolName;

  // (A) 直连名：仅两个精确名放行
  assert.equal(isBridge('mcp_dsh_swarm_bridge_read_board'), true);
  assert.equal(isBridge('mcp_dsh_swarm_bridge_post_message'), true);
  assert.equal(isBridge('mcp_dsh_swarm_bridge_read_board', {}), true, '第二参缺省时仍按直连名放行');
  for (const bad of [
    'mcp_dsh_swarm_bridge_evil',
    'mcp_dsh_swarm_bridge_',
    'mcp_dsh_swarm_bridge_2dcfb832_read_board',
    'mcp_dsh_swarm_bridge_2dcfb832_post_message',
    'call_mcp_tools',
    'read_board',
    '',
  ]) {
    assert.equal(isBridge(bad), false, `直连名必须精确匹配，带后缀/近似名一律拒绝：${bad}`);
  }

  // (B) call_mcp_tool：从 args / rawInput 精确解析服务名与工具名
  const wrap = (args, rawInput) => ({ name: 'call_mcp_tool', kind: 'execute', args, rawInput });

  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' }, undefined)),
    true,
    'PascalCase 对象必须放行'
  );
  assert.equal(
    isBridge('call_mcp_tool', wrap({ serverName: 'dsh_swarm_bridge', toolName: 'post_message' }, undefined)),
    true,
    'camelCase 必须放行'
  );
  assert.equal(
    isBridge('call_mcp_tool', wrap(undefined, JSON.stringify({ server_name: 'dsh_swarm_bridge', tool_name: 'read_board' }))),
    true,
    'snake_case 的 JSON 字符串 rawInput 必须放行'
  );
  assert.equal(
    isBridge(
      'call_mcp_tool',
      wrap(
        { ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' },
        JSON.stringify({ ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' })
      )
    ),
    true,
    '双源同值必须放行'
  );

  // (C) Fail-closed：任何不确定都拒绝
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 'dsh_swarm_bridge_2dcfb832', ToolName: 'read_board' }, undefined)),
    false,
    '带实例哈希后缀的服务名不得被信任'
  );
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 'workspace_kb', ToolName: 'kb_search' }, undefined)),
    false,
    '其它外部 MCP 服务必须拒绝'
  );
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 'dsh_swarm_bridge', ToolName: 'write_board' }, undefined)),
    false,
    '非白名单工具名必须拒绝'
  );
  assert.equal(
    isBridge(
      'call_mcp_tool',
      wrap(
        { ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' },
        JSON.stringify({ ServerName: 'workspace_kb', ToolName: 'read_board' })
      )
    ),
    false,
    'args 与 rawInput 冲突必须 fail-closed'
  );
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 'dsh_swarm_bridge', server_name: 'workspace_kb', ToolName: 'read_board' }, undefined)),
    false,
    '同一对象内多别名值冲突必须 fail-closed'
  );
  assert.equal(isBridge('call_mcp_tool', wrap('{not-json', undefined)), false, '非法 JSON 必须拒绝');
  // 空串 / 纯空白是“已提供的坏值”，不得当成未提供而让另一来源独自放行
  assert.equal(isBridge('call_mcp_tool', wrap('   ', undefined)), false, '纯空白 args 必须拒绝');
  assert.equal(isBridge('call_mcp_tool', wrap('', undefined)), false, '空串 args 必须拒绝');
  assert.equal(
    isBridge(
      'call_mcp_tool',
      wrap('   ', JSON.stringify({ ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' }))
    ),
    false,
    'args 为空白、rawInput 合法时仍必须 fail-closed'
  );
  assert.equal(
    isBridge(
      'call_mcp_tool',
      wrap({ ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' }, '')
    ),
    false,
    'rawInput 为空串时必须拒绝'
  );
  assert.equal(isBridge('call_mcp_tool', wrap(['dsh_swarm_bridge'], undefined)), false, '数组参数必须拒绝');
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 42, ToolName: 'read_board' }, undefined)),
    false,
    '非字符串服务名必须拒绝'
  );
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: '', ToolName: 'read_board' }, undefined)),
    false,
    '空串服务名必须拒绝'
  );
  assert.equal(isBridge('call_mcp_tool', wrap({ Arguments: {} }, undefined)), false, '缺失服务/工具键必须拒绝');
  assert.equal(isBridge('call_mcp_tool', undefined), false, '缺少 toolCall 必须拒绝');
  assert.equal(isBridge('call_mcp_tool', null), false);
  assert.equal(
    isBridge('call_mcp_tool', wrap({ ServerName: 'DSH_SWARM_BRIDGE', ToolName: 'read_board' }, undefined)),
    false,
    '服务名区分大小写'
  );

  // (D) readCallerPlanMode：宿主真实签名 get(agent) → { active, pending? }
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { active: false, pending: false }; } } }, {}),
    false,
    '普通会话 { active: false, pending: false } 必须判非 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { active: true }; } } }, {}),
    true,
    'Plan 会话必须判 true'
  );
  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { active: false, mode: null }; } } }, {}),
    false,
    'mode: null 不得被误判为 Plan'
  );

  // (E) get 抛错但有 session：回落到 selectedActive / loggedActive 组合判定
  const session = { id: 'sess-1' };
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: {
          get() { throw new Error('boom'); },
          selectedActive: () => false,
          loggedActive: () => false,
        },
      },
      { session }
    ),
    false,
    '两个宿主方法都明确 false 时必须判非 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: {
          get() { throw new Error('boom'); },
          selectedActive: () => true,
          loggedActive: () => false,
        },
      },
      { session }
    ),
    true,
    '任一宿主方法明确 true 时即判 Plan'
  );
  // (F) 未确认的回落结果绝不能被当成非 Plan
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: {
          get() { throw new Error('boom'); },
          selectedActive: () => false,
          loggedActive() { throw new Error('logged boom'); },
        },
      },
      { session }
    ),
    true,
    '一个方法明确 false、另一个已存在的方法抛错时必须保守判 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: {
          get() { throw new Error('boom'); },
          selectedActive() { throw new Error('selected boom'); },
          loggedActive: () => false,
        },
      },
      { session }
    ),
    true,
    'selected 抛错、logged 明确 false 时同样不得判非 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: {
          get() { throw new Error('boom'); },
          selectedActive: () => false,
        },
      },
      { session }
    ),
    false,
    '只存在一个方法且明确返回 false 时允许判非 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: {
          get() { throw new Error('boom'); },
          loggedActive() { throw new Error('logged boom'); },
        },
      },
      { session }
    ),
    true,
    '唯一可用的方法抛错时必须 fail-closed'
  );

  assert.equal(
    swarm.readCallerPlanMode({ planMode: { get() { return { active: undefined }; } } }, {}),
    true,
    '无法判定时仍必须 fail-closed'
  );
});

/* ------------------------------------------------------------------ */
/* 14. Bug 1 回归：sessionProjections 回退矩阵与桌面端隔离 planMode 场景  */
/* ------------------------------------------------------------------ */

test('14. Bug 1：planMode 缺失时回退 sessionProjections 完整矩阵与 fail-closed 边界', async () => {
  const session = { id: 'sess-desktop-1' };

  // (A) 宿主平面 ctx.sessionProjections.snapshot(session, ['plan']) 正常判定矩阵
  const recordedCalls = [];
  const makeCtxProj = (planValue) => ({
    get(name) {
      if (name === 'planMode') return undefined;
      if (name === 'sessionProjections') {
        return {
          snapshot(s, keys) {
            recordedCalls.push({ s, keys });
            return { asOfSeq: 7, values: { plan: planValue } };
          },
        };
      }
      return undefined;
    },
  });

  assert.equal(
    swarm.readCallerPlanMode(makeCtxProj({ active: false, pending: false }), { session }),
    false,
    'values.plan = { active: false, pending: false } 必须判非 Plan'
  );
  assert.equal(recordedCalls.length, 1);
  assert.equal(recordedCalls[0].s, session);
  assert.deepEqual(recordedCalls[0].keys, ['plan']);

  assert.equal(
    swarm.readCallerPlanMode(makeCtxProj({ active: true, pending: false }), { session }),
    true,
    'active: true 必须判 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode(makeCtxProj({ active: false, pending: true }), { session }),
    true,
    'pending: true 必须判 Plan'
  );
  assert.equal(
    swarm.readCallerPlanMode(makeCtxProj({ active: true, pending: true }), { session }),
    true,
    'active & pending 均为 true 必须判 Plan'
  );

  // (B) 优先级：agent.ctx.sessionProjections 优先于 ctx.sessionProjections；直接属性与 get() 均支持
  let hostProjCalled = false;
  const agentWithProj = {
    session,
    ctx: {
      get(name) {
        if (name === 'planMode') return undefined;
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({ asOfSeq: 9, values: { plan: { active: false, pending: false } } }),
          };
        }
        return undefined;
      },
    },
  };
  const hostCtxWithTrueProj = {
    sessionProjections: {
      snapshot() {
        hostProjCalled = true;
        return { asOfSeq: 9, values: { plan: { active: true, pending: false } } };
      },
    },
  };
  assert.equal(
    swarm.readCallerPlanMode(hostCtxWithTrueProj, agentWithProj),
    false,
    '应优先读取 agent.ctx.sessionProjections'
  );
  assert.equal(hostProjCalled, false);

  // 直接属性形式（无 get 方法）回退到 ctx.sessionProjections
  assert.equal(
    swarm.readCallerPlanMode(
      {
        sessionProjections: {
          snapshot: () => ({ asOfSeq: 1, values: { plan: { active: false, pending: false } } }),
        },
      },
      { session, ctx: {} }
    ),
    false,
    '支持直接属性形式的 ctx.sessionProjections'
  );

  // (C) planMode 服务存在时优先以 planMode 为准，即使 planMode 异常也绝不回退覆盖
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: { get: () => ({ active: true }) },
        sessionProjections: {
          snapshot: () => ({ asOfSeq: 1, values: { plan: { active: false, pending: false } } }),
        },
      },
      { session }
    ),
    true,
    'planMode 存在且为 true 时不得被 sessionProjections 覆盖'
  );
  assert.equal(
    swarm.readCallerPlanMode(
      {
        planMode: { get() { throw new Error('planMode broken'); } },
        sessionProjections: {
          snapshot: () => ({ asOfSeq: 1, values: { plan: { active: false, pending: false } } }),
        },
      },
      { session }
    ),
    true,
    'planMode 存在但抛错时必须 fail-closed，绝不跳过回退'
  );

  // (D) 严格 fail-closed 边界矩阵
  let snapCalledWithoutSession = false;
  assert.equal(
    swarm.readCallerPlanMode(
      {
        sessionProjections: {
          snapshot() {
            snapCalledWithoutSession = true;
            return { asOfSeq: 1, values: { plan: { active: false, pending: false } } };
          },
        },
      },
      {}
    ),
    true,
    'agent.session 缺失时必须 fail-closed 返回 true'
  );
  assert.equal(snapCalledWithoutSession, false);

  const failClosedCases = [
    ['sessionProjections 缺失', {}, { session }],
    [
      'agent.ctx.get("sessionProjections") 抛错',
      { sessionProjections: { snapshot: () => ({ values: { plan: { active: false, pending: false } } }) } },
      {
        session,
        ctx: {
          get(name) {
            if (name === 'sessionProjections') throw new Error('proj get boom');
            return undefined;
          },
        },
      },
    ],
    [
      'ctx.get("sessionProjections") 抛错',
      {
        get(name) {
          if (name === 'sessionProjections') throw new Error('ctx proj boom');
          return undefined;
        },
      },
      { session },
    ],
    ['sessionProjections 缺少 snapshot 方法', { sessionProjections: {} }, { session }],
    [
      'snapshot 抛错',
      { sessionProjections: { snapshot() { throw new Error('snapshot boom'); } } },
      { session },
    ],
    ['snapshot 返回 null', { sessionProjections: { snapshot: () => null } }, { session }],
    ['snapshot 缺少 values', { sessionProjections: { snapshot: () => ({ asOfSeq: 1 }) } }, { session }],
    ['values.plan 缺失', { sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: {} }) } }, { session }],
    ['values.plan 为 null', { sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: { plan: null } }) } }, { session }],
    ['values.plan 为空对象', { sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: { plan: {} } }) } }, { session }],
    [
      'values.plan 字段形态异常（非布尔 pending）',
      { sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: { plan: { active: false, pending: 'no' } } }) } },
      { session },
    ],
    [
      'values.plan 为 Promise（误写成异步）',
      { sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: { plan: Promise.resolve({ active: false }) } }) } },
      { session },
    ],
    [
      'plan 仅在 values 原型链上（非自有属性）',
      {
        sessionProjections: {
          snapshot: () => ({ asOfSeq: 1, values: Object.create({ plan: { active: false, pending: false } }) }),
        },
      },
      { session },
    ],
    ['planMode 返回非对象原始值', { planMode: 'invalid' }, { session }],
  ];
  for (const [label, testCtx, testAgent] of failClosedCases) {
    assert.equal(swarm.readCallerPlanMode(testCtx, testAgent), true, `fail-closed 边界失败：${label}`);
  }

  // (E) 端到端桌面场景：无宿主 planMode，仅挂 sessionProjections
  const projState = { active: false, pending: false };
  const agyAcp = new ContractAgyAcpStub();
  const h = createSwarmHarness({
    agyAcp,
    sandboxMode: 'workspace-write',
    includePlanModeService: false,
    sessionProjections: {
      snapshot(s, keys) {
        assert.equal(s, h.coordAgent.session);
        assert.deepEqual(keys, ['plan']);
        return { asOfSeq: 10, values: { plan: { ...projState } } };
      },
    },
  });
  try {
    const added = await h.controller.executeSwarmTool(
      { action: 'add', name: 'desktop-dev', brief: 'edit code', model: 'agy-acp/stub-alpha-high', agy_mode: 'accept-edits' },
      h.execCoord
    );
    assert.equal(added.added[0].agy_mode, 'accept-edits', '桌面端非 Plan 会话必须允许 accept-edits');
    await waitFor(() => agyAcp.turnCalls.length >= 1);
    assert.equal(agyAcp.turnCalls[0].mode, 'accept-edits');
    assert.equal(agyAcp.turnCalls[0].accessMode, 'workspace-write');

    const store = h.controller.stores.getOrLoadStore('coord-1');
    await waitFor(() => store.getMember('desktop-dev').state !== 'working');

    // 父会话切换为 pending Plan 后，下轮必须实时夹逼到 plan + read-only
    projState.pending = true;
    await h.controller.executePostMessageTool({ text: '@desktop-dev 下一轮复核' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 2);
    assert.equal(agyAcp.turnCalls[1].mode, 'plan', 'sessionProjections 报告 pending:true 时必须实时夹逼为 plan');
    assert.equal(agyAcp.turnCalls[1].accessMode, 'read-only');
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 15. Bug 2 回归：唯一桥服务名、闭包白名单工厂与并发成员隔离             */
/* ------------------------------------------------------------------ */

test('15. Bug 2：makeSwarmBridgeServerName、createSwarmBridgeToolMatcher 与并发多 ACP 成员桥隔离', async () => {
  // (A) 服务名生成：唯一性、稳定性与无参数随机兜底
  const baseArgs = {
    coordinatorSessionId: 'coord-1',
    memberSessionId: 'agy-uuid-a',
    memberName: 'reviewer-a',
    nodePath: '/usr/bin/node',
    authFilePath: '/tmp/tokens/reviewer-a.json',
  };
  const nameA1 = swarm.makeSwarmBridgeServerName(baseArgs);
  const nameA2 = swarm.makeSwarmBridgeServerName(baseArgs);
  const nameB = swarm.makeSwarmBridgeServerName({ ...baseArgs, memberSessionId: 'agy-uuid-b', memberName: 'reviewer-b', authFilePath: '/tmp/tokens/reviewer-b.json' });
  const nameReborn = swarm.makeSwarmBridgeServerName({ ...baseArgs, memberSessionId: 'agy-uuid-a-reborn' });
  const nameDiffNode = swarm.makeSwarmBridgeServerName({ ...baseArgs, nodePath: '/opt/node24/bin/node' });
  const nameRand = swarm.makeSwarmBridgeServerName();

  for (const n of [nameA1, nameB, nameReborn, nameDiffNode, nameRand]) {
    assert.match(n, /^dsh_swarm_bridge_[0-9a-f]{8}$/, `桥服务名格式必须为 dsh_swarm_bridge_<8hex>：${n}`);
  }
  assert.equal(nameA1, nameA2, '同一成员同配置必须稳定派生同一服务名，避免 resume 残留子进程');
  assert.notEqual(nameA1, nameB, '不同成员必须获得不同服务名');
  assert.notEqual(nameA1, nameReborn, 'kill 后重建的同名成员必须获得不同服务名');
  assert.notEqual(nameA1, nameDiffNode, 'nodePath 变更时必须派生不同服务名避免同进程碰撞');

  // (B) createSwarmBridgeToolMatcher 闭包白名单与伪造后缀拒绝矩阵
  const matchA = swarm.createSwarmBridgeToolMatcher(nameA1);
  const wrap = (args, rawInput) => ({ name: 'call_mcp_tool', kind: 'execute', args, rawInput });

  assert.equal(matchA(`mcp_${nameA1}_read_board`), true);
  assert.equal(matchA(`mcp_${nameA1}_post_message`), true);
  assert.equal(matchA('call_mcp_tool', wrap({ ServerName: nameA1, ToolName: 'read_board' })), true);
  assert.equal(matchA('call_mcp_tool', wrap({ serverName: nameA1, toolName: 'post_message' })), true);
  assert.equal(
    matchA('call_mcp_tool', wrap(undefined, JSON.stringify({ server_name: nameA1, tool_name: 'read_board' }))),
    true
  );

  // 严格拒绝：裸固定名、其他成员服务名、额外追加 8 位哈希后缀、近似名、非法包装参数
  const rejectedDirect = [
    'mcp_dsh_swarm_bridge_read_board',
    'mcp_dsh_swarm_bridge_post_message',
    `mcp_${nameB}_read_board`,
    `mcp_${nameB}_post_message`,
    `mcp_${nameA1}_18461a6e_read_board`,
    `mcp_${nameA1}_18461a6e_post_message`,
    `mcp_${nameA1}_evil`,
    `mcp_${nameA1.toUpperCase()}_read_board`,
    'mcp_other_server_read_board',
    'read_board',
    '',
  ];
  for (const bad of rejectedDirect) {
    assert.equal(matchA(bad), false, `闭包白名单必须拒绝非本轮签发的直连名：${bad}`);
  }
  assert.equal(matchA('call_mcp_tool', wrap({ ServerName: 'dsh_swarm_bridge', ToolName: 'read_board' })), false);
  assert.equal(matchA('call_mcp_tool', wrap({ ServerName: nameB, ToolName: 'post_message' })), false);
  assert.equal(matchA('call_mcp_tool', wrap({ ServerName: `${nameA1}_18461a6e`, ToolName: 'read_board' })), false);
  assert.equal(matchA('call_mcp_tool', wrap({ ServerName: nameA1, ToolName: 'delete_board' })), false);
  assert.equal(
    matchA(
      'call_mcp_tool',
      wrap({ ServerName: nameA1, ToolName: 'read_board' }, JSON.stringify({ ServerName: nameB, ToolName: 'read_board' }))
    ),
    false,
    'args 与 rawInput 服务名冲突必须拒绝'
  );
  assert.equal(matchA('call_mcp_tool', wrap('  ', JSON.stringify({ ServerName: nameA1, ToolName: 'read_board' }))), false);

  // 非法 serverName 构造的 matcher 必须恒返回 false（fail-closed）
  for (const invalidServer of ['', null, undefined, 42, 'dsh_swarm_bridge*', 'dsh_swarm_bridge evil', '-bad']) {
    const denyAll = swarm.createSwarmBridgeToolMatcher(invalidServer);
    assert.equal(denyAll('mcp_dsh_swarm_bridge_read_board'), false);
    assert.equal(denyAll(`mcp_${String(invalidServer)}_read_board`), false);
    assert.equal(denyAll('call_mcp_tool', wrap({ ServerName: String(invalidServer), ToolName: 'read_board' })), false);
  }

  // (C) buildAgyWorkerPromptEnvelope 默认兼容与传入实际 mcpServerName
  const defaultEnv = prompts.buildAgyWorkerPromptEnvelope({
    member: { name: 'w1', agyMode: 'plan' },
    body: 'check',
    isInitial: true,
  });
  assert.ok(defaultEnv.includes('dsh_swarm_bridge'), '未传 mcpServerName 时默认保留 dsh_swarm_bridge');
  const customInitEnv = prompts.buildAgyWorkerPromptEnvelope({
    member: { name: 'w1', agyMode: 'plan' },
    body: 'check',
    isInitial: true,
    mcpServerName: nameA1,
  });
  assert.match(customInitEnv, /其余外部 MCP 以宿主开放范围与当前模式为准.*`readOnlyMcpTools` 精确名单并参数合规/);
  assert.ok(customInitEnv.includes(`mcp_${nameA1}_read_board`));
  assert.ok(customInitEnv.includes(`mcp_${nameA1}_post_message`));
  const customNextEnv = prompts.buildAgyWorkerPromptEnvelope({
    member: { name: 'w1', agyMode: 'plan' },
    body: 'next',
    isInitial: false,
    mcpServerName: nameA1,
  });
  for (const env of [customInitEnv, customNextEnv]) {
    assert.ok(env.includes(nameA1));
    assert.match(env, /严禁(?:调用)? `?invoke_subagent`?/);
    assert.ok(env.includes('`[noop]` 静默休眠'));
    assert.doesNotMatch(env, /其他外部 MCP 工具一律会被拒绝/);
    assert.doesNotMatch(env, /其它外部 MCP 工具（包括其他成员的桥服务或全局知识库 MCP）在后台/);
    assert.doesNotMatch(env, /自动归档并 `@` 回触发者/);
  }

  // 临时收紧必须同时改变模式标签与权限正文，不能回写成员配置。
  const autoMember = { name: 'w1', agyMode: 'auto' };
  for (const isInitial of [true, false]) {
    const env = prompts.buildAgyWorkerPromptEnvelope({
      member: autoMember,
      effectiveMode: 'plan',
      isInitial,
      body: 'check',
      mcpServerName: nameA1,
    });
    assert.match(env, /模式：`plan`.*收紧.*保存上限 `auto`/);
    assert.match(env, isInitial ? /只读与后台权限边界（`plan` 模式）.*不写任何文件/ : /本轮 `plan` 只读边界.*不写盘/);
    assert.doesNotMatch(env, /可写与后台权限边界|本轮 `auto` 后台无交互边界/);
    assert.deepEqual(autoMember, { name: 'w1', agyMode: 'auto' });
  }
  const defaultInitEnv = prompts.buildAgyWorkerPromptEnvelope({
    member: { name: 'w1', agyMode: 'default' },
    body: 'check default',
    isInitial: true,
    mcpServerName: nameA1,
  });
  assert.match(defaultInitEnv, /受限后台权限边界（`default` 模式）/);
  assert.doesNotMatch(defaultInitEnv, /可写与后台权限边界/);
  const defaultNextEnv = prompts.buildAgyWorkerPromptEnvelope({
    member: { name: 'w1', agyMode: 'default' },
    body: 'next default',
    isInitial: false,
    mcpServerName: nameA1,
  });
  assert.match(defaultNextEnv, /本轮 `default` 受限边界/);

  // (D) 端到端并发双 ACP 成员：各自签发互不冲突的唯一服务名且白名单严格互不放行
  const capturedTurns = new Map();
  let releaseBoth = null;
  const barrier = new Promise((resolve) => {
    releaseBoth = resolve;
  });
  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      capturedTurns.set(opts.workerKey, opts);
      if (capturedTurns.size >= 2) releaseBoth?.();
      await barrier;
      return {
        ok: true,
        status: 'completed',
        acpSessionId: `acp-${opts.workerKey}`,
        text: `done ${opts.workerKey}`,
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });
  const h = createSwarmHarness({ agyAcp });
  try {
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-alpha', brief: 'audit a', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-beta', brief: 'audit b', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    await waitFor(() => capturedTurns.size === 2);
    const [turn1, turn2] = [...capturedTurns.values()];
    const srv1 = turn1.mcpServers[0].name;
    const srv2 = turn2.mcpServers[0].name;

    assert.match(srv1, /^dsh_swarm_bridge_[0-9a-f]{8}$/);
    assert.match(srv2, /^dsh_swarm_bridge_[0-9a-f]{8}$/);
    assert.notEqual(srv1, srv2, '并发 ACP 成员必须分配互不相同的 MCP 桥服务名');

    assert.ok(turn1.prompt.includes(srv1) && !turn1.prompt.includes(srv2));
    assert.ok(turn2.prompt.includes(srv2) && !turn2.prompt.includes(srv1));

    // 互相隔离：每个成员只能放行自己的桥，绝不能放行同伴的桥或裸固定名
    assert.equal(turn1.autoApproveToolNames(`mcp_${srv1}_post_message`), true);
    assert.equal(turn1.autoApproveToolNames(`mcp_${srv2}_post_message`), false, '成员 1 不得放行成员 2 的桥工具');
    assert.equal(turn1.autoApproveToolNames('mcp_dsh_swarm_bridge_post_message'), false);

    assert.equal(turn2.autoApproveToolNames(`mcp_${srv2}_post_message`), true);
    assert.equal(turn2.autoApproveToolNames(`mcp_${srv1}_post_message`), false, '成员 2 不得放行成员 1 的桥工具');
    assert.equal(turn2.autoApproveToolNames('mcp_dsh_swarm_bridge_post_message'), false);
  } finally {
    releaseBoth?.();
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 16. 冒烟缺陷回归：显式 [noop] 静默休眠 + 自动归档乒乓断环             */
/* ------------------------------------------------------------------ */

test('16. 显式 [noop] 静默休眠与 [自动归档] 乒乓断环回归', async () => {
  // (A) 纯函数单元测试：isAgySilentNoopOutput 与 isAutoArchivedMessage
  assert.equal(swarm.isAgySilentNoopOutput('[noop]'), true);
  assert.equal(swarm.isAgySilentNoopOutput('  [NOOP]\n'), true);
  assert.equal(swarm.isAgySilentNoopOutput('[休眠]'), true);
  assert.equal(swarm.isAgySilentNoopOutput('[noop] 顺便说一句'), false, '带多余正文不得当静默标记吞掉');
  assert.equal(swarm.isAgySilentNoopOutput(''), false);

  assert.equal(swarm.isAutoArchivedMessage({ text: `${swarm.AGY_AUTO_ARCHIVE_TAG}\nhello` }), true);
  assert.equal(swarm.isAutoArchivedMessage({ text: `@writer ${swarm.AGY_AUTO_ARCHIVE_TAG}\n\n继续休眠` }), true);
  assert.equal(
    swarm.isAutoArchivedMessage({ text: `@writer 正文里讨论了 ${swarm.AGY_AUTO_ARCHIVE_TAG} 机制` }),
    false,
    '正文引用自动归档标签的真实业务帖不得误判为自动归档帖'
  );

  // (B) 端到端 1：成员输出 `[noop]` 直接回 waiting，不发帖、不报错、不唤醒同伴
  let noopTurns = 0;
  const agyNoop = new ContractAgyAcpStub({
    turnHandler: async () => {
      noopTurns += 1;
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-noop-1',
        text: noopTurns === 1 ? '  [noop]  ' : '[休眠]',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });
  const hNoop = createSwarmHarness({ agyAcp: agyNoop });
  try {
    await hNoop.controller.executeSwarmTool(
      { action: 'add', name: 'quiet-peer', brief: 'just checking', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      hNoop.execCoord
    );
    const store = hNoop.controller.stores.getOrLoadStore(hNoop.coordAgent.id);
    await waitFor(() => store.getMember('quiet-peer')?.state === 'waiting');
    assert.equal(noopTurns, 1);
    assert.equal(store.getMember('quiet-peer').lastError, '');
    const postsAfter1 = store.readBoard({ since: 0 }).messages.filter((m) => m.agent === 'quiet-peer');
    assert.equal(postsAfter1.length, 0, '[noop] 不得自动归档发帖');

    // 再次唤醒输出 `[休眠]` 同样静默休眠
    await hNoop.controller.executePostMessageTool({ text: '@quiet-peer ping' }, hNoop.execCoord);
    await waitFor(() => noopTurns === 2 && store.getMember('quiet-peer')?.state === 'waiting');
    const postsAfter2 = store.readBoard({ since: 0 }).messages.filter((m) => m.agent === 'quiet-peer');
    assert.equal(postsAfter2.length, 0, '[休眠] 同样不得自动归档发帖');
  } finally {
    await hNoop.cleanup();
  }

  // (C) 端到端 2：自动归档零同伴唤醒（peer-b 漏调 post_message 绝不补 @peer-a、剥离 @peer 为裸名、过渡语句不唤醒 @coordinator）
  const turnCounts = { 'peer-a': 0, 'peer-b': 0 };
  const agyPingPong = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      const who = opts.workerKey.startsWith('peer-a-') ? 'peer-a' : 'peer-b';
      turnCounts[who] += 1;
      if (who === 'peer-a' && turnCounts[who] === 1) {
        // 首轮正常调用 post_message 唤醒 peer-b，模拟业务帖
        const authFile = opts.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
        const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        const res = await httpPostJson({
          url: auth.url,
          token: auth.token,
          body: { tool: 'post_message', arguments: { text: '@peer-b 请复核' } },
        });
        assert.equal(res.status, 200);
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-pa',
          text: '',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 1,
          turnUsageSummary: null,
        };
      }
      // peer-b 漏调 post_message 并输出含 @peer-a 的过渡语句/业务语句，验证绝不唤醒 peer-a
      return {
        ok: true,
        status: 'completed',
        acpSessionId: who === 'peer-a' ? 'acp-pa' : 'acp-pb',
        text:
          who === 'peer-b' && turnCounts[who] === 1
            ? '无需操作，继续休眠'
            : '收到 @peer-a，模块核验完成且 @all 无需改动',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });
  const hLoop = createSwarmHarness({ agyAcp: agyPingPong });
  try {
    await hLoop.controller.executeSwarmTool(
      { action: 'add', name: 'peer-b', brief: '待命', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      hLoop.execCoord
    );
    const store = hLoop.controller.stores.getOrLoadStore(hLoop.coordAgent.id);
    await waitFor(() => turnCounts['peer-b'] === 1 && store.getMember('peer-b')?.state === 'waiting');

    // peer-b 首轮过渡输出 "无需操作，继续休眠" -> 静默归档，不补 @coordinator，persisted mentions=[]
    const transitionalArchive = store.messages.find(
      (m) => m.agent === 'peer-b' && m.text.includes(swarm.AGY_AUTO_ARCHIVE_TAG)
    );
    assert.ok(transitionalArchive);
    assert.deepEqual(transitionalArchive.mentions, [], '过渡待命自动归档不得唤醒任何成员');
    assert.equal(transitionalArchive.broadcast, false);

    // 拉起 peer-a：发真实帖 @peer-b -> peer-b 漏调 post_message 返回含 @peer-a @all 的实质结论
    // -> 首次自动归档必须剥离 @peer-a 与 @all 为裸名，绝不唤醒 peer-a，至多提及 @coordinator！
    await hLoop.controller.executeSwarmTool(
      { action: 'add', name: 'peer-a', brief: '开始', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      hLoop.execCoord
    );
    await waitFor(
      () =>
        turnCounts['peer-b'] >= 2 &&
        store.getMember('peer-a')?.state === 'waiting' &&
        store.getMember('peer-b')?.state === 'waiting'
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(turnCounts['peer-a'], 1, 'peer-b 的首次自动归档绝不得唤醒同伴 peer-a');
    assert.equal(turnCounts['peer-b'], 2);

    const msgs = store.readBoard({ since: 0 }).messages;
    const substantiveArchive = [...msgs]
      .reverse()
      .find((m) => m.agent === 'peer-b' && m.text.includes('模块核验完成'));
    assert.ok(substantiveArchive);
    assert.ok(!substantiveArchive.text.includes('@peer-a'), '正文 @peer-a 必须剥为裸名');
    assert.ok(!substantiveArchive.text.includes('@all'), '正文 @all 必须剥为裸名');
    assert.ok(substantiveArchive.text.includes('peer-a'), '裸名应保留可读');
    assert.deepEqual(substantiveArchive.mentions, ['coordinator'], '实质性首次自动归档至多提及 coordinator');
    assert.equal(substantiveArchive.broadcast, false);
    assert.deepEqual(substantiveArchive.channelMentions, []);
  } finally {
    await hLoop.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 17. ACP 主会话协调员：免 /swarm 常驻拉群、/swarm 前言、Stdio 4 工具    */
/* ------------------------------------------------------------------ */

test('17. ACP 主会话协调员：免 /swarm 直接混派原生+ACP Worker、/swarm 前言注入、Stdio 协调员 4 工具与校验边界', async () => {
  // (A) 助手纯函数验证：makeSwarmCoordServerName / createSwarmCoordToolMatcher / isCoordinatorRelayMessageForSession
  const coordSrv1 = swarm.makeSwarmCoordServerName({
    coordinatorSessionId: 'coord-acp-1',
    nodePath: process.execPath,
    authFilePath: '/tmp/coord-acp-1/tokens/coordinator.json',
  });
  const coordSrv2 = swarm.makeSwarmCoordServerName({
    coordinatorSessionId: 'coord-acp-1',
    nodePath: process.execPath,
    authFilePath: '/tmp/coord-acp-1/tokens/coordinator.json',
  });
  const coordSrvOther = swarm.makeSwarmCoordServerName({
    coordinatorSessionId: 'coord-acp-2',
    nodePath: process.execPath,
    authFilePath: '/tmp/coord-acp-2/tokens/coordinator.json',
  });
  assert.match(coordSrv1, /^dsh_swarm_coord_[0-9a-f]{8}$/);
  assert.equal(coordSrv1, coordSrv2, '同配置必须稳定派生同一协调员服务名以复用 ACP 会话');
  assert.notEqual(coordSrv1, coordSrvOther);

  const coordMatcher = swarm.createSwarmCoordToolMatcher(coordSrv1);
  for (const tool of ['swarm', 'read_board', 'post_message', 'swarm_wait']) {
    assert.equal(coordMatcher(`mcp_${coordSrv1}_${tool}`), true);
    assert.equal(
      coordMatcher('call_mcp_tool', { args: { ServerName: coordSrv1, ToolName: tool } }),
      true
    );
  }
  assert.equal(coordMatcher(`mcp_${coordSrvOther}_swarm`), false);
  assert.equal(coordMatcher('mcp_dsh_swarm_coord_swarm'), false);
  assert.equal(coordMatcher('mcp_dsh_swarm_bridge_12345678_post_message'), false);
  assert.equal(
    coordMatcher('call_mcp_tool', { args: { ServerName: coordSrv1, ToolName: 'evil_tool' } }),
    false
  );
  assert.equal(swarm.createSwarmCoordToolMatcher('invalid server!')('mcp_dsh_swarm_coord_swarm'), false);

  assert.equal(
    swarm.isCoordinatorRelayMessageForSession(
      {
        role: 'user',
        content: [{ type: 'text', text: '[swarm] 留言板新消息通知' }],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord-acp-1' },
      },
      'coord-acp-1'
    ),
    true
  );
  for (const badMsg of [
    {
      role: 'user',
      content: [{ type: 'text', text: '[swarm] wrong sender' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord-acp-2' },
    },
    {
      role: 'user',
      content: [{ type: 'text', text: '[swarm] wrong form' }],
      source: { kind: 'agent-message', form: 'direct', senderSessionId: 'coord-acp-1' },
    },
    {
      role: 'user',
      content: [{ type: 'text', text: 'missing prefix' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord-acp-1' },
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '[swarm] wrong role' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'coord-acp-1' },
    },
  ]) {
    assert.equal(swarm.isCoordinatorRelayMessageForSession(badMsg, 'coord-acp-1'), false);
  }

  // (B) 完整 apply() 挂载 chatTurnProvider + 普通对话免 /swarm 拉起混合集群（原生 + ACP Worker）
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-acp-coord-'));
  const providers = new Map();
  const mappedAcpSessions = new Set();
  const listeners = new Map();
  const registeredCommands = new Map();
  const createdNative = [];
  const nativeAppendedByChild = new Map();
  const followups = [];
  const injects = [];

  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => ({
      ok: true,
      status: 'completed',
      acpSessionId: opts.acpSessionId || 'acp-worker-sess-1',
      text: '[noop]',
      thinking: '',
      stopReason: 'end_turn',
      deniedActions: [],
      toolCount: 0,
      turnUsageSummary: null,
    }),
  });
  agyAcp.registerChatTurnProvider = (id, fn) => {
    providers.set(id, fn);
    return () => {
      if (providers.get(id) === fn) providers.delete(id);
    };
  };
  agyAcp.hasMappedAcpSession = (sid) => mappedAcpSessions.has(sid);

  let coordRoute = { provider: 'agy-acp', model: 'stub-alpha-high' };
  const coordAgent = {
    id: 'coord-acp-main',
    status: 'idle',
    cwd: baseDir,
    session: { id: 'coord-acp-main', header: { id: 'coord-acp-main', cwd: baseDir } },
    model: { current: () => coordRoute },
    followup(msg) {
      followups.push(msg);
    },
    inject(msg) {
      injects.push(msg);
    },
  };
  const agentsMap = new Map([['coord-acp-main', coordAgent]]);
  const state = { sandboxMode: 'workspace-write', planMode: false };
  const disposers = [];

  const ctx = {
    agyAcp,
    llm: {
      async listProviders() {
        return ['vendor'];
      },
      async listModels(provider) {
        return provider === 'vendor' ? [{ id: 'model-a', name: 'Model A' }] : [];
      },
    },
    agents: {
      get: (id) => agentsMap.get(id) || null,
      async create(opts) {
        createdNative.push(opts);
        const childId = opts.sessionId;
        const events = [];
        nativeAppendedByChild.set(childId, events);
        const child = {
          id: childId,
          status: 'idle',
          cwd: baseDir,
          session: {
            id: childId,
            header: { id: childId, cwd: baseDir },
            append(type, data) {
              events.push({ type, data });
            },
            snapshotEvents() {
              return [...events];
            },
          },
          model: { current: () => ({ provider: 'vendor', model: 'model-a' }), async select() {} },
          followup(msg) {
            followups.push({ target: childId, msg });
          },
          cancel() {},
        };
        if (typeof opts.setup === 'function') {
          await opts.setup({ get: (n) => ctx[n], on() {} }, child);
        }
        agentsMap.set(childId, child);
        return { agent: child, dispose: async () => {} };
      },
    },
    workingDirectory: { get: (s) => s?.header?.cwd || baseDir },
    sandboxPolicy: { resolve: () => ({ mode: state.sandboxMode }) },
    planMode: { get: () => ({ active: state.planMode }) },
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    on(ev, fn) {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
      return () => {};
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
    get(name) {
      return this[name];
    },
  };

  const { controller } = swarm.apply(ctx, { baseDir });
  try {
    assert.equal(providers.has('dsh-agy-swarm-coordinator'), true, 'apply 必须注册协调员 chatTurnProvider');
    const providerFn = providers.get('dsh-agy-swarm-coordinator');

    // 空 sessionId 必须跳过
    assert.equal(await providerFn({ sessionId: '' }), null);

    // 普通对话（未敲 /swarm、无活跃集群）：挂载 MCP，但 promptPreamble 为空（零噪音）
    const ext1 = await providerFn({
      sessionId: 'coord-acp-main',
      agent: coordAgent,
      planMode: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: '普通聊天：请帮我开集群' }], source: { kind: 'user' } }],
    });
    assert.ok(ext1);
    assert.equal(ext1.promptPreamble, undefined, '普通无集群对话不得注入多余 preamble');
    assert.equal(ext1.mcpServers.length, 1);
    const coordSrvName = ext1.mcpServers[0].name;
    assert.match(coordSrvName, /^dsh_swarm_coord_[0-9a-f]{8}$/);
    const authFile = ext1.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
    const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));

    // 验证 mcp-stdio-entry.js --role coordinator 暴露 4 工具与协调员指令
    const stdioIn = new PassThrough();
    const stdioOut = new PassThrough();
    const stdioMsgs = [];
    let buf = '';
    stdioOut.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) stdioMsgs.push(JSON.parse(line));
      }
    });
    const stdioSess = mcpStdio.createMcpStdioSession({
      readable: stdioIn,
      writable: stdioOut,
      authFile,
      role: 'coordinator',
      serverName: coordSrvName,
    });
    stdioIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    stdioIn.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    stdioIn.end();
    await stdioSess.done;
    assert.equal(stdioMsgs[0].result.serverInfo.name, coordSrvName);
    assert.match(stdioMsgs[0].result.instructions, /DSH Swarm 协调员桥/);
    assert.deepEqual(
      stdioMsgs[1].result.tools.map((t) => t.name),
      ['swarm', 'read_board', 'post_message', 'swarm_wait']
    );

    // 尚未建板时：直接调 MCP swarm({ action: 'add' }) 惰性建群并混合拉起原生 + ACP Worker
    const addNative = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: { action: 'add', name: 'native-dev', brief: 'implement core', model: 'vendor/model-a' },
      },
    });
    assert.equal(addNative.status, 200);
    assert.equal(addNative.json.ok, true);
    assert.equal(addNative.json.result.added[0].name, 'native-dev');
    assert.equal(createdNative.length, 1);

    // Swarm Worker 会话必须被 chatTurnProvider 排除
    const nativeWorkerSid = addNative.json.result.added[0].sessionId;
    assert.equal(await providerFn({ sessionId: nativeWorkerSid }), null, '非协调员 Worker 不得挂载协调员 MCP');

    const addAcp = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: {
          action: 'add',
          name: 'acp-rev',
          brief: 'review core',
          model: 'agy-acp/stub-alpha-high',
          agy_mode: 'plan',
        },
      },
    });
    assert.equal(addAcp.status, 200);
    assert.equal(addAcp.json.ok, true);
    assert.equal(addAcp.json.result.added[0].backend, 'agy-acp');
    await waitFor(() => agyAcp.turnCalls.length >= 1);

    // ACP 协调员传 fork: true 或 fork: 'coordinator' 必须明确报错拒绝（无论派生原生还是 ACP）
    for (const forkVal of [true, 'coordinator']) {
      const forkDenied = await httpPostJson({
        url: auth.url,
        token: auth.token,
        body: {
          tool: 'swarm',
          arguments: { action: 'add', name: 'forked-w', brief: 'x', model: 'vendor/model-a', fork: forkVal },
        },
      });
      assert.equal(forkDenied.status, 400);
      assert.match(forkDenied.json.error, /不支持 fork/);
    }

    // 轮次结束 dispose() 必须吊销 Token 并删除 auth 文件
    ext1.dispose();
    assert.equal(fs.existsSync(authFile), false);
    const afterDisposeRpc = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: { tool: 'read_board', arguments: { status: true } },
    });
    assert.equal(afterDisposeRpc.status, 401);

    // (C) /swarm <任务> 在 ACP 主会话上不拦截、agent/pre-step 不提前吞掉、prepareAcpCoordinatorTurn 注入协调员前言
    const cmd = registeredCommands.get('swarm');
    const cmdRes = cmd.handler({ agent: coordAgent, rawInput: '并行改造模块 A 和 B', attachments: [] });
    assert.equal(cmdRes.kind, 'success');
    const queuedUserMsg = followups.find((m) => m?.source?.kind === 'user');
    assert.ok(queuedUserMsg);
    // 模拟宿主 agent/pre-step 先运行：对 agy-acp 路由必须跳过，保留 pendingCommandInjections
    const preStepResult = controller.consumeCommandSkillInjectionForStep(coordAgent, [queuedUserMsg], [queuedUserMsg]);
    assert.equal(preStepResult, null, 'ACP 路由下 agent/pre-step 不得抢先消费 /swarm 注入');
    assert.equal(controller.pendingCommandInjections.has(queuedUserMsg.id), true);

    mappedAcpSessions.add('coord-acp-main');
    const extSlash = await providerFn({
      sessionId: 'coord-acp-main',
      agent: coordAgent,
      planMode: false,
      messages: [queuedUserMsg],
    });
    assert.ok(extSlash.promptPreamble.includes('<swarm_acp_coordinator>'));
    assert.ok(extSlash.promptPreamble.includes(coordSrvName));
    // buildAgyCoordinatorPreamble 的 /swarm 分支须明确派单、终端代跑和停机核验职责。
    assert.match(extSlash.promptPreamble, /派单 brief 须自包含.*绝对路径.*可写范围.*验收与验证负责人/);
    assert.match(extSlash.promptPreamble, /不默认承担终端测试.*交具备终端能力的原生成员或协调员兼任/);
    assert.match(extSlash.promptPreamble, /`status`.*先查 `members\[\]\.state`.*`last_error`.*`last_post_seq`/);
    assert.equal(controller.pendingCommandInjections.has(queuedUserMsg.id), false, '消费后必须清除待注入标记');
    extSlash.dispose();
  } finally {
    for (const fn of disposers.reverse()) await fn();
    await controller.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 18. swarm_wait / add(wait:true) parked、防丢门铃、Worker 403 与 [done] */
/* ------------------------------------------------------------------ */

test('18. ACP 协调员 swarm_wait / add(wait:true) 返回 parked_for_acp、忙碌防丢门铃、Worker 403、未加载拦截与 [done] 结项清理', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-acp-wait-'));
  let releaseAcpWorker = null;
  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      await new Promise((resolve) => {
        releaseAcpWorker = resolve;
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        ok: false,
        status: 'cancelled',
        acpSessionId: 'acp-long-1',
        text: '',
        thinking: '',
        stopReason: 'cancelled',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });

  const followups = [];
  const injects = [];
  let coordLoaded = true;
  const coordAgent = {
    id: 'coord-wait-1',
    status: 'running',
    cwd: baseDir,
    session: { id: 'coord-wait-1', header: { id: 'coord-wait-1', cwd: baseDir } },
    model: { current: () => ({ provider: 'agy-acp', model: 'stub-alpha-high' }) },
    followup(msg) {
      followups.push(msg);
    },
    inject(msg) {
      injects.push(msg);
    },
  };
  const agentsMap = new Map([['coord-wait-1', coordAgent]]);
  const listeners = new Map();
  const ctx = {
    agyAcp,
    llm: {
      async listProviders() {
        return ['vendor'];
      },
      async listModels() {
        return [{ id: 'model-a', name: 'Model A' }];
      },
    },
    agents: {
      get: (id) => {
        if (id === 'coord-wait-1' && !coordLoaded) return null;
        return agentsMap.get(id) || null;
      },
      async create(opts) {
        const childId = opts.sessionId;
        const child = {
          id: childId,
          status: 'idle',
          cwd: baseDir,
          session: {
            id: childId,
            header: { id: childId, cwd: baseDir },
            append() {},
            snapshotEvents: () => [],
          },
          model: { current: () => ({ provider: 'vendor', model: 'model-a' }), async select() {} },
          followup() {},
          cancel() {},
        };
        agentsMap.set(childId, child);
        return { agent: child, dispose: async () => {} };
      },
    },
    workingDirectory: { get: (s) => s?.header?.cwd || baseDir },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    planMode: { get: () => ({ active: false }) },
    on(ev, fn) {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
      return () => {};
    },
    get(name) {
      return this[name];
    },
  };

  const { controller } = swarm.apply(ctx, { baseDir });
  try {
    const ext = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-wait-1',
      agent: coordAgent,
      planMode: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'run team' }], source: { kind: 'user' } }],
    });
    const authFile = ext.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
    const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));

    // 1. add({ wait: true }) 在 ACP 桥下返回 parked_for_acp: true，不抛缺少 exec.concludeTurn；
    // 且因 coordAgent.status === 'running'，协调员在看板保持 working（不提前切 waiting 击穿忙碌保护）
    const addWaitRes = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: {
          action: 'add',
          name: 'w-native',
          brief: 'do slice',
          model: 'vendor/model-a',
          wait: true,
          wait_for: ['w-native'],
        },
      },
    });
    assert.equal(addWaitRes.status, 200);
    assert.equal(addWaitRes.json.result.status, 'parked');
    assert.equal(addWaitRes.json.result.waiting, true);
    assert.equal(addWaitRes.json.result.parked_for_acp, true);
    assert.deepEqual(addWaitRes.json.result.wait_for, ['w-native']);
    assert.ok(typeof addWaitRes.json.result.next_step === 'string' && addWaitRes.json.result.next_step.length > 0);
    const store = controller.stores.getOrLoadStore('coord-wait-1');
    assert.equal(
      store.getMember('coordinator').state,
      'working',
      'ACP 协调员本轮仍在 running 时，add(wait:true) 必须保持 working 避免提前唤醒竞态'
    );

    // 2. 单独调用 swarm_wait（且省略 since）同样返回 parked_for_acp: true 且保持 working
    const waitRes = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: { tool: 'swarm_wait', arguments: { mentions_only: true } },
    });
    assert.equal(waitRes.status, 200);
    assert.equal(waitRes.json.result.status, 'parked');
    assert.equal(waitRes.json.result.parked_for_acp, true);
    assert.equal(waitRes.json.result.waiting, true);
    assert.equal(
      store.getMember('coordinator').state,
      'working',
      'ACP 协调员本轮仍在 running 时，swarm_wait 必须保持 working 直至转 idle'
    );

    // 3. 忙碌窗口门铃防丢失（无任何手工改状态补丁！）：Worker 在本轮收尾窗口内 @coordinator
    // 必须落 pendingWakeup、不得走 live.inject、不得提前推进 lastReadSeq 或提前 followup
    const nativeWorkerSid = addWaitRes.json.result.added[0].sessionId;
    const workerAgent = agentsMap.get(nativeWorkerSid);
    await controller.executePostMessageTool({ text: '@coordinator 汇报结果' }, { agent: workerAgent });

    assert.equal(injects.length, 0, 'ACP 协调员忙碌窗口严禁调用无效 live.inject');
    assert.equal(followups.length, 0, '协调员本轮尚未结束时不得提前 followup 消费门铃');
    assert.equal(store.getMember('coordinator').pendingWakeup, true, '必须持久标记 pendingWakeup');

    // 本轮结束变 idle -> handleMemberIdle 补发唤醒，且 relay 消息通过 isCoordinatorRelayMessageForSession
    coordAgent.status = 'idle';
    controller.handleMemberIdle('coord-wait-1');
    await waitFor(() => followups.length >= 1);
    const wakeMsg = followups[0];
    assert.equal(
      swarm.isCoordinatorRelayMessageForSession(wakeMsg, 'coord-wait-1'),
      true,
      '唤醒消息必须携带 senderSessionId=coordinatorSessionId 且满足 relay 白名单'
    );
    assert.match(wakeMsg.content[0].text, /parked/, 'ACP 协调员唤醒文案应包含 parked 休眠提示');

    // 4. Worker Token 调 swarm / swarm_wait 必须返回 403
    await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: { action: 'add', name: 'w-acp', brief: 'long job', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      },
    });
    await waitFor(() => agyAcp.turnCalls.length >= 1);
    const workerAuthFile = agyAcp.turnCalls[0].mcpServers[0].env.find(
      (e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE'
    ).value;
    const workerAuth = JSON.parse(fs.readFileSync(workerAuthFile, 'utf8'));
    for (const forbiddenTool of ['swarm', 'swarm_wait']) {
      const r = await httpPostJson({
        url: workerAuth.url,
        token: workerAuth.token,
        body: { tool: forbiddenTool, arguments: { action: 'status' } },
      });
      assert.equal(r.status, 403, `Worker Token 调 ${forbiddenTool} 必须返回 403`);
    }

    // 5. coordAgent 未加载时，桥调用 swarm / read_board / post_message 均必须报错而非静默放行
    coordLoaded = false;
    for (const [tool, toolArgs] of [
      ['swarm', { action: 'status' }],
      ['read_board', { status: true }],
      ['post_message', { text: 'unloaded post' }],
    ]) {
      const unloadedRes = await httpPostJson({
        url: auth.url,
        token: auth.token,
        body: { tool, arguments: toolArgs },
      });
      assert.equal(unloadedRes.status, 400, `coordAgent 未加载时 ${tool} 必须报错`);
      assert.match(unloadedRes.json.error, /未加载/);
    }
    coordLoaded = true;

    // 6. 先通过桥 kill w-native，再由协调员发 [done]：完整结项清理（停 monitor / stopWorker / 释放锁 / 返回 done: true）
    const killNativeRes = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: { tool: 'swarm', arguments: { action: 'kill', name: 'w-native' } },
    });
    assert.equal(killNativeRes.status, 200);
    assert.equal(killNativeRes.json.result.status, 'killed');

    const doneRes = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: { tool: 'post_message', arguments: { text: '[done] 全部结项' } },
    });
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.json.result.done, true);
    assert.equal(doneRes.json.result.marked_done, true);
    assert.equal(store.state.done, true);
    assert.ok(agyAcp.stopCalls.length >= 1, '[done] 必须通知 agyAcp.stopWorker 停止活跃 ACP 队友');
    assert.equal(store.lockHeld, false, '[done] 无活跃成员后必须释放写锁');

    // [done] 后再发帖必须返回 409
    const latePost = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: { tool: 'post_message', arguments: { text: 'late after done' } },
    });
    assert.equal(latePost.status, 409);

    // 7. workspace/session-stop 必须吊销协调员 grant（即使尚未建板）
    const ext2 = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-no-store-stop',
      agent: { id: 'coord-no-store-stop', session: { id: 'coord-no-store-stop' } },
      planMode: false,
      messages: [],
    });
    const authFile2 = ext2.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
    assert.equal(fs.existsSync(authFile2), true);
    for (const fn of listeners.get('workspace/session-stop') || []) {
      fn({ sessionId: 'coord-no-store-stop' });
    }
    assert.equal(fs.existsSync(authFile2), false, 'workspace/session-stop 必须立即吊销协调员 grant');
    ext.dispose();
  } finally {
    releaseAcpWorker?.();
    await controller.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 19. /plan 与 read-only 防借刀提权 + 原生↔ACP 主模型热切换续接          */
/* ------------------------------------------------------------------ */

test('19. /plan 与 read-only 防借刀派生写权限原生/ACP Worker，以及原生↔ACP 主模型热切换续接同一留言板', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-acp-sec-'));
  const mappedAcpSessions = new Set();
  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => ({
      ok: true,
      status: 'completed',
      acpSessionId: opts.acpSessionId || 'acp-sec-w',
      text: '[noop]',
      thinking: '',
      stopReason: 'end_turn',
      deniedActions: [],
      toolCount: 0,
      turnUsageSummary: null,
    }),
  });
  agyAcp.hasMappedAcpSession = (sid) => mappedAcpSessions.has(sid);

  const state = { sandboxMode: 'workspace-write', planMode: true };
  let coordRoute = { provider: 'agy-acp', model: 'stub-alpha-high' };
  const childEventsByName = new Map();
  const coordAgent = {
    id: 'coord-sec-1',
    status: 'idle',
    cwd: baseDir,
    session: { id: 'coord-sec-1', header: { id: 'coord-sec-1', cwd: baseDir } },
    model: { current: () => coordRoute },
    followup() {},
  };
  const agentsMap = new Map([['coord-sec-1', coordAgent]]);
  const ctx = {
    agyAcp,
    llm: {
      async listProviders() {
        return ['vendor'];
      },
      async listModels() {
        return [{ id: 'model-a', name: 'Model A' }];
      },
    },
    agents: {
      get: (id) => agentsMap.get(id) || null,
      async create(opts) {
        const events = [];
        const child = {
          id: opts.sessionId,
          status: 'idle',
          cwd: baseDir,
          session: {
            id: opts.sessionId,
            header: { id: opts.sessionId, cwd: baseDir },
            append(type, data) {
              events.push({ type, data });
            },
            snapshotEvents: () => [...events],
          },
          model: { current: () => ({ provider: 'vendor', model: 'model-a' }), async select() {} },
          followup() {},
          cancel() {},
        };
        if (typeof opts.setup === 'function') {
          await opts.setup({ get: (n) => ctx[n], on() {} }, child);
        }
        const desc = events.find((e) => e.type === 'subagent/descriptor');
        if (desc?.data?.label) childEventsByName.set(desc.data.label, events);
        agentsMap.set(opts.sessionId, child);
        return { agent: child, dispose: async () => {} };
      },
    },
    workingDirectory: { get: (s) => s?.header?.cwd || baseDir },
    sandboxPolicy: { resolve: () => ({ mode: state.sandboxMode }) },
    planMode: { get: () => ({ active: state.planMode }) },
    get(name) {
      return this[name];
    },
  };

  const controller = new swarm.SwarmHostController(ctx, { baseDir });
  try {
    // (A) /plan 开启时签发快照 { planMode: true, sandboxMode: 'workspace-write' }
    const extPlan = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: true,
      messages: [],
    });
    const authFile = extPlan.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
    const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));

    // 即使轮次中宿主 planMode 切回 false、sandboxMode 放宽到 danger-full-access，securitySnapshot 仍单调收紧！
    state.planMode = false;
    state.sandboxMode = 'danger-full-access';

    // 1. 借刀派生原生 Worker -> 必须被单调锁死为 sandbox/mode = 'read-only'
    const nativeInPlan = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: { action: 'add', name: 'native-in-plan', brief: 'try edit', model: 'vendor/model-a' },
      },
    });
    assert.equal(nativeInPlan.status, 200);
    const nativeEvents = childEventsByName.get('native-in-plan') || [];
    const sbEvent = nativeEvents.find((e) => e.type === 'sandbox/mode');
    assert.ok(sbEvent, '原生 Worker 必须写入 sandbox/mode 安全事件');
    assert.equal(sbEvent.data.mode, 'read-only', '/plan 下派生原生 Worker 必须锁死 read-only 杜绝借刀写盘');

    // 2. 派生 ACP Worker：显式 accept-edits 被拒；未传则强制 plan
    const acpEscalate = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: {
          action: 'add',
          name: 'acp-escalate',
          brief: 'try edit',
          model: 'agy-acp/stub-alpha-high',
          agy_mode: 'accept-edits',
        },
      },
    });
    assert.equal(acpEscalate.status, 400);
    assert.match(acpEscalate.json.error, /Plan 模式.*越权/);

    const acpSafe = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: { action: 'add', name: 'acp-safe', brief: 'audit', model: 'agy-acp/stub-alpha-high' },
      },
    });
    assert.equal(acpSafe.status, 200);
    assert.equal(acpSafe.json.result.added[0].agy_mode, 'plan');
    await waitFor(() => agyAcp.turnCalls.length >= 1);

    // 3. 在同一 Plan 快照下调用 swarm{action:'model', agy_mode:'accept-edits'} 同样被拒
    const store = controller.stores.getOrLoadStore('coord-sec-1');
    await waitFor(() => store.getMember('acp-safe').state === 'waiting');
    const switchEscalate = await httpPostJson({
      url: auth.url,
      token: auth.token,
      body: {
        tool: 'swarm',
        arguments: {
          action: 'model',
          name: 'acp-safe',
          model: 'agy-acp/stub-beta-low',
          agy_mode: 'accept-edits',
        },
      },
    });
    assert.equal(switchEscalate.status, 400);
    assert.match(switchEscalate.json.error, /Plan 模式.*越权/);
    extPlan.dispose();

    // (B) 原生 ↔ ACP 主模型热切换续接同一留言板
    state.planMode = false;
    state.sandboxMode = 'workspace-write';
    // 先切到原生主模型并直接调原生工具（记录 _lastCoordinatorRouteEngine = 'dsh'）
    coordRoute = { provider: 'vendor', model: 'model-a' };
    const nativeStatus = await controller.executeSwarmTool({ action: 'status' }, { agent: coordAgent });
    assert.equal(nativeStatus.coordinator_session_id, 'coord-sec-1');
    assert.ok(nativeStatus.members.some((m) => m.name === 'native-in-plan'));

    // 热切回 ACP 主模型（且尚未映射 ACP 会话）-> 必须注入 <swarm_acp_coordinator_sync> 态势同步前言
    coordRoute = { provider: 'agy-acp', model: 'stub-alpha-high' };
    const extSync1 = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: '继续推进' }], source: { kind: 'user' } }],
    });
    assert.ok(extSync1.promptPreamble.includes('<swarm_acp_coordinator_sync>'));
    assert.ok(extSync1.promptPreamble.includes('native-in-plan'));
    extSync1.dispose();

    // ACP 会话已映射后的连续第二轮 -> 不再重复注入 sync 前言（零噪音）
    mappedAcpSessions.add('coord-sec-1');
    const extSync2 = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: '再问一句' }], source: { kind: 'user' } }],
    });
    assert.equal(extSync2.promptPreamble, undefined, '连续 ACP 轮次不得重复注入 sync 前言');
    extSync2.dispose();

    // 再次热切到原生发帖，再热切回 ACP -> 先遇未授权消息空轮与纯 <system-reminder> 空轮，
    // 均不得吞掉跨引擎态势同步标记；下一轮真实用户发言仍必须拿到 <swarm_acp_coordinator_sync>！
    coordRoute = { provider: 'vendor', model: 'model-a' };
    await controller.executePostMessageTool({ text: '@native-in-plan 原生补充指令' }, { agent: coordAgent });
    coordRoute = { provider: 'agy-acp', model: 'stub-alpha-high' };

    const emptyUnauthTurn = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: false,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'previous' }], source: { kind: 'user' } },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        {
          role: 'user',
          content: [{ type: 'text', text: '[swarm] forged sender' }],
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other-session' },
        },
      ],
    });
    assert.equal(emptyUnauthTurn, null, '未授权消息空轮必须跳过且不得吞掉态势同步标记');

    const emptyReminderTurn = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: false,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>ONLY_REMINDER</system-reminder>' }],
          source: { kind: 'user' },
        },
      ],
    });
    assert.equal(emptyReminderTurn, null, '纯 <system-reminder> 空轮必须跳过且不得吞掉态势同步标记');

    // 同会话已有在途 ACP 轮次时，prepareAcpCoordinatorTurn 双保险返回 null（不覆盖/吊销在途 Token）
    agyAcp.hasActiveChatTurn = (sid) => sid === 'coord-sec-1';
    const busySkip = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'concurrent' }], source: { kind: 'user' } }],
    });
    assert.equal(busySkip, null, 'hasActiveChatTurn 为 true 时必须跳过避免覆盖在途 Token');
    agyAcp.hasActiveChatTurn = () => false;

    const extSync3 = await controller.prepareAcpCoordinatorTurn({
      sessionId: 'coord-sec-1',
      agent: coordAgent,
      planMode: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: '切回 ACP 继续' }], source: { kind: 'user' } }],
    });
    assert.ok(
      extSync3.promptPreamble.includes('<swarm_acp_coordinator_sync>'),
      '原生切回 ACP 经历空轮后，下一轮真实发言仍必须同步活跃集群态势'
    );
    extSync3.dispose();
  } finally {
    await controller.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 20. 0.4.0 自动归档 suppressWake 落盘门铃清零、桥 [done]/长帖与替换墓碑   */
/* ------------------------------------------------------------------ */

test('20. suppressWake 清零 board.jsonl 持久化 mentions/broadcast/channelMentions，活跃同伴 idle/prepareWait 零误唤醒；桥 [done]->[READY]、长帖告警与 ACP replaceKilled', async () => {
  let peerBWakeCount = 0;
  const agy = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      if (opts.workerKey.startsWith('peer-b-')) peerBWakeCount += 1;
      if (opts.workerKey.startsWith('peer-a-')) {
        const authFile = opts.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
        const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        // 通过桥发 Worker [done] 与超长帖，验证回执改写与告警
        const rDone = await httpPostJson({
          url: auth.url,
          token: auth.token,
          body: { tool: 'post_message', arguments: { text: '@coordinator\n[done] 桥接完成' } },
        });
        assert.equal(rDone.status, 200);
        assert.equal(rDone.json.result.rewritten_done_to_ready, true);
        assert.ok(rDone.json.result.warning.includes('[READY]'));

        const rLong = await httpPostJson({
          url: auth.url,
          token: auth.token,
          body: { tool: 'post_message', arguments: { text: '@coordinator ' + 'x'.repeat(4600) } },
        });
        assert.equal(rLong.status, 200);
        assert.ok(rLong.json.result.warning.includes('.tmp/<task>/CONTRACT.md'));
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-pa-20',
          text: '',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 2,
          turnUsageSummary: null,
        };
      }
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-pb-20',
        text: '[noop]',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });
  const h = createSwarmHarness({ agyAcp: agy });
  try {
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'peer-a', brief: 'bridge check', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'peer-b', brief: 'idle check', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = h.controller.stores.getOrLoadStore(h.coordAgent.id);
    await waitFor(
      () => store.getMember('peer-a')?.state === 'waiting' && store.getMember('peer-b')?.state === 'waiting'
    );
    assert.equal(store.state.done, false);
    assert.ok(store.messages.some((m) => m.agent === 'peer-a' && m.text === '@coordinator\n[READY] 桥接完成'));

    // 创建专题频道并让 peer-b 订阅，验证 suppressWake: true 清除 @peer-b / @all / @#dev / @coordinator
    store.manageChannel('coordinator', { channelAction: 'create', channel: 'dev', topic: 'dev' });
    store.manageChannel('coordinator', { channelAction: 'subscribe', channel: 'dev', member: 'peer-b' });
    const peerB = store.getMember('peer-b');
    const cursorBefore = store.state.head;
    peerB.lastReadSeq = cursorBefore;
    peerB.state = 'working';
    store._persistState();

    const outcome = h.controller._autoArchiveAgyOutput(
      store,
      store.getMember('peer-a'),
      '收到 @peer-b @coordinator @all @#dev，附代码 `@peer-b` 原样保留',
      'peer-b',
      { suppressWake: true }
    );
    assert.deepEqual(outcome.message.mentions, [], 'suppressWake 落盘 mentions 必须为空数组');
    assert.equal(outcome.message.broadcast, false, 'suppressWake 落盘 broadcast 必须为 false');
    assert.deepEqual(outcome.message.channelMentions, [], 'suppressWake 落盘 channelMentions 必须为空数组');
    assert.ok(!outcome.message.text.replace(/`[^`]+`/g, '').includes('@peer-b'));
    assert.ok(outcome.message.text.includes('`@peer-b`'), '行内代码中的 @ 应保持原样');
    assert.equal(store.getMember('peer-b').pendingWakeup, false, '活跃同伴不得被标 pendingWakeup');

    // 验证 board.jsonl 持久化行本身 mentions/broadcast/channelMentions 均为零
    const persistedLines = fs
      .readFileSync(store.boardFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const persistedLast = persistedLines[persistedLines.length - 1];
    assert.equal(persistedLast.seq, outcome.message.seq);
    assert.deepEqual(persistedLast.mentions, []);
    assert.equal(persistedLast.broadcast, false);
    assert.deepEqual(persistedLast.channelMentions, []);

    // peer-b 转 idle 与调用 prepareWait 都绝不可被该静默归档帖唤醒
    const wakesBeforeIdle = peerBWakeCount;
    h.controller.handleMemberIdle(peerB.sessionId);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(peerBWakeCount, wakesBeforeIdle, 'handleMemberIdle 不得因静默归档帖唤醒同伴');
    const waitRes = store.prepareWait('peer-b', { since: cursorBefore, mentionsOnly: true });
    assert.equal(waitRes.action, 'park', 'prepareWait 不得被静默归档帖即时唤醒');

    // ACP 成员 kill 后使用 replaceKilled: true 归档旧记录并复用原名
    const oldPeerASession = store.getMember('peer-a').sessionId;
    await h.controller.executeSwarmTool({ action: 'kill', name: 'peer-a' }, h.execCoord);
    const reAdded = await h.controller.executeSwarmTool(
      {
        action: 'add',
        name: 'peer-a',
        brief: 'respawned',
        model: 'agy-acp/stub-alpha-high',
        agy_mode: 'plan',
        replaceKilled: true,
      },
      h.execCoord
    );
    assert.equal(reAdded.added[0].name, 'peer-a');
    assert.notEqual(reAdded.added[0].sessionId, oldPeerASession);
    const archivedA = store.state.members.find((m) => m.sessionId === oldPeerASession);
    assert.ok(archivedA && archivedA.killed && /^peer-a@killed-\d+/.test(archivedA.name));
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 21. quotaFallbackModels 配额耗尽/429 自动降级与单次重试边界             */
/* ------------------------------------------------------------------ */

test('21. quotaFallbackModels：外部 ACP 成员命中配额耗尽/429 时原地热切重试一次并落盘公告；二次失败止损且遵守黑白名单', async () => {
  // 纯函数判定：429/RESOURCE_EXHAUSTED/quota/配额耗尽 -> true；取消/普通网络错误 -> false
  assert.equal(swarm.isAgyQuotaExhaustedError({ status: 429, message: 'Too Many Requests' }, null), true);
  assert.equal(swarm.isAgyQuotaExhaustedError(null, { status: 'failed', error: 'RESOURCE_EXHAUSTED: quota exhausted' }), true);
  assert.equal(swarm.isAgyQuotaExhaustedError(new Error('配额耗尽，请稍后重试'), null), true);
  assert.equal(swarm.isAgyQuotaExhaustedError(new Error('ECONNRESET'), null), false);
  assert.equal(swarm.isAgyQuotaExhaustedError({ name: 'AbortError', message: '429' }, null), false);
  assert.equal(swarm.isAgyQuotaExhaustedError(null, { status: 'cancelled', error: '429' }), false);

  // 场景 A：首轮命中 429 -> 自动切换 stub-alpha-high -> stub-gamma-medium，重试一次成功并留 1 行 [配额自动降级] 公告
  const seenModelsA = [];
  const agyA = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      seenModelsA.push(opts.modelId);
      if (seenModelsA.length === 1) {
        return {
          ok: false,
          status: 'failed',
          acpSessionId: 'acp-q-1',
          text: '',
          thinking: '',
          stopReason: 'error',
          deniedActions: [],
          toolCount: 0,
          turnUsageSummary: null,
          error: 'HTTP 429 RESOURCE_EXHAUSTED: model quota exhausted',
        };
      }
      const authFile = opts.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
      const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      await httpPostJson({
        url: auth.url,
        token: auth.token,
        body: { tool: 'post_message', arguments: { text: '@coordinator [READY] 降级模型完成审查' } },
      });
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-q-1',
        text: '',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 1,
        turnUsageSummary: null,
      };
    },
  });
  const hA = createSwarmHarness({
    agyAcp: agyA,
    config: {
      quotaFallbackModels: {
        'agy-acp/stub-alpha-high': 'agy-acp/stub-gamma-medium',
      },
    },
  });
  try {
    await hA.controller.executeSwarmTool(
      { action: 'add', name: 'judge', brief: '审代码', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      hA.execCoord
    );
    const store = hA.controller.stores.getOrLoadStore(hA.coordAgent.id);
    await waitFor(() => store.getMember('judge')?.state === 'waiting');
    assert.deepEqual(seenModelsA, ['stub-alpha-high', 'stub-gamma-medium']);
    assert.equal(store.getMember('judge').model, 'stub-gamma-medium');
    assert.equal(store.getMember('judge').modelDisplay, 'agy-acp/stub-gamma-medium');
    const notice = store.messages.find((m) => m.text.startsWith('[配额自动降级]'));
    assert.ok(notice, '留言板必须留下 1 行 [配额自动降级] 系统记录');
    assert.deepEqual(notice.mentions, [], '配额降级系统记录不得误唤醒其他成员');
    assert.ok(store.messages.some((m) => m.agent === 'judge' && m.text.includes('降级模型完成审查')));
  } finally {
    await hA.cleanup();
  }

  // 场景 B：重试再次 429 -> 最多重试一次，止损落 stopped（绝不死循环）
  const seenModelsB = [];
  const agyB = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      seenModelsB.push(opts.modelId);
      throw new Error('HTTP 429 too many requests');
    },
  });
  const hB = createSwarmHarness({
    agyAcp: agyB,
    config: {
      quotaFallbackModels: {
        'agy-acp/stub-alpha-high': 'agy-acp/stub-gamma-medium',
        'agy-acp/stub-gamma-medium': 'agy-acp/stub-alpha-high',
      },
    },
  });
  try {
    await hB.controller.executeSwarmTool(
      { action: 'add', name: 'judge-b', brief: '审代码', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      hB.execCoord
    );
    const store = hB.controller.stores.getOrLoadStore(hB.coordAgent.id);
    await waitFor(() => store.getMember('judge-b')?.state === 'stopped');
    assert.deepEqual(seenModelsB, ['stub-alpha-high', 'stub-gamma-medium'], '单轮最多自动降级重试 1 次');
    assert.match(store.getMember('judge-b').lastError, /429/);
  } finally {
    await hB.cleanup();
  }

  // 场景 C：降级目标在 blockedModels 黑名单中 -> 严禁绕过权限策略，不切换不重试
  const seenModelsC = [];
  const agyC = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      seenModelsC.push(opts.modelId);
      throw new Error('429 RESOURCE_EXHAUSTED');
    },
  });
  const hC = createSwarmHarness({
    agyAcp: agyC,
    config: {
      blockedModels: ['agy-acp/stub-gamma-medium'],
      quotaFallbackModels: {
        'agy-acp/stub-alpha-high': 'agy-acp/stub-gamma-medium',
      },
    },
  });
  try {
    await hC.controller.executeSwarmTool(
      { action: 'add', name: 'judge-c', brief: '审代码', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      hC.execCoord
    );
    const store = hC.controller.stores.getOrLoadStore(hC.coordAgent.id);
    await waitFor(() => store.getMember('judge-c')?.state === 'stopped');
    assert.deepEqual(seenModelsC, ['stub-alpha-high'], '黑名单目标绝不得被自动降级绕过');
    assert.equal(store.getMember('judge-c').model, 'stub-alpha-high');
  } finally {
    await hC.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 22. 外部 ACP 桥超长帖自动落盘 attachments/seq-<n>.md 与尾部门铃保留     */
/* ------------------------------------------------------------------ */

test('22. ACP 桥 _bridgePostMessage 超长帖自动落盘返回 offloaded/attachment_path/original_length 且保留尾部 @ 唤醒', async () => {
  let bridgeReceipt = null;
  let peerBWoken = false;
  const agy = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      if (opts.workerKey.startsWith('acp-b-')) {
        peerBWoken = true;
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-b-22',
          text: '[noop]',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 0,
          turnUsageSummary: null,
        };
      }
      if (opts.workerKey.startsWith('acp-a-')) {
        const authFile = opts.mcpServers[0].env.find((e) => e.name === 'DSH_SWARM_BRIDGE_AUTH_FILE').value;
        const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        const huge = '```md\n' + '长报告正文段落。'.repeat(1600) + '\n```\n请 @acp-b 复核尾部内容';
        assert.ok(huge.length > 12000);
        const resp = await httpPostJson({
          url: auth.url,
          token: auth.token,
          body: { tool: 'post_message', arguments: { text: huge } },
        });
        assert.equal(resp.status, 200);
        bridgeReceipt = resp.json.result;
        return {
          ok: true,
          status: 'completed',
          acpSessionId: 'acp-a-22',
          text: '',
          thinking: '',
          stopReason: 'end_turn',
          deniedActions: [],
          toolCount: 1,
          turnUsageSummary: null,
        };
      }
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-other-22',
        text: '[noop]',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });
  const h = createSwarmHarness({ agyAcp: agy });
  try {
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-b', brief: '待命复核', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = h.controller.stores.getOrLoadStore(h.coordAgent.id);
    await waitFor(() => store.getMember('acp-b')?.state === 'waiting');
    peerBWoken = false;

    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-a', brief: '产出超长报告', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    await waitFor(() => bridgeReceipt !== null && peerBWoken === true, 3000);

    assert.equal(bridgeReceipt.offloaded, true);
    assert.ok(bridgeReceipt.original_length > 12000);
    assert.ok(
      typeof bridgeReceipt.attachment_path === 'string' &&
        fs.existsSync(diskAttachment(bridgeReceipt.attachment_path))
    );
    assert.ok(bridgeReceipt.warning.includes('已自动落盘'));
    assert.ok(!bridgeReceipt.warning.includes('.tmp/<task>/CONTRACT.md'));
    assert.ok(bridgeReceipt.woken.includes('acp-b'));
    const fullDisk = fs.readFileSync(diskAttachment(bridgeReceipt.attachment_path), 'utf8');
    assert.ok(fullDisk.includes('请 @acp-b 复核尾部内容'));
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 23. 外部 ACP 成员连续 3 轮执行失败 error_streak 累进至 3 + [noop] 归零 */
/* ------------------------------------------------------------------ */

test('23. ACP 成员连续 3 轮执行失败真实累进 error_streak 至 3（开跑不早清），[noop] 无错静默结轮后成员与顶层双双归零', async () => {
  let attempt = 0;
  const agy = new ContractAgyAcpStub({
    turnHandler: async () => {
      attempt += 1;
      if (attempt <= 3) {
        throw new Error('upstream 503 service unavailable');
      }
      return {
        ok: true,
        status: 'completed',
        acpSessionId: 'acp-flaky-23',
        text: '[noop]',
        thinking: '',
        stopReason: 'end_turn',
        deniedActions: [],
        toolCount: 0,
        turnUsageSummary: null,
      };
    },
  });
  const h = createSwarmHarness({ agyAcp: agy });
  try {
    await h.controller.executeSwarmTool(
      { action: 'add', name: 'acp-flaky', brief: '执行任务', model: 'agy-acp/stub-alpha-high', agy_mode: 'plan' },
      h.execCoord
    );
    const store = h.controller.stores.getOrLoadStore(h.coordAgent.id);

    // 第 1 轮失败 -> error_streak = 1
    await waitFor(() => attempt === 1 && store.getMember('acp-flaky')?.state === 'stopped');
    let st = store.readBoard('coordinator', { status: true });
    assert.equal(st.error_streak, 1);
    assert.equal(st.members.find((m) => m.name === 'acp-flaky').error_streak, 1);

    // 第 2、3 轮经 post_message 再次唤醒并连续失败 -> 真实累进至 2、3（绝不被开跑入口提前清零）
    for (const expected of [2, 3]) {
      await h.controller.executePostMessageTool({ text: `@acp-flaky 再次尝试 #${expected}` }, h.execCoord);
      await waitFor(() => attempt === expected && store.getMember('acp-flaky')?.state === 'stopped');
      st = store.readBoard('coordinator', { status: true });
      assert.equal(st.members.find((m) => m.name === 'acp-flaky').error_streak, expected);
      assert.equal(st.error_streak, expected);
    }

    // 第 4 轮以 [noop] 无错静默结轮（未发帖）-> 成员与顶层 error_streak 均归零（P0-1）
    await h.controller.executePostMessageTool({ text: '@acp-flaky 最终核验' }, h.execCoord);
    await waitFor(() => attempt === 4 && store.getMember('acp-flaky')?.state === 'waiting');
    st = store.readBoard('coordinator', { status: true });
    assert.equal(st.members.find((m) => m.name === 'acp-flaky').error_streak, undefined);
    assert.equal(st.error_streak, 0, 'ACP 成员 [noop] 恢复后顶层 error_streak 必须归零');
  } finally {
    await h.cleanup();
  }
});
