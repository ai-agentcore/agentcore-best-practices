import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPair } from 'jose';
import { localUserPool } from './user-pool.mjs';
import { endpointIdentity } from '../dist/endpoint/identity.js';
import { endpoint } from '../dist/endpoint/server.js';

test('both protocols authenticate Workspace access tokens before admitting a Run', async t => {
  const { config, now, token } = await localUserPool(t, 'ws-one');
  const identify = endpointIdentity(config);
  const jwtHeaders = jwt => ({ 'x-agentcore-accessor-jwt': jwt });
  const alice = await token();
  const bob = await token({ sub: 'u2' });
  const [a,b] = await Promise.all([alice,bob].map(jwt => identify(new Headers(jwtHeaders(jwt)))));
  assert.equal(a.user, true);
  assert.equal(a.wat, undefined);
  assert.notEqual(a.owner, b.owner);
  assert.equal((await identify(new Headers(jwtHeaders(await token({ jti: 'rotated' }))))).owner, a.owner);
  for (const invalid of [await token({ exp: now - 1 }), await token({ iss: 'https://other.test' }),
    await token({ aud: 'other' }), await token({ at_hash: 'id-token' }), await token({ scope: 'profile' }),
    await token({}, (await generateKeyPair('RS256')).privateKey)]) {
    await assert.rejects(identify(new Headers(jwtHeaders(invalid))));
  }
  for (const extra of [{ 'x-agentcore-accessor-wat': 'wat' }, { 'x-agentcore-accessor-subjectid': 'u2' },
    { 'x-agentcore-workspace-id': 'ws-other' }]) await assert.rejects(identify(new Headers({ ...jwtHeaders(alice), ...extra })));
  const seen = [];
  const app = endpoint({ async prepare() {}, async close() {}, async run(thread, _prompt, _memory, _signal, _emit, options) {
    seen.push({ thread, caller: options.caller });
    return { completion: { finishReason: 'stop' } };
  } }, identify);
  const url = await app.server.start({ port: 0, hostname: '127.0.0.1' });
  t.after(() => app.stop());
  const messages = [{ id: 'msg', role: 'user', content: 'hello' }];
  for (const [path, payload, jwt, expected] of [
    ['/ag-ui/agent', { threadId: 'same', runId: 'r', messages, tools: [], context: [], state: {}, forwardedProps: {} }, alice, a],
    ['/openai/v1/chat/completions', { model: 'agentcore', messages }, bob, b],
  ]) {
    const post = creds => fetch(new URL(path, url), { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'same', ...creds }, body: JSON.stringify(payload) });
    const before = seen.length;
    const denied = await post({});
    assert.equal(denied.status, 401);
    assert.equal(seen.length, before);
    const ok = await post(jwtHeaders(jwt));
    await ok.text();
    assert.equal(ok.status, 200);
    assert.deepEqual(seen.at(-1), { thread: 'same', caller: expected });
  }
});

test('trusted gateway requires a workspace, user subject and WAT together', async () => {
  const identify = endpointIdentity({ DSH_IDENTITY_MODE: 'gateway', AGENTCORE_WORKSPACE_ID: 'ws-one' });
  const good = { 'x-agentcore-workspace-id': 'ws-one', 'x-agentcore-accessor-subjectid': 'u1', 'x-agentcore-accessor-wat': 'wat-one' };
  assert.equal((await identify(new Headers(good))).wat, 'wat-one');
  for (const name of Object.keys(good)) {
    const headers = new Headers(good);
    headers.delete(name);
    await assert.rejects(identify(headers));
  }
  await assert.rejects(identify(new Headers({ ...good, 'x-agentcore-workspace-id': 'ws-other' })));
  await assert.rejects(identify(new Headers({ ...good, 'x-agentcore-accessor-jwt': 'unexpected' })));
});

test('one Endpoint accepts agent and user WATs only for its configured workload', async t => {
  const { wat, watConfig, now, config, token } = await localUserPool(t, 'ws-test');
  const identify = endpointIdentity(watConfig);
  const login = (token, extra = {}) => identify(new Headers({ 'x-agentcore-accessor-wat': token, ...extra }));
  const agent = await wat();
  assert.deepEqual(await login(agent), { owner: 'fixed-owner', user: false, wat: agent });
  const { owner } = await login(await wat('alice'));
  assert.notEqual(owner, 'fixed-owner');
  const both = endpointIdentity({ ...config, ...watConfig });
  const raw = await token({ sub: 'alice' });
  assert.deepEqual(await both(new Headers({ 'x-agentcore-accessor-jwt': raw })), { owner, user: true });
  await assert.rejects(both(new Headers({ 'x-agentcore-accessor-jwt': raw, 'x-agentcore-accessor-wat': agent })));
  await assert.rejects(both(new Headers({ 'x-agentcore-accessor-jwt': await token({ aud: 'other' }) })));
  assert.equal((await login(await wat('alice', { end_user_jti: 'rotated' }))).owner, owner);
  assert.notEqual((await login(await wat('bob'))).owner, owner);
  for (const changes of [{ exp: now - 1 }, { nbf: now + 300 }, { pk: '42' }, { ver: 1 },
    { wi_arn: watConfig.DSH_WAT_WORKLOAD_ARN + '-other' }, { jku: 'https://other.test/keys' },
    { end_user_sub: 'alice' }, { end_user_aud: 'client' }]) await assert.rejects(login(await wat(null, changes)));
  await assert.rejects(login(await wat('alice', {}, (await generateKeyPair('RS256')).privateKey)));
  await assert.rejects(login(agent, { 'x-agentcore-accessor-subjectid': 'alice' }));
  await assert.rejects(login(agent, { 'x-agentcore-accessor-jwt': 'unexpected' }));
  assert.deepEqual(await identify(new Headers()), { owner: 'fixed-owner', user: false });
  for (const headers of [{ 'x-agentcore-accessor-subjectid': 'alice' }, { 'x-agentcore-accessor-jwt': 'raw' },
    { 'x-agentcore-accessor-wat': '' }, { 'x-agentcore-workspace-id': 'other' }]) await assert.rejects(identify(new Headers(headers)));
  const seen = [];
  const app = endpoint({ async prepare() {}, async close() {}, async run(_thread, _prompt, _memory, _signal, _emit, options) {
    seen.push(options.caller.owner);
    return { completion: { finishReason: 'stop' } };
  } }, identify);
  const url = await app.server.start({ port: 0, hostname: '127.0.0.1' });
  t.after(() => app.stop());
  const messages = [{ id: 'm', role: 'user', content: 'ping' }];
  for (const [path, body] of [
    ['/ag-ui/agent', { threadId: 'shared', runId: 'r', messages, tools: [], state: {}, context: [], forwardedProps: {} }],
    ['/openai/v1/chat/completions', { model: 'agentcore', messages }],
  ]) {
    for (const [token, status, expected] of [[undefined, 200, 'fixed-owner'], [agent, 200, 'fixed-owner'], [await wat('alice'), 200, owner], ['invalid', 401]]) {
      const before = seen.length;
      const r = await fetch(new URL(path, url), { method: 'POST', headers: { 'content-type': 'application/json',
        ...(token ? { 'x-agentcore-accessor-wat': token } : {}), 'x-session-id': 'shared' }, body: JSON.stringify(body) });
      assert.equal(r.status, status);
      await r.text();
      assert.deepEqual(seen.slice(before), expected ? [expected] : []);
    }
  }
});
