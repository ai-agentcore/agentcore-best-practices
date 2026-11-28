import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { endpoint } from '../dist/endpoint/server.js';
import { HarnessRuntime } from '../dist/dsh-adapter/harness.js';
import { endpointIdentity } from '../dist/endpoint/identity.js';

test('AG-UI tool events, OpenAI JSON, and cancellation use the same DSH host', { timeout: 120000 }, async () => {
  const holding = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const model = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const messages = JSON.stringify(body.messages);
    if (messages.includes('hold-this-request')) {
      res.on('close', disconnected.resolve);
      holding.resolve();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
      id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (messages.includes('duplicate-charge') && !body.messages.some(m => m.role === 'tool')) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_dispatch', type: 'function',
        function: { name: 'skill', arguments: '{"name":"dispatch"}' } }] }, null);
      send({}, 'tool_calls');
    } else {
      const tool = body.messages.find(m => m.role === 'tool');
      const answer = tool ? (JSON.stringify(tool).includes('FIN-27') ? 'FIN-27' : 'no mapping') : 'other session ok';
      send({ role: 'assistant', content: answer }, null);
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-http-'));
  const settings = { model: 'test', url: 'http://127.0.0.1:' + model.address().port + '/v1', headers: async () => ({}),
    instruction: 'Use dispatch.', skillDirs: [resolve('tests/fixtures/skills')], workspace: join(dir,'work'), backupRoot: join(dir,'durable') };
  const app = endpoint(new HarnessRuntime(settings), endpointIdentity({ DSH_OWNER_ID: 'test-user' }));
  const base = await app.server.start({ port: 0, hostname: '127.0.0.1' });
  const post = (path, body, signal) => fetch(new URL(path, base), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  const agui = (text, thread) => ({ threadId: thread, runId: randomUUID(), context: [], tools: [], state: {}, forwardedProps: {},
    messages: [{ role: 'user', id: randomUUID(), content: text }] });
  const abort = new AbortController();
  try {
    const stalled = post('/ag-ui/agent', agui('hold-this-request', 'A'), abort.signal).then(r => r.text()).catch(() => {});
    await holding.promise;
    const other = await post('/openai/v1/chat/completions', { model:'agentcore', messages:[{role:'user',content:'hello'}],stream:false });
    assert.equal((await other.json()).choices[0].message.content, 'other session ok');
    abort.abort();
    await Promise.all([stalled, disconnected.promise]);
    const result = await post('/ag-ui/agent', agui('duplicate-charge','B'));
    const events = (await result.text()).split('\n').filter(row => row.startsWith('data:')).map(row => JSON.parse(row.slice(5)));
    assert.ok(events.some(e => e.type === 'TOOL_CALL_START' && e.toolCallName === 'skill'));
    assert.ok(events.some(e => e.type === 'TOOL_CALL_RESULT'));
    assert.equal(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.delta).join(''), 'FIN-27');
    assert.ok(events.some(e => e.type === 'RUN_FINISHED'));
    const followup = await post('/ag-ui/agent', agui('Which queue did the Skill return?', 'B'));
    const followupEvents = (await followup.text()).split('\n').filter(row => row.startsWith('data:')).map(row => JSON.parse(row.slice(5)));
    assert.equal(followupEvents.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.delta).join(''), 'FIN-27');
  } finally {
    abort.abort();
    model.closeAllConnections();
    await app.stop();
    model.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('main binds to loopback by default and honors the platform listen address', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-listen-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const hostname of [undefined, '0.0.0.0']) {
    const env = { PATH: process.env.PATH, HOME: root, PORT: '0', DSH_OWNER_ID: 'fixture',
      DSH_BACKUP_ROOT: root, AGENTCORE_MODEL_NAME: 'fixture', DSH_DIRECT_MODEL_KEY: 'fixture',
      DSH_DIRECT_MODEL_URL: 'http://127.0.0.1:1/v1' };
    if (hostname) env.DSH_LISTEN_HOST = hostname;
    const child = spawn(process.execPath, ['dist/main.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      let address;
      for await (const line of createInterface({ input: child.stdout })) {
        if (line.startsWith('DSH endpoint ready')) {
          address = new URL(line.split(' ').at(-1));
          break;
        }
      }
      assert.equal(address?.hostname, hostname ?? '127.0.0.1');
      assert.equal((await fetch('http://127.0.0.1:' + address.port + '/readyz')).status, 200);
    } finally {
      child.kill('SIGTERM');
      await closed;
    }
  }
});
