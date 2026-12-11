import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const MODES = {
  skill: 'AG-UI and then OpenAI Chat Completions; the model must invoke the dispatch Skill (FIN-27, LOG-18).',
  'agui-skill': 'AG-UI only; the model must invoke the dispatch Skill (FIN-27).',
  seed: 'Writes TEST_MARKER into session TEST_THREAD, for a later restore check.',
  restore: 'After the instance is replaced, checks that session TEST_THREAD still recalls TEST_MARKER.',
  'memory-seed': 'Stores a cross-session preference (TEST_MARKER) for project TEST_THREAD.',
  'memory-recall': 'Reads that preference back from a separate session of the same project.',
};
const DEFAULT_MODE = 'skill';

const modeList = Object.entries(MODES)
  .map(([name, description]) => `  ${(name === DEFAULT_MODE ? `${name} (default)` : name).padEnd(22)}${description}`)
  .join('\n');

const USAGE = `DeepSeek Harness end-to-end verification against a deployed AgentCore Agent.

Usage:
  node tests/e2e/verify.mjs [mode]
  node tests/e2e/verify.mjs --help

Modes:
${modeList}

Environment variables:
  AGENTCORE_ENDPOINT            Required to run a mode. Agent base URL including the full agent
                                path, for example https://agent.example.com/agents/my-agent
  AGENTCORE_ENDPOINT_API_KEY    Fixed API Key ingress, sent as x-api-key.
  AGENTCORE_USER_JWT            User JWT ingress, sent as x-agentcore-accessor-jwt.
  TEST_THREAD                   Session ID. Required by seed, restore, memory-seed and
                                memory-recall, which run in two steps under the same session;
                                memory-recall reads its second step from <TEST_THREAD>-recall.
                                skill and agui-skill never require it and fall back to a
                                random UUID.
  TEST_MARKER                   Marker written by seed and memory-seed, recalled by restore and
                                memory-recall. Required by those four two-step modes.

seed, restore, memory-seed and memory-recall are two-step modes: set both TEST_THREAD and
TEST_MARKER, because each step of a pair runs as a separate process.
Credentials are only sent over HTTPS unless the Endpoint host is localhost. --help runs without
an Endpoint, without credentials and without network access.

Exit codes:
  0  verification passed, or --help was requested
  1  verification failed
  2  usage error: unknown mode, more than one mode argument, or missing or invalid AGENTCORE_ENDPOINT`;

class UsageError extends Error {}

function usageFailure(message) {
  console.error(`verify: ${message}`);
  console.error('Run "node tests/e2e/verify.mjs --help" for the available modes and environment variables.');
  process.exit(2);
}

function parseArguments(argv) {
  const options = { help: false, mode: DEFAULT_MODE };
  const modes = [];
  for (const argument of argv) {
    if (argument === '-h' || argument === '--help') options.help = true;
    else if (argument.startsWith('-')) throw new UsageError(`unknown option ${argument}`);
    else modes.push(argument);
  }
  if (modes.length > 1) {
    throw new UsageError(`expected one mode argument, got ${modes.length}: "${modes.join(' ')}". `
      + `Valid modes: ${Object.keys(MODES).join(', ')}`);
  }
  if (modes.length === 1) options.mode = modes[0];
  return options;
}

function resolveEndpoint(env) {
  const raw = (env.AGENTCORE_ENDPOINT ?? '').trim();
  if (!raw) {
    throw new UsageError('AGENTCORE_ENDPOINT is not set. Set it to the Agent base URL, including the full agent '
      + 'path, for example: export AGENTCORE_ENDPOINT=https://agent.example.com/agents/my-agent');
  }
  let endpoint;
  try {
    endpoint = new URL(raw);
  } catch {
    // Do not echo the configured value: it may contain details that must not reach a terminal.
    throw new UsageError('AGENTCORE_ENDPOINT is not a valid absolute URL. Use the Agent base URL, including the full '
      + 'agent path, for example https://agent.example.com/agents/my-agent');
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new UsageError('AGENTCORE_ENDPOINT must use the http:// or https:// scheme');
  }
  endpoint.pathname = endpoint.pathname.replace(/\/?$/, '/');
  return endpoint;
}

let options, endpoint;
try {
  options = parseArguments(process.argv.slice(2));
  if (!options.help) {
    if (!Object.hasOwn(MODES, options.mode)) {
      throw new UsageError(`unknown mode "${options.mode}". Valid modes: ${Object.keys(MODES).join(', ')}`);
    }
    endpoint = resolveEndpoint(process.env);
  }
} catch (error) {
  if (error instanceof UsageError) usageFailure(error.message);
  throw error;
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
const headers = { 'Content-Type': 'application/json' };
const apiKey = process.env.AGENTCORE_ENDPOINT_API_KEY;
const jwt = process.env.AGENTCORE_USER_JWT;
if ((apiKey || jwt) && endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
  throw new Error('Use HTTPS when sending Endpoint credentials');
}
if (apiKey) headers['x-api-key'] = apiKey;
if (jwt) headers['x-agentcore-accessor-jwt'] = jwt;
const phase = options.mode;
const baseThread = process.env.TEST_THREAD || randomUUID();
const thread = phase === 'memory-recall' ? baseThread + '-recall' : baseThread;
headers['x-agentcore-session-id'] = thread;
async function agui(prompt) {
  const response = await fetch(new URL('ag-ui/agent', endpoint), {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(180000),
    body: JSON.stringify({ threadId: thread, runId: randomUUID(), state: {}, context: [], tools: [], forwardedProps: {},
      messages: [{ role: 'user', id: randomUUID(), content: prompt }] }),
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).split(/\r?\n/).filter(line => line.startsWith('data:'))
    .map(line => JSON.parse(line.slice(5)));
  const failure = events.find(event => event.type === 'RUN_ERROR');
  assert.ok(!failure, 'AG-UI RUN_ERROR ' + (failure?.code || '') + ' ' + (failure?.message || '').slice(0, 180));
  assert.ok(events.some(event => event.type === 'RUN_FINISHED'), 'AG-UI did not finish, events: ' + events.map(e => e.type).join(','));
  return { text: events.filter(event => event.type === 'TEXT_MESSAGE_CONTENT').map(event => event.delta).join(''),
    tools: events.filter(event => event.type === 'TOOL_CALL_START').map(event => event.toolCallName) };
}
if (phase === 'skill' || phase === 'agui-skill') {
  const ag = await agui('请调用 dispatch 技能，把客户重复扣款的工单分流到正确队列。');
  assert.match(ag.text, /FIN-27/);
  assert.ok(ag.tools.includes('skill'), 'DSH did not invoke the native skill tool: ' + ag.tools.join(', '));
  if (phase === 'agui-skill') {
    console.log(JSON.stringify({ phase, thread, tools: ag.tools, passed: true }));
    process.exit(0);
  }
  const response = await fetch(new URL('openai/v1/chat/completions', endpoint), {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(180000),
    body: JSON.stringify({ model: 'agentcore', stream: false,
      messages: [{ role: 'user', content: '请调用 dispatch 技能，配送延迟应交给哪个队列？' }] }),
  });
  assert.equal(response.status, 200);
  assert.match((await response.json()).choices[0].message.content, /LOG-18/);
} else if (phase === 'seed' || phase === 'restore') {
  const marker = process.env.TEST_MARKER;
  assert.ok(process.env.TEST_THREAD && marker, 'Provide TEST_THREAD and TEST_MARKER for both phases');
  if (phase === 'seed') await agui('本次会话校验码是 ' + marker + '。请回复收到。');
  else {
    const answer = await agui('只回答我在本次会话中给过你的校验码。');
    assert.ok(answer.text.includes(marker), 'The new instance did not recall the original marker');
  }
} else if (phase === 'memory-seed' || phase === 'memory-recall') {
  const preference = process.env.TEST_MARKER;
  assert.ok(process.env.TEST_THREAD && preference, 'Provide TEST_THREAD and TEST_MARKER for both memory phases');
  if (phase === 'memory-seed') {
    await agui('请记住我在项目 ' + baseThread + ' 的周报配色偏好是“' + preference + '”。');
  } else {
    const answer = await agui('我在项目 ' + baseThread + ' 的周报配色偏好是什么？');
    assert.ok(answer.text.includes(preference), 'The separate session did not recall the preference');
  }
} else throw new Error('Unexpected mode: ' + phase);
console.log(JSON.stringify({ phase, thread, passed: true }));
