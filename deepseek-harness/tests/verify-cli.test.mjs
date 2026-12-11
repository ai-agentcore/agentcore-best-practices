import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./e2e/verify.mjs', import.meta.url));
const modes = ['skill', 'agui-skill', 'seed', 'restore', 'memory-seed', 'memory-recall'];
const documentedEnv = ['AGENTCORE_ENDPOINT', 'AGENTCORE_ENDPOINT_API_KEY', 'AGENTCORE_USER_JWT', 'TEST_THREAD', 'TEST_MARKER'];
// Every network call goes through fetch, so the preload records the first attempt and then fails it.
const networkTrap = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async (...args) => {"
  + " const { writeFileSync } = await import('node:fs');"
  + ' writeFileSync(process.env.VERIFY_NETWORK_FLAG, String(args[0]));'
  + " throw new Error('NETWORK_TRAP'); };");

function run(args, extraEnv = {}) {
  const flag = join(mkdtempSync(join(tmpdir(), 'dsh-verify-cli-')), 'network-flag');
  const env = { ...process.env, ...extraEnv, VERIFY_NETWORK_FLAG: flag };
  for (const name of documentedEnv) if (!Object.hasOwn(extraEnv, name)) delete env[name];
  const result = spawnSync(process.execPath, ['--import', networkTrap, script, ...args], { env, encoding: 'utf8' });
  assert.equal(result.error, undefined);
  return { ...result, networkRequest: existsSync(flag) ? readFileSync(flag, 'utf8') : null };
}

test('--help lists the modes and environment variables without an Endpoint, credentials or network', () => {
  for (const flag of ['--help', '-h']) {
    const result = run([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.networkRequest, null);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.includes('node tests/e2e/verify.mjs [mode]'));
    for (const mode of modes) assert.ok(result.stdout.includes(mode + ' '), `--help does not document ${mode}`);
    for (const name of documentedEnv) assert.ok(result.stdout.includes(name), `--help does not document ${name}`);
  }
});

test('--help states the two-step requirements of seed, restore, memory-seed and memory-recall', () => {
  const { stdout } = run(['--help']);
  assert.match(stdout, /Required by seed, restore, memory-seed and\s+memory-recall/);
  assert.match(stdout, /Required by those four two-step modes/);
  assert.ok(stdout.includes('<TEST_THREAD>-recall'), 'memory-recall does not document its session suffix');
  assert.match(stdout, /skill and agui-skill never require it and fall back to a\s+random UUID/);
  assert.match(stdout, /two-step modes: set both TEST_THREAD and\s+TEST_MARKER/);
});

test('--help wins over an invalid mode and still exits 0', () => {
  const result = run(['bogus', '--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.networkRequest, null);
  assert.ok(result.stdout.includes('Usage:'));
});

test('a normal run without AGENTCORE_ENDPOINT explains the missing variable and exits non-zero', () => {
  for (const args of [[], ['skill'], ['agui-skill']]) {
    const result = run(args);
    assert.notEqual(result.status, 0, 'a run without AGENTCORE_ENDPOINT must fail');
    assert.equal(result.networkRequest, null);
    assert.match(result.stderr, /AGENTCORE_ENDPOINT is not set/);
    assert.match(result.stderr, /verify\.mjs --help/);
    assert.doesNotMatch(result.stderr, /Invalid URL/);
    assert.equal(result.stdout, '');
  }
});

test('an invalid Endpoint is reported without echoing the configured value', () => {
  const configured = 'not-a-url with spaces and token-value';
  const malformed = run([], { AGENTCORE_ENDPOINT: configured });
  assert.equal(malformed.status, 2, malformed.stderr);
  assert.equal(malformed.networkRequest, null);
  assert.match(malformed.stderr, /AGENTCORE_ENDPOINT is not a valid absolute URL/);
  assert.ok(!malformed.stderr.includes(configured), 'the configured value must not be printed');
  assert.ok(!malformed.stderr.includes('token-value'), 'the configured value must not be printed');
  assert.doesNotMatch(malformed.stderr, /Invalid URL/);

  const unsupported = run([], { AGENTCORE_ENDPOINT: 'ftp://agent.example.com/demo' });
  assert.equal(unsupported.status, 2, unsupported.stderr);
  assert.equal(unsupported.networkRequest, null);
  assert.match(unsupported.stderr, /must use the http:\/\/ or https:\/\/ scheme/);
  assert.ok(!unsupported.stderr.includes('ftp://'), 'the configured value must not be printed');
});

test('plain HTTP stays usable; HTTPS is required only when credentials are sent', () => {
  const anonymous = run(['agui-skill'], { AGENTCORE_ENDPOINT: 'http://agent.example.com/demo' });
  assert.notEqual(anonymous.status, 2, `a plain HTTP Endpoint must not be a usage error: ${anonymous.stderr}`);
  assert.match(anonymous.networkRequest ?? '', /^http:\/\/agent\.example\.com\/demo\/ag-ui\/agent$/);

  for (const credentials of ['AGENTCORE_ENDPOINT_API_KEY', 'AGENTCORE_USER_JWT']) {
    const guarded = run(['skill'], { AGENTCORE_ENDPOINT: 'http://agent.example.com/demo', [credentials]: 'fixture' });
    assert.equal(guarded.status, 1);
    assert.equal(guarded.networkRequest, null);
    assert.match(guarded.stderr, /Use HTTPS when sending Endpoint credentials/);
  }
});

test('an unknown option or mode is rejected before any network call', () => {
  const option = run(['--phase', 'skill'], { AGENTCORE_ENDPOINT: 'http://127.0.0.1:9/agent' });
  assert.equal(option.status, 2, option.stderr);
  assert.equal(option.networkRequest, null);
  assert.match(option.stderr, /unknown option --phase/);

  const mode = run(['bogus'], { AGENTCORE_ENDPOINT: 'http://127.0.0.1:9/agent' });
  assert.equal(mode.status, 2, mode.stderr);
  assert.equal(mode.networkRequest, null);
  for (const name of modes) assert.ok(mode.stderr.includes(name), `error omits ${name}`);
});

test('a second positional argument is a usage error instead of silently switching modes', () => {
  for (const args of [['agui-skill', 'seed'], ['seed', 'agui-skill'], ['skill', 'skill']]) {
    const result = run(args, { AGENTCORE_ENDPOINT: 'http://127.0.0.1:9/agent', TEST_THREAD: 't', TEST_MARKER: 'm' });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.networkRequest, null);
    assert.match(result.stderr, /expected one mode argument, got 2/);
    assert.equal(result.stdout, '');
  }
});

test('the existing positional modes and the two-step requirements are unchanged', () => {
  for (const args of [[], ['skill'], ['agui-skill']]) {
    const result = run(args, { AGENTCORE_ENDPOINT: 'http://127.0.0.1:9/agent' });
    assert.notEqual(result.status, 2, `mode arguments must not be rejected: ${result.stderr}`);
    assert.match(result.networkRequest ?? '', /\/agent\/ag-ui\/agent$/, 'the AG-UI mode must reach the Endpoint');
  }

  const seed = run(['seed'], { AGENTCORE_ENDPOINT: 'http://127.0.0.1:9/agent' });
  assert.equal(seed.status, 1);
  assert.equal(seed.networkRequest, null);
  assert.match(seed.stderr, /Provide TEST_THREAD and TEST_MARKER/);

  const recall = run(['memory-recall'], { AGENTCORE_ENDPOINT: 'http://127.0.0.1:9/agent' });
  assert.equal(recall.status, 1);
  assert.equal(recall.networkRequest, null);
  assert.match(recall.stderr, /Provide TEST_THREAD and TEST_MARKER/);
});
