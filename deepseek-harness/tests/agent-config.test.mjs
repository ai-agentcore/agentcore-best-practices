import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { AgentCore } from 'alibabacloud-agentcore-sdk';
import { ConfiguredHarness } from '../dist/agent-config.js';
import { localUserPool } from './user-pool.mjs';
import { endpointIdentity } from '../dist/endpoint/identity.js';
import { endpoint } from '../dist/endpoint/server.js';

test('live Agent projection switches prompt, Skill and MCP grants between turns and drains old runs', { timeout: 100000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-projection-'));
  const env = join(root, 'env');
  const cfg = join(root, 'agent.yaml');
  const versions = [];
  const toolCalls = [];
  const observations = new Map();
  const held = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const peer = createServer(async (req, res) => {
    const url = new URL(req.url, upstream);
    const json = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/api/v1/credentials/sts') {
      json({ access_key_id: 'fixture', access_key_secret: 'fixture', security_token: 'fixture', expiration: new Date(Date.now() + 3600000).toISOString() });
    } else if (url.pathname === '/workspaces/ws-test/skills/dispatch/versions/v3/actions/download-via-oss') {
      json({ data: upstream + '/skill.zip' });
    } else if (url.pathname === '/skill.zip') {
      res.end(Buffer.from(zipSync({ 'dispatch/SKILL.md': strToU8('---\nname: dispatch\ndescription: route tickets\n---\nqueue-v3') })));
    } else if (url.pathname.endsWith('/actions/download-via-oss')) {
      const version = url.searchParams.get('agentSpecVersion');
      versions.push(version);
      json({ data: upstream + '/download/' + version });
    } else if (url.pathname.startsWith('/download/')) {
      const v = url.pathname.split('/').at(-1);
      res.end(Buffer.from(zipSync({ 'config/AGENTS.md': strToU8('policy-' + v),
        'skills/dispatch/SKILL.md': strToU8('---\nname: dispatch\ndescription: route tickets\n---\nqueue-' + v) })));
    } else if (url.pathname === '/catalog') {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) { res.writeHead(202).end(); return; }
      let result;
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'catalog', version: '1' } };
      else if (method === 'tools/list') result = { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
      else if (method === 'tools/call') {
        toolCalls.push(params.arguments.label);
        result = { content: [{ type: 'text', text: 'granted-' + params.arguments.label }] };
      } else { res.writeHead(400).end(); return; }
      json({ jsonrpc: '2.0', id, result });
    } else if (url.pathname === '/model-connection/mc-test/v1/chat/completions') {
      let data = '';
      for await (const chunk of req) data += chunk;
      const { messages, tools } = JSON.parse(data);
      const labels = ['first', 'rotated', 'hold', 'second', 'invalid', 'unconfigured', 'recovered', 'standalone', 'allowed-user', 'unlisted-user', 'revoked-user'];
      const userIndex = messages.findLastIndex(m => m.role === 'user' && labels.includes(m.content));
      const label = messages[userIndex]?.content;
      const results = messages.slice(userIndex + 1).filter(m => m.role === 'tool');
      const system = JSON.stringify(messages.filter(m => m.role === 'system' || m.role === 'developer'));
      observations.set(label, { authorization: req.headers.authorization, system, results, names: (tools ?? []).map(x => x.function.name).sort(), history: messages.slice(0, userIndex) });
      if (label === 'hold' && !results.length) { held.resolve(); await resume.promise; }
      const steps = [['skill', { name: 'dispatch' }], ['mcporter', { action: 'servers' }]];
      if (label === 'hold' || label === 'second' || label?.endsWith('-user')) steps.push(['mcporter', { action: 'call', server: 'catalog', tool: 'lookup', args: { label } }]);
      const step = steps[results.length];
      const delta = step ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + label + results.length,
        type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: 'assistant', content: 'answer-' + label };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, reason] of [[delta, null], [{}, step ? 'tool_calls' : 'stop']]) {
        res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture',
          choices: [{ index: 0, delta: part, finish_reason: reason }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } else { res.writeHead(404).end(); }
  }).listen(0, '127.0.0.1');
  await once(peer, 'listening');
  const upstream = 'http://127.0.0.1:' + peer.address().port;
  const platform = ["export AGENTCORE_AUTH_TOKEN_FILE=" + join(root, 'token'), "export AGENTCORE_CONTROLLER_URL=" + upstream,
    "export AGENTCORE_CONTROL_ENDPOINT=" + upstream];
  const publish = async entries => {
    const lines = Object.entries(entries).map(([k, v]) => "export " + k + "='" + v + "'");
    await writeFile(env + '.next', [...platform, ...lines].join('\n'));
    await rename(env + '.next', env);
  };
  const template = { AGENTCORE_AGENT_SPEC_NAME: 'dispatch-agent', AGENTCORE_AGENT_SPEC_VERSION: 'v1' };
  const grant = JSON.stringify({ skill: true, mcp: [{ server: 'catalog', tools: ['lookup'], url: upstream + '/catalog' }] });
  await publish({ ...template, DSH_AGENT_TOOLS: grant });
  async function writeGatewayToken(token) {
    const config = { apiVersion: 'agentteams.io/v1alpha1', kind: 'AgentConfig',
      metadata: { runtimeName: 'test', workspaceId: 'ws-test', regionId: 'cn-hangzhou' },
      spec: { model: { gatewayUrl: upstream }, mcp: { gatewayUrl: upstream },
        credentials: { header: [{ key: 'Authorization', value: 'Bearer ' + token }] } } };
    await writeFile(cfg + '.next', JSON.stringify(config));
    await rename(cfg + '.next', cfg);
  }
  await writeGatewayToken('fixture');
  await writeFile(join(root, 'token'), 'fixture');
  const previous = Object.fromEntries(['AGENTCORE_ENV_PATH', 'AGENTCORE_MODEL_NAME', 'DSH_DIRECT_MODEL_URL', 'AGENTCORE_MODEL_CONNECTION_ID', 'AGENTCORE_CONFIG_PATH']
    .map(key => [key, process.env[key]]));
  process.env.AGENTCORE_ENV_PATH = env;
  const core = AgentCore.auto({ configPath: cfg, envPath: env, skillWorkspaceDir: join(root, 'skills') });
  delete process.env.DSH_DIRECT_MODEL_URL;
  process.env.AGENTCORE_MODEL_CONNECTION_ID = 'mc-test';
  process.env.AGENTCORE_CONFIG_PATH = cfg;
  process.env.AGENTCORE_MODEL_NAME = 'fixture';
  const runtime = new ConfiguredHarness(core, {
    workspace: join(root, 'work'), backupRoot: join(root, 'state') });
  const pool = await localUserPool(t, 'ws-test');
  const identify = endpointIdentity({ ...pool.config, ...pool.watConfig });
  const app = endpoint(runtime, identify);
  t.after(async () => {
    resume.resolve();
    await app.stop();
    await core.close();
    peer.closeAllConnections();
    peer.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const base = await app.server.start({ hostname: '127.0.0.1', port: 0 });
  const chat = async (thread, label, token) => {
    const response = await fetch(new URL('/openai/v1/chat/completions', base), { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': thread, ...(token && { 'x-agentcore-accessor-jwt': token }) },
      body: JSON.stringify({ model: 'agentcore', messages: [{ role: 'user', content: label }] }) });
    return (await response.json()).choices?.[0]?.message.content;
  };
  assert.equal(await chat('A', 'first'), 'answer-first');
  assert.match(observations.get('first').system, /policy-v1/);
  assert.match(JSON.stringify(observations.get('first').results[0]), /queue-v1/);
  assert.match(JSON.stringify(observations.get('first').results[1]), /catalog/);
  assert.equal(observations.get('first').authorization, 'Bearer fixture');
  await writeGatewayToken('rotated');
  assert.equal(await chat('A', 'rotated'), 'answer-rotated');
  assert.equal(observations.get('rotated').authorization, 'Bearer rotated');
  assert.match(JSON.stringify(observations.get('rotated').history), /answer-first/);
  const old = chat('B', 'hold');
  await held.promise;
  await publish({ ...template, AGENTCORE_AGENT_SPEC_VERSION: 'v2' });
  assert.equal(await chat('A', 'second'), 'answer-second');
  const second = observations.get('second');
  assert.match(second.system, /policy-v2/);
  assert.doesNotMatch(second.system, /policy-v1/);
  assert.deepEqual(second.names, ['skill']);
  assert.match(JSON.stringify(second.results[0]), /queue-v2/);
  assert.doesNotMatch(JSON.stringify(second.results[0]), /queue-v1/);
  assert.match(JSON.stringify(second.results[1]), /not (?:found|allowed|available)|unknown tool/i);
  assert.match(JSON.stringify(second.history), /answer-first/);
  assert.match(JSON.stringify(second.results[2]), /not (?:found|allowed|available)|unknown tool/i);
  assert.deepEqual(toolCalls, []);
  resume.resolve();
  assert.equal(await old, 'answer-hold');
  assert.match(JSON.stringify(observations.get('hold').results[0]), /queue-v1/);
  assert.match(JSON.stringify(observations.get('hold').results[2]), /granted-hold/);
  assert.deepEqual(toolCalls, ['hold']);
  assert.deepEqual(versions, ['v1', 'v2']);
  await publish({ DSH_AGENT_TOOLS: '{' });
  // No business request is needed for the poll to mark an invalid projection unready.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && (await fetch(new URL('/readyz', base))).status === 200) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal((await fetch(new URL('/readyz', base))).status, 503);
  assert.notEqual(await chat('A', 'invalid'), 'answer-invalid');
  assert.equal(observations.has('invalid'), false);
  assert.equal(runtime.ready, false);
  await publish({});
  assert.equal(await chat('unconfigured-thread', 'unconfigured'), 'answer-unconfigured');
  const unconfigured = observations.get('unconfigured');
  assert.doesNotMatch(unconfigured.system, /dispatch|工单分流/i);
  assert.doesNotMatch(JSON.stringify(unconfigured.results[0]), /FIN-27|LOG-18|queue-v[12]/);
  for (const removeProjection of [() => rm(env), () => writeFile(env, '')]) {
    await removeProjection();
    assert.notEqual(await chat('A', 'invalid'), 'answer-invalid');
    assert.equal(observations.has('invalid'), false);
  }
  await publish({ DSH_INSTRUCTION: 'direct-policy', AGENTCORE_SKILLS: '[]' });
  assert.equal(await chat('A', 'recovered'), 'answer-recovered');
  const recovered = observations.get('recovered');
  assert.match(recovered.system, /direct-policy/);
  assert.doesNotMatch(JSON.stringify(recovered.results[0]), /queue-v[12]|FIN-27/);
  assert.equal(runtime.ready, true);
  await publish({ DSH_INSTRUCTION: 'standalone-policy', AGENTCORE_SKILLS: '[{"name":"dispatch","version":"v3"}]' });
  const response = await fetch(new URL('/ag-ui/agent', base), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: 'A', runId: 'standalone-run', context: [], tools: [], state: {}, forwardedProps: {},
      messages: [{ id: 'm', role: 'user', content: 'standalone' }] }) });
  const events = (await response.text()).split('\n').filter(row => row.startsWith('data:')).map(row => JSON.parse(row.slice(5)));
  assert.ok(events.some(e => e.type === 'RUN_FINISHED'));
  assert.match(observations.get('standalone').system, /standalone-policy/);
  assert.match(JSON.stringify(observations.get('standalone').results[0]), /queue-v3/);

  const alice = await pool.token({ sub: 'alice' });
  const bob = await pool.token({ sub: 'bob' });
  const caller = await identify(new Headers({ 'x-agentcore-accessor-jwt': alice }));
  const scoped = JSON.parse(grant);
  scoped.mcp[0].allowedOwners = [caller.owner];
  await publish({ DSH_AGENT_TOOLS: JSON.stringify(scoped) });
  assert.equal(await chat('shared', 'allowed-user', alice), 'answer-allowed-user');
  assert.match(JSON.stringify(observations.get('allowed-user').results[2]), /granted-allowed-user/);
  assert.equal(await chat('shared', 'unlisted-user', bob), 'answer-unlisted-user');
  assert.match(JSON.stringify(observations.get('unlisted-user').results[2]), /server is not allowed/);

  scoped.mcp[0].allowedOwners = [];
  await publish({ DSH_AGENT_TOOLS: JSON.stringify(scoped) });
  assert.equal(await chat('shared', 'revoked-user', alice), 'answer-revoked-user');
  const revoked = observations.get('revoked-user');
  assert.match(JSON.stringify(revoked.history), /answer-allowed-user/);
  assert.match(JSON.stringify(revoked.results[2]), /server is not allowed/);
  assert.deepEqual(toolCalls, ['hold', 'allowed-user']);
});
