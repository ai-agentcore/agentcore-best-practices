import { mkdir, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { AgentCore } from 'alibabacloud-agentcore-sdk';
import { endpointIdentity } from './endpoint/identity.js';
import { ConfiguredHarness } from './agent-config.js';
import { endpoint } from './endpoint/server.js';

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('Missing ' + name);
  return value;
}

const core = AgentCore.auto();
const backupRoot = resolve(required('DSH_BACKUP_ROOT'));
if (process.env.DSH_NAS_MOUNT) {
  const mount = resolve(process.env.DSH_NAS_MOUNT);
  const suffix = relative(mount, backupRoot);
  const target = await realpath(mount);
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  if (suffix === '..' || suffix.startsWith('../') || isAbsolute(suffix) ||
      !mounts.split('\n').some(line => line.split(' ')[4] === target)) {
    throw new Error('The configured NAS mount is absent or does not contain DSH_BACKUP_ROOT');
  }
}
await mkdir(backupRoot, { recursive: true, mode: 0o700 });
const runtime = new ConfiguredHarness(core, {
  backupRoot,
  workspace: resolve(process.env.DSH_WORKSPACE_ROOT || join(tmpdir(), 'dsh-workspaces')),
});
const service = endpoint(runtime, endpointIdentity());
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try { await service.stop(); } finally { await core.close(); }
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  const address = await service.server.start({
    hostname: process.env.DSH_LISTEN_HOST || '127.0.0.1',
    port: Number(process.env.PORT || 9000),
  });
  if (!stopping) console.log('DSH endpoint ready at ' + address);
} catch (error) {
  await stop();
  throw error;
}
