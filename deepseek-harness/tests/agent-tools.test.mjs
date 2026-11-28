import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { localUserPool } from './user-pool.mjs';
import { endpointIdentity } from '../dist/endpoint/identity.js';
import { endpoint } from '../dist/endpoint/server.js';
import { HarnessRuntime } from '../dist/dsh-adapter/harness.js';
import { parseAgentTools } from '../dist/dsh-adapter/tool-config.js';

test('Agent tool config defaults to Skill and rejects ambiguous grants', () => {
  assert.deepEqual(parseAgentTools(), { skill: true, mcp: [] });
  assert.deepEqual(parseAgentTools('{"skill":false}'), { skill: false, mcp: [] });
  const binding = { server: 'catalog', tools: ['lookup'] };
  for (const config of [
    { skill: 'true' }, { skill: true, shell: true }, { skill: true, mcp: [binding, binding] },
    { skill: true, mcp: [{ ...binding, tools: ['*'] }] }, { skill: true, mcp: [{ ...binding, tools: [] }] },
    { skill: true, mcp: [{ ...binding, url: 'file:///mcp' }] },
  ]) assert.throws(() => parseAgentTools(JSON.stringify(config)));
});

async function readJSON(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return JSON.parse(data);
}

test('Skill-only and Skill plus MCP enforce Agent grants in the DSH tool loop', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-grants-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function serve(handler) {
    const http = createServer(handler).listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    return 'http://127.0.0.1:' + http.address().port;
  }
  const requests = [];
  const mcp = await serve(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const { id, method, params } = await readJSON(req);
    requests.push({ method, params, wat: req.headers['x-agentcore-accessor-wat'], path: req.url });
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'catalog', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools: ['lookup', 'hidden_echo'].map(name => ({ name, inputSchema: { type: 'object' } })) };
    } else if (method === 'tools/call') {
      result = { content: [{ type: 'text', text: 'catalog-result-' + params.arguments.id }] };
    } else { res.writeHead(400).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });

  // Exercise the public SDK's managed resolver and gateway with local HTTP peers.
  const resolutions = [];
  const control = await serve((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body;
    if (url.pathname === '/api/v1/credentials/sts') {
      body = { access_key_id: 'fixture', access_key_secret: 'fixture', security_token: 'fixture',
        expiration: new Date(Date.now() + 3600000).toISOString() };
    } else if (req.method === 'GET' && url.pathname === '/workspaces/ws-test/mcp-servers') {
      resolutions.push(url.searchParams.get('name'));
      body = { items: [{ name: 'catalog', mcpServerId: 'catalog-id' }] };
    } else { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  const cfg = join(root, 'agent.yaml');
  const env = join(root, 'env');
  const token = join(root, 'token');
  await writeFile(cfg, JSON.stringify({ apiVersion: 'agentteams.io/v1alpha1', kind: 'AgentConfig',
    metadata: { runtimeName: 'test', workspaceId: 'ws-test', regionId: 'cn-hangzhou' },
    spec: { model: { gatewayUrl: mcp }, mcp: { gatewayUrl: mcp }, credentials: { header: [{ key: 'Authorization', value: 'Bearer fixture' }] } } }));
  await writeFile(env, ['export AGENTCORE_CONTROLLER_URL=' + control, 'export AGENTCORE_AUTH_TOKEN_FILE=' + token,
    'export AGENTCORE_CONTROL_ENDPOINT=' + control].join('\n'));
  await writeFile(token, 'fixture');
  for (const [key, path] of Object.entries({ AGENTCORE_CONFIG_PATH: cfg, AGENTCORE_ENV_PATH: env })) {
    const original = process.env[key];
    process.env[key] = path;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }

  const skill = ['skill', { name: 'dispatch' }];
  const list = ['mcporter', { action: 'tools', server: 'catalog' }];
  const call = ['mcporter', { action: 'call', server: 'catalog', tool: 'lookup', args: { id: 42 } }];
  const scenarios = { 'skill-only': [skill, call], 'skill-mcp': [skill, ['mcporter', { action: 'servers' }], list, call,
    ['mcporter', { ...call[1], tool: 'hidden_echo' }], ['mcporter', { ...call[1], server: 'unbound' }]] };
  scenarios['workspace-mcp'] = scenarios['skill-mcp'];
  scenarios['user-grant'] = scenarios['skill-mcp'];
  scenarios['jwt-only'] = [skill, call];
  const pool = await localUserPool(t, 'ws-test');
  const observed = new Map();
  const model = await serve(async (req, res) => {
    const { messages, tools } = await readJSON(req);
    const scenario = Object.keys(scenarios).find(key => JSON.stringify(messages.filter(m => m.role === 'user')).includes(key));
    const results = messages.filter(m => m.role === 'tool').map(m => m.content);
    const names = (tools ?? []).map(t => t.function.name).sort();
    observed.set(scenario, { names, results });
    const step = scenarios[scenario][results.length];
    const delta = step ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + results.length, type: 'function',
      function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: 'assistant', content: 'done' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [d, reason] of [[delta, null], [{}, step ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: d, finish_reason: reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });

  for (const scenario of Object.keys(scenarios)) {
    requests.length = 0;
    resolutions.length = 0;
    const enabled = scenario !== 'skill-only';
    const jwtOnly = scenario === 'jwt-only';
    const managed = scenario === 'workspace-mcp' || scenario === 'user-grant' || jwtOnly;
    const scoped = scenario === 'user-grant';
    const alice = await endpointIdentity(pool.watConfig)(new Headers({ 'x-agentcore-accessor-wat': await pool.wat('alice') }));
    const allowedOwners = scoped ? [alice.owner] : undefined;
    const tools = parseAgentTools(enabled ? JSON.stringify({ skill: true, mcp: [{ server: 'catalog', tools: ['lookup'], allowedOwners, url: managed ? undefined : mcp }] }) : undefined);
    const identity = jwtOnly ? endpointIdentity(pool.config) : managed
      ? endpointIdentity(pool.watConfig) : endpointIdentity({ DSH_OWNER_ID: 'test-user' });
    const runtime = new HarnessRuntime({ model: 'fixture', tools, url: model + '/v1', headers: async () => ({}), instruction: 'Use the requested tools.',
      skillDirs: [resolve('tests/fixtures/skills')], workspace: join(root, 'work'), backupRoot: join(root, 'backup') });
    const app = endpoint(runtime, identity);
    try {
      const base = await app.server.start({ port: 0, hostname: '127.0.0.1' });
      assert.equal(requests.length, 0, 'readiness must not contact MCP');
      const headers = { 'content-type': 'application/json', 'x-agentcore-accessor-wat': 'test-accessor' };
      const messages = [{ role: 'user', content: scenario, id: 'input' }];
      if (managed) {
        if (jwtOnly) {
          delete headers['x-agentcore-accessor-wat'];
          headers['x-agentcore-accessor-jwt'] = await pool.token();
        } else headers['x-agentcore-accessor-wat'] = await pool.wat('alice');
        const response = await fetch(new URL('/ag-ui/agent', base), { method: 'POST', headers,
          body: JSON.stringify({ threadId: scenario, runId: 'grant-test', context: [], tools: [], state: {}, forwardedProps: {}, messages }) });
        const events = (await response.text()).split('\n').filter(row => row.startsWith('data:')).map(row => JSON.parse(row.slice(5)));
        assert.equal(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.delta).join(''), 'done');
        assert.ok(events.some(e => e.type === 'RUN_FINISHED'));
      } else {
        const response = await fetch(new URL('/openai/v1/chat/completions', base), { method: 'POST', headers,
          body: JSON.stringify({ model: 'agentcore', messages, stream: false }) });
        const body = await response.json();
        assert.equal(body.choices?.[0].message.content, 'done', JSON.stringify(body));
      }
      const { names, results } = observed.get(scenario);
      assert.deepEqual(names, enabled ? ['mcporter', 'skill'] : ['skill']);
      assert.match(JSON.stringify(results[0]), /FIN-27/);
      if (jwtOnly) {
        assert.match(JSON.stringify(results[1]), /MCP request failed/);
        assert.equal(requests.length, 0);
        continue;
      }
      if (enabled) {
        assert.match(JSON.stringify(results[1]), /catalog/);
        assert.match(JSON.stringify(results[2]), /lookup/);
        assert.doesNotMatch(JSON.stringify(results[2]), /hidden_echo/);
        assert.match(JSON.stringify(results[3]), /catalog-result-42/);
        assert.match(JSON.stringify(results[4]), /tool is not allowed/i);
        assert.match(JSON.stringify(results[5]), /server is not allowed/i);
        assert.deepEqual(requests.filter(x => x.method === 'tools/call').map(x => x.params), [{ name: 'lookup', arguments: { id: 42 } }]);
        assert.ok(requests.every(x => x.wat === (managed ? headers['x-agentcore-accessor-wat'] : undefined)));
        assert.ok(requests.every(x => x.path === (managed ? '/mcp-servers/catalog-id' : '/')));
        assert.deepEqual(resolutions, managed ? ['catalog'] : []);
        if (managed) {
          requests.length = 0;
          const bob = await pool.wat('bob');
          const other = await fetch(new URL('/openai/v1/chat/completions', base), { method: 'POST',
            headers: { ...headers, 'x-session-id': scenario, 'x-agentcore-accessor-wat': bob },
            body: JSON.stringify({ model: 'agentcore', messages }) });
          assert.equal((await other.json()).choices[0].message.content, 'done');
          if (scoped) {
            assert.equal(requests.length, 0);
            const denied = observed.get(scenario).results;
            assert.doesNotMatch(JSON.stringify(denied[1]), /catalog/);
            assert.match(JSON.stringify(denied[2]), /server is not allowed/);
            assert.match(JSON.stringify(denied[3]), /server is not allowed/);
          } else assert.equal(requests.filter(r => r.method === 'tools/call').length, 1);
          assert.ok(requests.every(r => r.wat === bob));
        }
      } else {
        assert.match(JSON.stringify(results[1]), /not (?:available|found|allowed)|unknown tool/i);
        assert.equal(requests.length, 0);
      }
    } finally { await app.stop(); }
  }
});
