import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessRuntime } from '../dist/dsh-adapter/harness.js';

test('a warm session refreshes memory and credentials and recovers only committed turns', { timeout: 120000 }, async () => {
  const requests = [];
  const credentials = [];
  const holding = Promise.withResolvers();
  let bearer = 'first-test-key';
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    credentials.push(req.headers.authorization);
    if (JSON.stringify(body.messages.at(-1)).includes('uncommitted-cancel-marker')) {
      holding.resolve();
      return;
    }
    const response = requests.length === 1 ? 'ack' : 'restored';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
      id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    send({ role: 'assistant', content: response }, null);
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const root = await mkdtemp(join(tmpdir(), 'dsh-backup-test-'));
  let runtime, replica;
  try {
    const settings = { model: 'local-test', url: 'http://127.0.0.1:' + upstream.address().port + '/v1',
      headers: async () => ({ authorization: 'Bearer ' + bearer }), instruction: 'Reply in one word.',
      skillDirs: [resolve('tests/fixtures/skills')], workspace: join(root,'work'), backupRoot: join(root,'durable') };
    runtime = new HarnessRuntime(settings, 'owner');
    await runtime.prepare();
    const invoke = (input, memory = '') => runtime.run('thread', input, memory, AbortSignal.timeout(45000), () => {});
    assert.equal((await invoke('remember tape-329', 'memory plug-in sentinel')).answer, 'ack');
    const warm = await invoke('Repeat it?', 'second-round-memory');
    assert.equal(warm.reused, true);
    assert.match(JSON.stringify(requests[1].messages), /second-round-memory/);
    bearer = 'second-test-key';
    const rotated = await invoke('After rotating credentials');
    assert.equal(rotated.reused, false);
    assert.equal(credentials[2], 'Bearer second-test-key');
    assert.match(JSON.stringify(requests[2].messages), /Repeat it/);
    replica = new HarnessRuntime(settings, 'owner');
    const moved = await replica.run('thread', 'replica writes cobalt', '', AbortSignal.timeout(45000), () => {});
    assert.equal(moved.reused, false);
    const reloaded = await invoke('What did the other replica write?');
    assert.equal(reloaded.reused, false);
    assert.match(JSON.stringify(requests.at(-1).messages), /replica writes cobalt/);
    await runtime.close();
    runtime = new HarnessRuntime(settings, 'owner');
    assert.equal((await invoke('what was the marker?')).answer, 'restored');
    assert.match(JSON.stringify(requests[2].messages), /Repeat it/);
    assert.match(JSON.stringify(requests[0].messages), /dispatch/);
    assert.match(JSON.stringify(requests[0].messages), /memory plug-in sentinel/);
    assert.match(JSON.stringify(requests[1].messages), /remember tape-329/);
    assert.match(JSON.stringify(requests[1].messages), /ack/);
    const controller = new AbortController();
    const cancelled = assert.rejects(runtime.run('thread', 'uncommitted-cancel-marker', '', controller.signal, () => {}));
    await holding.promise;
    controller.abort();
    await cancelled;
    const afterCancel = await invoke('Resume the last successful turn');
    assert.equal(afterCancel.reused, false);
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /uncommitted-cancel-marker/);
    assert.match(JSON.stringify(requests.at(-1).messages), /replica writes cobalt/);
  } finally {
    await Promise.all([runtime?.close(), replica?.close()]);
    upstream.closeAllConnections();
    upstream.close();
    await rm(root, { recursive: true, force: true });
  }
});
