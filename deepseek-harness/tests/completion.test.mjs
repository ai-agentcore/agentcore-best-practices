import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { tokenLimit, turnUsage } from '../dist/dsh-adapter/completion.js';
import { endpoint } from '../dist/endpoint/server.js';
import { HarnessRuntime } from '../dist/dsh-adapter/harness.js';
import { endpointIdentity } from '../dist/endpoint/identity.js';

test('connection, deployment and request limits only narrow the configured ceiling', () => {
  assert.equal(tokenLimit(64, tokenLimit(48, 32)), 32);
  assert.equal(tokenLimit(8, tokenLimit(undefined, 32)), 8);
  assert.equal(tokenLimit(undefined), undefined);
  for (const value of [0, -1, 1.5, '8']) assert.throws(() => tokenLimit(value));
});

test('usage counts each model step once and keeps reported cache and reasoning details', () => {
  const attempt = (step, usage) => ({ type: 'assistant/attempt', data: { step, stream: [
    { type: 'chunk', chunk: { type: 'usage', usage } }] } });
  assert.equal(turnUsage([]), undefined);
  assert.deepEqual(turnUsage([attempt(1, { inputTokens: 99, outputTokens: 99 }),
    { type: 'assistant/message', data: { step: 1, usage: { inputTokens: 7, outputTokens: 4, cacheReadTokens: 3 } } },
    attempt(2, { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 2, reasoningTokens: 2 })]),
  { inputTokens: 22, outputTokens: 9, totalTokens: 31, cachedInputTokens: 3, cacheWriteInputTokens: 2, reasoningTokens: 2 });
});

test('limits reach the model and both protocols retain truncated text, usage and session history', { timeout: 120000 }, async () => {
  const received = [];
  const partial = '保留到这里';
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const cap = body.max_completion_tokens ?? body.max_tokens;
    received.push({ cap, messages: body.messages });
    const tool = JSON.stringify(body.messages).includes('call skill') && !body.messages.some(m => m.role === 'tool');
    if (JSON.stringify(body.messages).includes('fail after skill') && body.messages.some(m => m.role === 'tool')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fixture model failure' } }));
      return;
    }
    const cut = cap === 8;
    const delta = tool ? { tool_calls: [{ index: 0, id: 'call1', type: 'function',
      function: { name: 'skill', arguments: '{"name":"dispatch"}' } }] } : { content: cut ? partial : '继续' };
    const usage = { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16,
      prompt_tokens_details: { cached_tokens: 3 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [part, reason, counts] of [[{ role: 'assistant', ...delta }, null], [{}, tool ? 'tool_calls' : cut ? 'length' : 'stop', usage]]) {
      res.write('data: ' + JSON.stringify({ id: 'c', model: 'test', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: part, finish_reason: reason }], usage: counts }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const root = await mkdtemp(join(tmpdir(), 'dsh-limit-'));
  const settings = { model: 'test', maxTokens: 32, url: 'http://127.0.0.1:' + model.address().port + '/v1',
    headers: async () => ({}), instruction: 'Use dispatch.', skillDirs: [resolve('tests/fixtures/skills')],
    workspace: join(root, 'work'), backupRoot: join(root, 'backup') };
  let app = endpoint(new HarnessRuntime(settings), endpointIdentity({ DSH_OWNER_ID: 'owner' }));
  let base = await app.server.start({ port: 0, hostname: '127.0.0.1' });
  const post = (path, body, headers) => fetch(new URL(path, base), { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const sse = async res => (await res.text()).split('\n').filter(l => l.startsWith('data:') && !l.includes('[DONE]')).map(l => JSON.parse(l.slice(5)));
  const agui = { threadId: 'agui-thread', runId: 'limited', messages: [{ role: 'user', id: 'm', content: 'cut' }],
    context: [], state: {}, tools: [], forwardedProps: { maxTokens: 8 } };
  async function checkAgui() {
    const frames = await sse(await post('/ag-ui/agent', agui));
    assert.equal(frames.filter(f => f.type === 'TEXT_MESSAGE_CONTENT').map(f => f.delta).join(''), partial);
    const end = frames.at(-1);
    assert.equal(end.type, 'RUN_FINISHED');
    assert.equal(end.result.finishReason, 'max_tokens');
    assert.deepEqual(end.outcome, { type: 'success' });
    assert.equal(end.usage[0].inputTokens, 11);
    assert.equal(end.usage[0].outputTokens, 5);
    assert.equal(end.usage[0].totalTokens, 16);
  }
  const chat = (content, options = {}, thread = 'chat') => post('/openai/v1/chat/completions',
    { model: 'agentcore', messages: [{ role: 'user', content }], ...options }, { 'x-session-id': thread });
  try {
    await checkAgui();
    await app.stop();
    app = endpoint(new HarnessRuntime(settings), endpointIdentity({ DSH_OWNER_ID: 'owner' }));
    base = await app.server.start({ port: 0, hostname: '127.0.0.1' });
    await checkAgui();
    assert.equal(received.length, 1);
    const follow = await sse(await post('/ag-ui/agent', { ...agui, runId: 'next', forwardedProps: {},
      messages: [{ role: 'user', id: 'follow', content: 'continue' }] }));
    assert.equal(follow.at(-1).result.finishReason, 'stop');
    assert.ok(received.at(-1).messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes(partial)));
    const frames = await sse(await chat('cut', { stream: true, max_completion_tokens: 8, stream_options: { include_usage: true } }));
    assert.equal(frames.map(f => f.choices[0]?.delta.content || '').join(''), partial);
    assert.equal(frames.at(-2).choices[0].finish_reason, 'length');
    assert.deepEqual(frames.at(-1).choices, []);
    assert.equal(frames.at(-1).usage.total_tokens, 16);
    assert.equal(frames.at(-1).usage.prompt_tokens, 11);
    assert.equal(frames.at(-1).usage.completion_tokens, 5);
    const next = await (await chat('continue', { max_completion_tokens: 100 })).json();
    assert.equal(next.choices[0].finish_reason, 'stop');
    assert.equal(received.at(-1).cap, 32);
    assert.ok(received.at(-1).messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes(partial)));
    const json = await (await chat('call skill', { max_tokens: 8 }, 'tool')).json();
    assert.equal(json.choices[0].message.content, partial);
    assert.equal(json.choices[0].finish_reason, 'length');
    assert.ok(received.at(-1).messages.some(m => m.role === 'tool'), 'second model step must receive the Skill result');
    assert.equal(json.usage.prompt_tokens, 22);
    assert.equal(json.usage.completion_tokens, 10);
    assert.equal(json.usage.total_tokens, 32);
    assert.equal(json.usage.prompt_tokens_details.cached_tokens, 6);
    const failed = await sse(await post('/ag-ui/agent', { ...agui, threadId: 'failed', runId: 'failed',
      messages: [{ role: 'user', id: 'bad', content: 'call skill then fail after skill' }] }));
    assert.equal(failed.at(-1).type, 'RUN_ERROR');
    assert.match(failed.at(-1).code, /^DSH_/);
    assert.equal(failed.at(-1).usage[0].totalTokens, 16);
    assert.ok(!failed.some(f => f.type === 'RUN_FINISHED'));
    const before = received.length;
    assert.equal((await chat('invalid', { max_tokens: 0 })).status, 400);
    assert.equal(received.length, before);
  } finally {
    await app.stop();
    model.closeAllConnections();
    model.close();
    await rm(root, { recursive: true, force: true });
  }
});
