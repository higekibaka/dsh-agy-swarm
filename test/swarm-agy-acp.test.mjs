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

const swarm = require('../index.js');
const clientMod = require('../client.js');
const protocol = require('../src/protocol.js');
const { BoardStore } = require('../src/board-store.js');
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
    planMode: {
      get() {
        return { active: state.planMode };
      },
    },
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

    await waitFor(() => store.getMember('builder-auto').state !== 'working');
    h.state.sandboxMode = 'read-only';
    await h.controller.executePostMessageTool({ text: '@builder-auto 再检查一下' }, h.execCoord);
    await waitFor(() => agyAcp.turnCalls.length >= 4);
    assert.equal(agyAcp.turnCalls[3].mode, 'plan', '父会话收紧为 read-only 后，后续轮次必须实时夹逼到 plan');
    assert.equal(agyAcp.turnCalls[3].accessMode, 'read-only');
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
      body: { tool: 'swarm_wait', arguments: {} },
    });
    assert.equal(badTool.status, 400);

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
  let turnIndex = 0;

  const agyAcp = new ContractAgyAcpStub({
    turnHandler: async (opts) => {
      turnIndex += 1;
      // 校验 mcpServers 严格符合 #6 实测 schema（无 type 字段，env 为 [{ name, value }] 数组）
      assert.equal(Array.isArray(opts.mcpServers), true);
      assert.equal(opts.mcpServers.length, 1);
      const srv = opts.mcpServers[0];
      assert.equal(srv.name, 'dsh_swarm_bridge');
      assert.equal(Object.prototype.hasOwnProperty.call(srv, 'type'), false, 'mcpServers 不得含 type:"stdio"');
      assert.equal(Array.isArray(srv.env), true, 'env 必须是键值对象数组');
      const authEnv = srv.env.find((item) => item.name === 'DSH_SWARM_BRIDGE_AUTH_FILE');
      assert.ok(authEnv && typeof authEnv.value === 'string' && fs.existsSync(authEnv.value));
      seenAuthFiles.push(authEnv.value);

      // 校验 autoApproveToolNames 精确放行 mcp_dsh_swarm_bridge_*，绝不误放行其他工具
      assert.equal(typeof opts.autoApproveToolNames, 'function');
      assert.equal(opts.autoApproveToolNames('mcp_dsh_swarm_bridge_read_board'), true);
      assert.equal(opts.autoApproveToolNames('mcp_dsh_swarm_bridge_post_message'), true);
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

  // (D) /swarm 命令在 agy-acp 主聊天会话上必须直接报错且不入队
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
      assert.equal(res.kind, 'error');
      assert.match(res.text, /不能作为 Swarm 协调员/);
      assert.equal(followups.length, 0, '严禁向 AGY 主会话入队 /swarm 任务');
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
