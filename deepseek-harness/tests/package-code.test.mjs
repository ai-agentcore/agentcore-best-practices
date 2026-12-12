import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const harness = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(harness, 'scripts', 'package-code.sh');
const containerId = 'stub-container-1';

const commandPath = name => spawnSync('sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' }).stdout?.trim() || '';
const zip = commandPath('zip');
const unzip = commandPath('unzip');
const skip = zip && unzip ? false : 'package-code.sh regression needs zip and unzip in PATH';

const APP_FILES = {
  'package.json': '{"name":"package-code-fixture","private":true}\n',
  'profile.patch.yml': 'plugins: []\n',
  'dist/main.js': 'console.log("main");\n',
  'dist/keep.js': 'export const kept = 1;\n',
  'dist/keep.js.map': '{"version":3}\n',
  'dist/types.d.ts': 'export declare const kept: number;\n',
  'node_modules/dep/index.js': 'module.exports = 1;\n',
  'node_modules/dep/package-lock.json': '{"lockfileVersion":3}\n',
  'node_modules/.package-lock.json': '{"hidden":true}\n',
  'node_modules/.bin/dep': '#!/usr/bin/env node\n',
};

async function writeAppTree(app, { entry, packages }) {
  for (const [rel, content] of Object.entries(APP_FILES)) {
    if (!entry && rel === 'dist/main.js') continue;
    const target = join(app, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  if (!entry) {
    const extra = join(app, 'dist/extra');
    await mkdir(extra, { recursive: true });
    await writeFile(join(extra, 'index.js'), 'export {}; // keeps dist non-empty without the entry\n');
  }
  // Filler packages make the entry list as long as a real node_modules tree, so
  // the archive check has to consume more than one pipe buffer of entries.
  for (let index = 0; index < packages; index++) {
    const name = index.toString().padStart(4, '0');
    const pkg = join(app, 'node_modules', `pkg-${name}`);
    const lib = join(pkg, 'lib');
    await mkdir(lib, { recursive: true });
    await writeFile(join(pkg, 'package.json'), `{"name":"pkg-${name}","version":"1.0.0"}\n`);
    await writeFile(join(pkg, 'index.js'), `module.exports = ${index};\n`);
    for (let file = 0; file < 10; file++) await writeFile(join(lib, `module-${file}.js`), `export const value = ${file};\n`);
  }
}

// Stand-in for the docker CLI: reports the requested platform, copies the
// fixture "image /app" tree and records every invocation, so a test can assert
// that the temporary container was removed again.
const DOCKER_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "$STUB_DOCKER_LOG"
case "$1" in
  image)
    printf '%s\\n' "$STUB_PLATFORM"
    ;;
  create)
    if [[ -n "\${STUB_CREATE_FAIL:-}" ]]; then
      printf 'simulated docker create failure\\n' >&2
      exit 125
    fi
    printf '%s\\n' "$STUB_CONTAINER_ID"
    ;;
  cp)
    if [[ -n "\${STUB_CP_FAIL:-}" ]]; then
      printf 'simulated docker cp failure\\n' >&2
      exit 1
    fi
    mkdir -p "$3"
    cp -a "$STUB_APP_DIR/." "$3/"
    ;;
  rm)
    ;;
  *)
    printf 'unexpected docker command: %s\\n' "$1" >&2
    exit 1
    ;;
esac
`;

async function sandbox(t, { entry = true, platform = 'linux/amd64', packages = 0 } = {}) {
  // The stub commands are injected through PATH, and a colon in a PATH entry
  // splits it, so the sandbox never lives under a base path containing one.
  const base = tmpdir().includes(':') ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(base, 'dsh-package-code-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const stubs = join(root, 'stubs');
  const outDir = join(root, 'out');
  await mkdir(app, { recursive: true });
  await mkdir(join(stubs), { recursive: true });
  await mkdir(outDir, { recursive: true });
  await writeAppTree(app, { entry, packages });
  const dockerLog = join(root, 'docker.log');
  await writeFile(join(stubs, 'docker'), DOCKER_STUB);
  await chmod(join(stubs, 'docker'), 0o755);
  return { root, app, stubs, outDir, dockerLog, output: join(outDir, 'package.zip'), platform };
}

async function writeStub(stubs, name, body) {
  await writeFile(join(stubs, name), body);
  await chmod(join(stubs, name), 0o755);
}

function runPackager(box, { args, env = {} } = {}) {
  return spawnSync('bash', [script, ...(args ?? ['dsh-fixture', box.output])], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${box.stubs}:${process.env.PATH}`,
      STUB_DOCKER_LOG: box.dockerLog,
      STUB_APP_DIR: box.app,
      STUB_CONTAINER_ID: containerId,
      STUB_PLATFORM: box.platform,
      ...env,
    },
  });
}

const entriesOf = archive => {
  const result = spawnSync('unzip', ['-Z1', archive], { encoding: 'utf8' });
  assert.equal(result.status, 0, `unzip -Z1 ${archive} failed: ${result.stderr}`);
  return result.stdout.split('\n').filter(Boolean);
};

const exists = async path => stat(path).then(() => true, () => false);

const leftovers = async dir => (await readdir(dir)).filter(name => name !== 'package.zip');

test('a successful run publishes a complete archive and removes its temporary state', { skip }, async t => {
  const box = await sandbox(t);
  const result = runPackager(box);
  assert.equal(result.status, 0, `expected success, stderr: ${result.stderr}`);
  assert.equal(spawnSync('unzip', ['-tqq', box.output]).status, 0, 'the published archive must be readable');

  const entries = entriesOf(box.output);
  assert.deepEqual([...new Set(entries.map(e => e.split('/')[0]))].sort(), ['dist', 'node_modules', 'package.json', 'profile.patch.yml']);
  for (const kept of ['dist/main.js', 'dist/keep.js', 'node_modules/dep/index.js', 'node_modules/dep/package-lock.json']) {
    assert.ok(entries.includes(kept), `${kept} must stay in the archive`);
  }
  for (const dropped of ['dist/keep.js.map', 'dist/types.d.ts', 'node_modules/.package-lock.json', 'node_modules/.bin/dep']) {
    assert.ok(!entries.includes(dropped), `${dropped} must stay excluded`);
  }

  assert.deepEqual(await leftovers(box.outDir), [], 'no temporary file may stay next to the published archive');
  const dockerCalls = (await readFile(box.dockerLog, 'utf8')).trim().split('\n');
  assert.ok(dockerCalls.some(call => call.includes(`rm -f ${containerId}`)), `temporary container must be removed, got: ${dockerCalls.join(' | ')}`);
});

test('a compression failure leaves no partial archive and the same path can be retried', { skip }, async t => {
  const box = await sandbox(t);
  const counter = join(box.root, 'zip-calls');
  await writeStub(box.stubs, 'zip', `#!/usr/bin/env bash
set -euo pipefail
calls=$(cat "$STUB_ZIP_CALLS" 2>/dev/null || printf 0)
calls=$((calls + 1))
printf '%s' "$calls" > "$STUB_ZIP_CALLS"
archive=
for arg in "$@"; do
  case "$arg" in
    *.zip) archive=$arg; break ;;
  esac
done
if [[ "$calls" == 1 ]]; then
  [[ -n "$archive" ]] || { printf 'no archive argument\\n' >&2; exit 1; }
  printf 'PK\\003\\004half-written-archive' > "$archive"
  printf 'simulated compression failure\\n' >&2
  exit 12
fi
exec "$STUB_REAL_ZIP" "$@"
`);

  const failed = runPackager(box, { env: { STUB_ZIP_CALLS: counter, STUB_REAL_ZIP: zip } });
  assert.notEqual(failed.status, 0, 'a failing zip must make the run fail');
  assert.match(failed.stderr, /zip failed; nothing was published/);
  assert.equal(await exists(box.output), false, 'the target path must stay empty after a failure');
  assert.deepEqual(await leftovers(box.outDir), [], 'the half-written archive must be cleaned up');

  const retried = runPackager(box, { env: { STUB_ZIP_CALLS: counter, STUB_REAL_ZIP: zip } });
  assert.equal(retried.status, 0, `the retry on the same path must succeed, stderr: ${retried.stderr}`);
  assert.ok(entriesOf(box.output).includes('dist/main.js'));
});

test('a real scale package with a long entry list is published', { skip, timeout: 300000 }, async t => {
  const box = await sandbox(t, { packages: 200 });
  const result = runPackager(box);
  assert.equal(result.status, 0, `expected a large but valid package to be published, stderr: ${result.stderr}`);

  const listing = spawnSync('unzip', ['-Z1', box.output], { encoding: 'utf8' });
  assert.equal(listing.status, 0);
  const entries = listing.stdout.split('\n').filter(Boolean);
  // A list this long is what used to break the check: a reader that stops early
  // leaves the lister writing into a closed pipe, and pipefail turns that into a
  // failure for an otherwise valid package.
  assert.ok(listing.stdout.length > 64 * 1024, `the entry list must exceed one pipe buffer, got ${listing.stdout.length} bytes`);
  assert.ok(entries.includes('dist/main.js'), 'the deployment entry must stay in the archive');
  assert.ok(entries.includes('node_modules/pkg-0000/lib/module-9.js'), 'filler packages must be archived');
  assert.ok(entries.includes('node_modules/pkg-0199/index.js'));
  assert.deepEqual(await leftovers(box.outDir), [], 'no temporary file may stay next to a published archive');
});

test('an existing target file is never overwritten or removed', { skip }, async t => {
  const box = await sandbox(t);
  const previous = 'previous package bytes\n';
  await writeFile(box.output, previous);
  const result = runPackager(box);
  assert.notEqual(result.status, 0, 'an existing target must make the run fail');
  assert.match(result.stderr, /Refusing to overwrite existing file/);
  assert.equal(await readFile(box.output, 'utf8'), previous);
  assert.deepEqual(await readdir(box.outDir), ['package.zip']);
  assert.equal(await exists(box.dockerLog), false, 'an existing target must be rejected before docker runs');
});

test('an archive without dist/main.js is not published', { skip }, async t => {
  const box = await sandbox(t, { entry: false });
  const result = runPackager(box);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not contain dist\/main\.js/);
  assert.equal(await exists(box.output), false, 'an incomplete package must not appear at the target path');
  assert.deepEqual(await leftovers(box.outDir), []);
  assert.match(await readFile(box.dockerLog, 'utf8'), new RegExp(`rm -f ${containerId}`));
});

test('an unreadable archive is not published', { skip }, async t => {
  const box = await sandbox(t);
  await writeStub(box.stubs, 'zip', `#!/usr/bin/env bash
set -euo pipefail
archive=
for arg in "$@"; do
  case "$arg" in
    *.zip) archive=$arg; break ;;
  esac
done
printf 'not a zip archive' > "$archive"
exit 0
`);
  const result = runPackager(box);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot be read/);
  assert.equal(await exists(box.output), false);
  assert.deepEqual(await leftovers(box.outDir), []);
});

test('a failing docker create leaves the target path empty and reports the step', { skip }, async t => {
  const box = await sandbox(t);
  const result = runPackager(box, { env: { STUB_CREATE_FAIL: '1' } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /docker create failed/);
  assert.equal(await exists(box.output), false);
  assert.deepEqual(await leftovers(box.outDir), []);
  const calls = (await readFile(box.dockerLog, 'utf8')).trim().split('\n');
  assert.ok(calls.every(call => !call.startsWith('docker rm')), `no container was created, so none must be removed: ${calls.join(' | ')}`);
});

test('a failing docker cp cleans up the created container', { skip }, async t => {
  const box = await sandbox(t);
  const result = runPackager(box, { env: { STUB_CP_FAIL: '1' } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /docker cp failed/);
  assert.equal(await exists(box.output), false);
  assert.deepEqual(await leftovers(box.outDir), []);
  assert.match(await readFile(box.dockerLog, 'utf8'), new RegExp(`rm -f ${containerId}`));
});

test('a non amd64 image is rejected before anything is copied', { skip }, async t => {
  const box = await sandbox(t, { platform: 'linux/arm64' });
  const result = runPackager(box);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /require a linux\/amd64 image/);
  assert.equal(await exists(box.output), false);
  assert.ok(!(await readFile(box.dockerLog, 'utf8')).includes('create'));
});