/**
 * Real subprocess integration test (`npm run test:spawn`) for `src/mcp-stdio-entry.js`.
 *
 * Spawns `node src/mcp-stdio-entry.js` over real stdio pipes talking to a live
 * `SwarmMcpBridgeServer` on `127.0.0.1` for both worker (`read_board`, `post_message`)
 * and coordinator (`swarm`, `read_board`, `post_message`, `swarm_wait`) roles.
 * Kept isolated from `npm run test:sandbox` so strict Windows sandboxes with
 * `child_process.spawn` restrictions can run pure in-memory suites cleanly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { BoardStore } = require('../src/board-store.js');
const { SwarmMcpBridgeServer } = require('../src/mcp-bridge-server.js');
const swarm = require('../index.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STDIO_ENTRY = path.join(ROOT, 'src', 'mcp-stdio-entry.js');

function startStdioChild(args) {
  const child = spawn(process.execPath, [STDIO_ENTRY, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buf = '';
  const pending = new Map();
  let stderr = '';

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && pending.has(String(msg.id))) {
        const entry = pending.get(String(msg.id));
        pending.delete(String(msg.id));
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const key = String(id);
      const timer = setTimeout(() => {
        pending.delete(key);
        reject(new Error(`RPC timeout for ${method} (stderr=${stderr})`));
      }, 5000);
      pending.set(key, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const close = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 800);
    });

  return { child, rpc, close, getStderr: () => stderr };
}

test('spawn: mcp-stdio-entry.js worker & coordinator roles over real stdio pipes', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-swarm-spawn-'));
  const coordSessionId = 'coord-spawn-1';
  const store = new BoardStore(coordSessionId, { baseDir });
  store.ensureCoordinator({ provider: 'vendor', model: 'model-a' });
  store.registerMember({
    name: 'worker-spawn',
    sessionId: 'sess-spawn-w1',
    backend: 'agy-acp',
    provider: 'agy-acp',
    model: 'stub-model',
    agyMode: 'plan',
  });
  store.updateMemberAgyState('sess-spawn-w1', { activationEpoch: 1, activationCount: 1 });
  store.postMessage('coordinator', '@worker-spawn hello over stdio');

  const bridge = new SwarmMcpBridgeServer({
    baseDir,
    resolveStore: (id) => (id === coordSessionId ? store : null),
    onReadBoard: ({ store: s, callerName, args }) => s.readBoard(callerName, args || {}),
    onPostMessage: ({ store: s, authorName, args }) => {
      const outcome = s.postMessage(authorName, args.text, { channel: args.channel });
      return {
        status: 'posted',
        seq: outcome.message.seq,
        channel: outcome.message.channel,
        ...swarm.buildPostMessageReceiptNotes({
          rewrittenDoneTag: outcome.rewrittenDoneTag === true,
          textLength: outcome.message.text.length,
        }),
        head: outcome.head,
      };
    },
    onSwarm: ({ args }) => ({ ok: true, action: args?.action }),
    onSwarmWait: ({ args }) => ({ status: 'parked', since: args?.since ?? 0 }),
  });

  await bridge.ensureStarted();
  const workerGrant = bridge.issueTurnGrant({
    coordinatorSessionId: coordSessionId,
    memberName: 'worker-spawn',
    memberSessionId: 'sess-spawn-w1',
    activationEpoch: 1,
    role: 'worker',
  });
  const coordGrant = bridge.issueTurnGrant({
    coordinatorSessionId: coordSessionId,
    memberName: 'coordinator',
    memberSessionId: coordSessionId,
    activationEpoch: 0,
    role: 'coordinator',
  });

  const workerProc = startStdioChild(['--auth-file', workerGrant.authFilePath]);
  const coordProc = startStdioChild(['--role', 'coordinator', '--auth-file', coordGrant.authFilePath]);

  try {
    // 1. Worker stdio MCP: initialize -> tools/list (2 tools) -> post_message with [done] rewrite
    const wInit = await workerProc.rpc('w-1', 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(wInit.id, 'w-1');
    assert.ok(wInit.result?.serverInfo?.name);

    const wList = await workerProc.rpc(2, 'tools/list', {});
    assert.deepEqual(
      wList.result.tools.map((t) => t.name),
      ['read_board', 'post_message']
    );

    const wPost = await workerProc.rpc('w-3', 'tools/call', {
      name: 'post_message',
      arguments: { text: '@coordinator\n[done] stdio worker result' },
    });
    assert.equal(wPost.result?.isError, undefined);
    const wReceipt = JSON.parse(wPost.result.content[0].text);
    assert.equal(wReceipt.rewritten_done_to_ready, true);
    assert.ok(store.messages.some((m) => m.text === '@coordinator\n[READY] stdio worker result'));

    // 2. Coordinator stdio MCP: tools/list exposes 4 tools including replaceKilled schema
    const cList = await coordProc.rpc('c-1', 'tools/list', {});
    assert.deepEqual(
      cList.result.tools.map((t) => t.name),
      ['swarm', 'read_board', 'post_message', 'swarm_wait']
    );
    const swarmToolDef = cList.result.tools.find((t) => t.name === 'swarm');
    assert.equal(swarmToolDef.inputSchema.properties.replaceKilled.type, 'boolean');
  } finally {
    await workerProc.close();
    await coordProc.close();
    workerGrant.revoke();
    coordGrant.revoke();
    await bridge.close();
    store.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
