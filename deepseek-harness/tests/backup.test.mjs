import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSnapshot, restore } from '../dist/session/backup.js';

test('a concurrent stale writer cannot overwrite the winner, and users have separate histories', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backup-cas-'));
  const disk = join(base, 'durable');
  try {
    const sessions = await Promise.all(['first', 'stale'].map(async label => {
      const home = join(base, label);
      const session = await restore(disk, 'alice', 'conversation', home);
      await mkdir(join(home, 'sessions'), { recursive: true });
      await writeFile(join(home, 'sessions', 'session.jsonl'), label);
      return session;
    }));
    await sessions[0].commit();
    await assert.rejects(sessions[1].commit(), error => ['ENOTEMPTY', 'EEXIST'].includes(error.code));
    const recovered = await restore(disk, 'alice', 'conversation', join(base, 'verify'));
    assert.equal(recovered.resumed, true);
    assert.equal(await readFile(join(base,'verify/sessions/session.jsonl'), 'utf8'), 'first');
    const other = await restore(disk, 'bob', 'conversation', join(base, 'bob'));
    assert.notEqual(other.id, recovered.id);
    assert.equal(other.resumed, false);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('legacy revisions resume and unkeyed turns preserve earlier AG-UI receipts', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backup-legacy-'));
  try {
    const disk = join(base, 'durable'), home = join(base, 'home');
    const empty = await openSnapshot(disk, 'owner', 'thread');
    const legacy = join(disk, empty.id, '000000000001');
    await mkdir(legacy);
    await writeFile(join(legacy, 'native.jsonl'), 'old history');
    const snapshot = await openSnapshot(disk, 'owner', 'thread');
    await snapshot.restoreInto(home);
    assert.equal(await readFile(join(home, 'sessions/native.jsonl'), 'utf8'), 'old history');
    const key = { runId: 'a', input: 'hi' };
    await snapshot.commit(home, undefined, { key, answer: '' });
    await snapshot.commit(home);
    const reopened = await openSnapshot(disk, 'owner', 'thread');
    assert.deepEqual(await reopened.replay(key), { answer: '', completion: { finishReason: 'stop' } });
    const fresh = join(base, 'fresh');
    await reopened.restoreInto(fresh);
    assert.deepEqual(await readdir(join(fresh, 'sessions')), ['native.jsonl']);
  } finally { await rm(base, { recursive: true, force: true }); }
});
