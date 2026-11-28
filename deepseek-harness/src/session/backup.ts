import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';

import type { Completion } from '../dsh-adapter/completion.js';

const receipts = '.agentcore-runs';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type RunIndex = Record<string, { inputHash: string; revision: string; completion?: Completion }>;
export interface RunKey { runId: string; input: string; maxTokens?: number }

function inputHash(key: RunKey) {
  return key.maxTokens === undefined ? digest(key.input) : 'cap:' + digest(JSON.stringify([key.input, key.maxTokens]));
}

// A revision is visible only after its nonempty directory is atomically renamed.
// Two replicas based on the same revision cannot both publish the next one.
export async function openSnapshot(root: string, owner: string, thread: string) {
  const id = createHash('sha256').update(JSON.stringify([owner, thread])).digest('hex');
  const directory = join(root, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  async function latestRevision() {
    return (await readdir(directory)).filter(name => /^\d{12}$/.test(name)).sort().at(-1);
  }
  let latest = await latestRevision();
  let runs: RunIndex = {};
  if (latest) {
    const source = join(directory, latest);
    const metadata = join(source, receipts);
    // Revisions written before run receipts contain only the native DSH files.
    if ((await readdir(source)).includes(receipts)) {
      runs = JSON.parse(await readFile(join(metadata, 'index.json'), 'utf8'));
    }
  }
  return {
    id,
    get resumed() { return latest !== undefined; },
    async restoreInto(home: string) {
      if (!latest) return;
      const source = join(directory, latest);
      const metadata = join(source, receipts);
      await cp(source, join(home, 'sessions'), { recursive: true, filter: path => path !== metadata });
      console.info(JSON.stringify({ event: 'dsh.session.restored', session: id, revision: latest, host: hostname() }));
    },
    async current() { return latest === await latestRevision(); },
    async replay(key: RunKey) {
      const receipt = runs[digest(key.runId)];
      if (!receipt) return;
      if (receipt.inputHash !== inputHash(key)) throw new Error('Run ID already committed with different input');
      return { answer: await readFile(join(directory, receipt.revision, receipts, 'answer'), 'utf8'),
        completion: receipt.completion ?? { finishReason: 'stop' as const } };
    },
    async commit(home: string, signal?: AbortSignal, completed?: { key: RunKey; answer: string; completion?: Completion }) {
      const next = String(Number(latest ?? 0) + 1).padStart(12, '0');
      const staging = await mkdtemp(join(directory, '.pending-'));
      try {
        await cp(join(home, 'sessions'), staging, { recursive: true });
        if (!(await readdir(staging)).length) throw new Error('Empty native session checkpoint');
        let index = runs;
        if (completed) {
          index = { ...runs, [digest(completed.key.runId)]: { inputHash: inputHash(completed.key), revision: next, completion: completed.completion } };
        }
        if (Object.keys(index).length) {
          const metadata = join(staging, receipts);
          await mkdir(metadata, { mode: 0o700 });
          await writeFile(join(metadata, 'index.json'), JSON.stringify(index), { mode: 0o600 });
          if (completed) await writeFile(join(metadata, 'answer'), completed.answer, { mode: 0o600 });
        }
        signal?.throwIfAborted();
        await rename(staging, join(directory, next));
        latest = next;
        runs = index;
        console.info(JSON.stringify({ event: 'dsh.session.committed', session: id, revision: next, host: hostname() }));
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
}

export async function restore(root: string, owner: string, thread: string, home: string) {
  const snapshot = await openSnapshot(root, owner, thread);
  await snapshot.restoreInto(home);
  return { id: snapshot.id, resumed: snapshot.resumed, current: snapshot.current,
    commit: (signal?: AbortSignal) => snapshot.commit(home, signal) };
}
