import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localUserPool } from './user-pool.mjs';
import { ConfiguredHarness } from '../dist/agent-config.js';
import { endpoint } from '../dist/endpoint/server.js';
import { endpointIdentity } from '../dist/endpoint/identity.js';

test('user-scoped sessions, replay and memory follow the admitted model revision', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-users-'));
  const projection = join(root, 'env');
  const oldEnv = process.env.AGENTCORE_ENV_PATH;
  process.env.AGENTCORE_ENV_PATH = projection;
  t.after(async () => {
    if (oldEnv === undefined) delete process.env.AGENTCORE_ENV_PATH; else process.env.AGENTCORE_ENV_PATH = oldEnv;
    await rm(root, { recursive: true, force: true });
  });
  const publish = async (rev, memory, defaultThinking = false) => {
    const values = { AGENTCORE_MODEL_CONNECTION: 'link-' + rev, AGENTCORE_MODEL_NAME: 'model-' + rev,
      DSH_THINKING_LEVEL: rev === 'a' ? 'high' : 'low', DSH_CONTEXT_SIZE: rev === 'a' ? '65536' : '32768', DSH_MAX_TOKENS: rev === 'a' ? '48' : '32',
      DSH_AGENT_ID: 'agent', AGENTCORE_SKILLS: '[]' };
    if (defaultThinking) delete values.DSH_THINKING_LEVEL;
    if (memory) values.AGENTCORE_MEMORY_STORE = memory;
    await writeFile(projection + '.next', Object.entries(values).map(([k,v]) => 'export ' + k + '=' + v).join('\n'));
    await rename(projection + '.next', projection);
  };
  const calls = [], reads = [], writes = [], logs = [];
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    const labels = ['alice-first', 'bob-first', 'alice-next', 'bob-new-thread', 'without-memory', 'default-thinking'];
    const message = data.messages.findLast(m => m.role === 'user' && labels.includes(m.content));
    const label = message?.content ?? 'unexpected-input';
    calls.push({ data, path: req.url, headers: req.headers, label });
    if (label === 'alice-first') { held.resolve(); await release.promise; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, reason] of [[{ role: 'assistant', reasoning_content: 'reason' }, null], [{ content: 'answer-' + label }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', model: data.model, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const modelURL = 'http://127.0.0.1:' + upstream.address().port;
  const core = {
    async model(connection, { model }) {
      return { settings: { provider: 'openai', baseURL: modelURL + '/' + connection, model, maxTokens: 64 },
        descriptor: { contextSize: 131072 }, headers: async () => ({}) };
    },
    contextMemory(store) {
      return {
        async searchMemories(label, { scope }) {
          reads.push({ store, label, scope });
          const hit = writes.find(w => w.store === store && w.scope.userId === scope.userId);
          return { memories: hit ? [{ memory: { content: { text: 'recalled-' + hit.label } } }] : [] };
        },
        async createEvents(events, { scope }) {
          writes.push({ store, scope, label: events[0].data.content[0].text });
          return { results: events.map(() => ({ kind: 'stored' })) };
        },
      };
    },
  };
  const pool = await localUserPool(t, 'ws-test');
  const identity = endpointIdentity(pool.watConfig);
  const paths = { workspace: join(root, 'work'), backupRoot: join(root, 'backup') };
  let app, base;
  const start = async () => {
    app = endpoint(new ConfiguredHarness(core, paths), identity);
    base = await app.server.start({ hostname: '127.0.0.1', port: 0 });
  };
  t.after(async () => { release.resolve(); await app?.stop(); upstream.closeAllConnections(); upstream.close(); });
  const print = console.info.bind(console);
  t.mock.method(console, 'info', message => {
    if (message.startsWith('{')) logs.push(JSON.parse(message));
    print(message);
  });
  async function chat(user, label, protocol, runId = 'shared-run', thread = 'shared-thread') {
    const ag = protocol === 'agui';
    const messages = [{ role: 'user', id: 'm', content: label }];
    const payload = ag ? { threadId: thread, runId, messages, context: [], tools: [], state: {}, forwardedProps: {} }
      : { model: 'agentcore', messages, stream: true };
    const res = await fetch(new URL(ag ? '/ag-ui/agent' : '/openai/v1/chat/completions', base), { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentcore-workspace-id': 'ws-test', 'x-session-id': thread,
        'x-agentcore-accessor-wat': await pool.wat(user, { jti: label }) }, body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const frames = (await res.text()).split('\n').filter(x => x.startsWith('data:') && !x.includes('[DONE]')).map(x => JSON.parse(x.slice(5)));
    return frames.map(f => ag ? f.type === 'TEXT_MESSAGE_CONTENT' ? f.delta : '' : f.choices?.[0]?.delta?.content).join('');
  }
  await publish('a', 'store-A');
  await start();
  const old = chat('alice', 'alice-first', 'agui');
  await Promise.race([held.promise, old.then(answer => { throw new Error('Held model call already ended: ' + answer); })]);
  await publish('b', 'store-B');
  assert.equal(await chat('bob', 'bob-first', 'agui'), 'answer-bob-first');
  release.resolve();
  assert.equal(await old, 'answer-alice-first');
  assert.deepEqual(calls.map(c => [c.path, c.data.model, c.data.max_completion_tokens ?? c.data.max_tokens, c.data.reasoning_effort]), [
    ['/link-a/chat/completions', 'model-a', 48, 'high'], ['/link-b/chat/completions', 'model-b', 32, 'low'],
  ]);
  assert.ok(calls.every(c => !c.headers['x-agentcore-accessor-wat'] && !c.headers['x-agentcore-accessor-jwt']));
  const alice = writes.find(w => w.label === 'alice-first'), bob = writes.find(w => w.label === 'bob-first');
  assert.equal(alice.store, 'store-A');
  assert.equal(bob.store, 'store-B');
  assert.notEqual(alice.scope.userId, bob.scope.userId);
  assert.notEqual(alice.scope.sessionId, bob.scope.sessionId);
  await app.stop();
  await start();
  assert.equal(await chat('alice', 'alice-first', 'agui'), 'answer-alice-first');
  assert.deepEqual([calls.length, reads.length, writes.length], [2,2,2]);
  assert.equal(await chat('alice', 'alice-next', 'openai'), 'answer-alice-next');
  const restored = JSON.stringify(calls.at(-1).data.messages);
  assert.match(restored, /answer-alice-first/);
  assert.doesNotMatch(restored, /bob-first/);
  assert.equal(calls.at(-1).data.model, 'model-b');
  assert.equal(await chat('bob', 'bob-new-thread', 'openai', undefined, 'another'), 'answer-bob-new-thread');
  const recall = JSON.stringify(calls.at(-1).data.messages);
  assert.match(recall, /recalled-bob-first/);
  assert.doesNotMatch(recall, /alice-first|alice-next/);
  assert.equal(reads.at(-1).scope.userId, bob.scope.userId);
  await publish('b', undefined);
  assert.equal(await chat('bob', 'without-memory', 'openai'), 'answer-without-memory');
  await publish('b', undefined, true);
  assert.equal(await chat('bob', 'default-thinking', 'openai'), 'answer-default-thinking');
  assert.equal(calls.at(-1).data.reasoning_effort, undefined);
  assert.equal(reads.length, 4);
  assert.equal(writes.length, 4);
  const runs = logs.filter(e => e.event === 'dsh.run.started');
  assert.equal(runs.length, 6);
  assert.equal(runs[0].contextSize, 65536);
  assert.equal(runs[1].contextSize, 32768);
  assert.notEqual(runs[0].revision, runs[1].revision);
  assert.equal(logs.filter(e => e.event === 'dsh.run.replayed').length, 1);
  for (const run of runs) {
    assert.ok(run.recallMs >= 0);
    const same = e => e.runId === run.runId && e.session === run.session;
    assert.ok(logs.some(e => same(e) && e.event === 'dsh.run.first_reasoning'));
    assert.ok(logs.some(e => same(e) && e.event === 'dsh.run.first_text'));
  }
});
