import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endpoint } from '../dist/endpoint/server.js';
import { HarnessRuntime } from '../dist/dsh-adapter/harness.js';
import { endpointIdentity } from '../dist/endpoint/identity.js';

test('memory failures leave committed runs successful and replayable after restart', { timeout: 90000 }, async () => {
  let calls = 0, recalls = 0, records = 0;
  const model = createServer(async (req, res) => {
    for await (const chunk of req) { /* drain request */ }
    calls++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'answer-' + calls }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'test', model: 'test', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const root = await mkdtemp(join(tmpdir(), 'dsh-retry-'));
  let headersAvailable = true;
  const settings = { model: 'test', url: 'http://127.0.0.1:' + model.address().port + '/v1',
    headers: async () => {
      assert.ok(headersAvailable, 'replay must not request model credentials');
      return {};
    }, instruction: 'Reply.', skillDirs: [],
    workspace: join(root, 'work'), backupRoot: join(root, 'backup') };
  const memory = {
    async recall() { recalls++; throw new Error('memory read unavailable'); },
    async record() { records++; throw new Error('memory write unavailable'); },
  };
  let app = endpoint(new HarnessRuntime({ ...settings, memory: () => memory }), endpointIdentity({ DSH_OWNER_ID: 'alice' }));
  let url;
  const start = async () => { url = await app.server.start({ port: 0, hostname: '127.0.0.1' }); };
  const send = async (runId, content) => {
    const res = await fetch(new URL('/ag-ui/agent', url), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ threadId: 'thread', runId, messages: [{ role: 'user', id: runId, content }],
        tools: [], context: [], state: {}, forwardedProps: {} }) });
    const events = (await res.text()).split('\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)));
    return [events.at(-1)?.type, events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.delta).join('')];
  };
  try {
    await start();
    assert.deepEqual(await send('a', 'first'), ['RUN_FINISHED', 'answer-1']);
    assert.deepEqual(await send('b', 'second'), ['RUN_FINISHED', 'answer-2']);
    await app.stop();
    app = endpoint(new HarnessRuntime({ ...settings, memory: () => memory }), endpointIdentity({ DSH_OWNER_ID: 'alice' }));
    await start();
    headersAvailable = false;
    assert.deepEqual(await send('a', 'first'), ['RUN_FINISHED', 'answer-1']);
    assert.deepEqual(await send('a', 'different'), ['RUN_ERROR', '']);
    assert.deepEqual([calls, recalls, records], [2, 2, 2]);
    const [session] = await readdir(settings.backupRoot);
    assert.deepEqual((await readdir(join(settings.backupRoot, session))).sort(), ['000000000001', '000000000002']);
  } finally {
    await app.stop();
    model.closeAllConnections();
    model.close();
    await rm(root, { recursive: true, force: true });
  }
});
