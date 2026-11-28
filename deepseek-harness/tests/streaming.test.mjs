import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endpoint } from '../dist/endpoint/server.js';
import { HarnessRuntime } from '../dist/dsh-adapter/harness.js';
import { endpointIdentity } from '../dist/endpoint/identity.js';

for (const protocol of ['agui', 'openai']) {
  test(protocol + ' streams reasoning before text and commits the text once', { timeout: 45000 }, async () => {
    const release = Promise.withResolvers();
    const releaseText = Promise.withResolvers();
    let textSent = false, secondSent = false;
    const model = createServer(async (req, res) => {
      for await (const chunk of req) { /* drain the model request */ }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        id: 'two-parts', object: 'chat.completion.chunk', created: 1, model: 'test',
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n');
      send({ role: 'assistant', reasoning_content: '测试推' });
      send({ reasoning_content: '理' });
      const textTimer = setTimeout(releaseText.resolve, 2500);
      await releaseText.promise;
      clearTimeout(textTimer);
      textSent = true;
      send({ content: '第一段' });
      // Release on timeout as well so a buffering regression completes with a useful assertion.
      const timer = setTimeout(release.resolve, 2500);
      await release.promise;
      clearTimeout(timer);
      secondSent = true;
      send({ content: '第二段' });
      send({}, 'stop');
      res.end('data: [DONE]\n\n');
    }).listen(0, '127.0.0.1');
    await once(model, 'listening');
    const root = await mkdtemp(join(tmpdir(), 'dsh-stream-'));
    const runtime = new HarnessRuntime({ model: 'test', url: 'http://127.0.0.1:' + model.address().port + '/v1',
      headers: async () => ({}), instruction: 'Reply.', skillDirs: [],
      workspace: join(root, 'work'), backupRoot: join(root, 'backup') });
    const app = endpoint(runtime, endpointIdentity({ DSH_OWNER_ID: 'owner' }));
    try {
      const base = await app.server.start({ port: 0, hostname: '127.0.0.1' });
      const messages = [{ id: 'question', role: 'user', content: 'hello' }];
      const agui = protocol === 'agui';
      const body = agui ? { threadId: 'thread', runId: 'run', messages, context: [], tools: [], state: {}, forwardedProps: {} }
        : { model: 'test', messages, stream: true };
      const response = await fetch(new URL(agui ? '/ag-ui/agent' : '/openai/v1/chat/completions', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      let reasoning = '', sawReasoningBeforeText = false;
      let buffer = '', content = '', finished = false, sawFirstBeforeSecond = false;
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { finished = true; continue; }
          const frame = JSON.parse(data);
          if (frame.type === 'RUN_FINISHED') finished = true;
          const thought = agui ? (frame.type === 'REASONING_MESSAGE_CONTENT' ? frame.delta : '') : frame.choices?.[0]?.delta.reasoning_content;
          if (thought) {
            reasoning += thought;
            if (reasoning === '测试推理' && !textSent) {
              sawReasoningBeforeText = true;
              releaseText.resolve();
            }
          }
          const delta = agui ? (frame.type === 'TEXT_MESSAGE_CONTENT' ? frame.delta : '') : frame.choices?.[0]?.delta.content;
          if (!delta) continue;
          content += delta;
          if (content === '第一段' && !secondSent) {
            sawFirstBeforeSecond = true;
            release.resolve();
          }
        }
      }
      assert.ok(sawReasoningBeforeText, 'reasoning must arrive before the model sends text');
      assert.equal(reasoning, '测试推理');
      assert.ok(sawFirstBeforeSecond, 'first text must arrive before the model sends its second part');
      assert.equal(content, '第一段第二段');
      assert.ok(finished);
    } finally {
      releaseText.resolve();
      release.resolve();
      model.closeAllConnections();
      model.close();
      await app.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
}
