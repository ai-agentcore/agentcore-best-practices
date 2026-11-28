import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type HarnessSession } from '@deepseek-ai/dsh-sdk-client';
import { EventType, AgentEvent } from 'alibabacloud-agentcore-sdk/server';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { bindMemory } from '../context/memory.js';
import { allowsCaller, type AgentTools } from './tool-config.js';
import { openSnapshot, type RunKey } from '../session/backup.js';
import { projectSession } from './events.js';

import { tokenLimit, TurnFailure, turnUsage, type Completion } from './completion.js';

const moduleDir = dirname(fileURLToPath(import.meta.url));
export interface Caller { owner: string; wat?: string; user: boolean; delegatedWat?: () => Promise<string> }
export type Runtime = Pick<HarnessRuntime, 'prepare' | 'run' | 'close'> & { ready?: boolean };

export interface Settings {
  model: string;
  revision?: string;
  contextSize?: number;
  thinking?: string;
  connection?: string;
  memoryStore?: string;
  skillNames?: string[];
  memory?(owner: string): ReturnType<typeof bindMemory>;
  tools?: AgentTools;
  maxTokens?: number;
  url: string;
  headers(): Promise<Readonly<Record<string, string>>>;
  instruction: string;
  skillDirs: string[];
  backupRoot: string;
  workspace: string;
}

type HeaderSet = Readonly<Record<string, string>>;
type Snapshot = Awaited<ReturnType<typeof openSnapshot>>;

async function startWorker(settings: Settings, headers: HeaderSet, maxTokens = settings.maxTokens) {
  const started = performance.now();
  const home = await mkdtemp(join(tmpdir(), 'dsh-host-'));
  const memoryFile = join(home, 'turn-memory');
  const accessorFile = settings.tools?.mcp.some(binding => !binding.url || binding.allowedOwners !== undefined) ? join(home, 'turn-mcp-accessor') : undefined;
  const runtimeEnv: Record<string, string> = {};
  if (accessorFile) {
    for (const name of ['AGENTCORE_CONFIG_PATH', 'AGENTCORE_ENV_PATH', 'AGENTCORE_CONTROL_ENDPOINT']) {
      if (process.env[name]) runtimeEnv[name] = process.env[name];
    }
    runtimeEnv.DSH_MCP_ACCESSOR_FILE = accessorFile;
  }
  const cwd = join(home, 'launch');
  const headerKey = JSON.stringify(headers);
  const bearer = headers.authorization?.replace(/^Bearer /i, '');
  const modelHeaders = { ...headers };
  if (bearer) delete modelHeaders.authorization;
  const harness = new DeepSeekHarness({
    reasoningEffort: settings.thinking ? ReasoningEffortId(settings.thinking) : undefined,
    profile: 'sdk', provider: 'agentcore', model: settings.model, maxTokens,
    patches: [join(moduleDir, '../../profile.patch.yml')], dshHome: home,
    cwd, processCwd: cwd, initializeTimeoutMs: 60000,
    env: { ...runtimeEnv, DSH_AGENT_TOOLS: JSON.stringify(settings.tools), PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', DSH_TURN_MEMORY_FILE: memoryFile,
      DSH_THINKING_LEVEL: settings.thinking ?? '',
      DSH_MODEL_DEFINITION: JSON.stringify([{ id: settings.model, input: ['text'], contextWindow: settings.contextSize,
        maxTokens: settings.maxTokens, ...(settings.thinking ? { reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } } : {}) }]),
      DSH_MODEL_URL: settings.url, DSH_MODEL_KEY: bearer || 'agentcore',
      DSH_MODEL_HEADERS: JSON.stringify(modelHeaders), DSH_INSTRUCTION: settings.instruction,
      DSH_SKILL_DIRS: JSON.stringify(settings.skillDirs) },
  });
  async function close() {
    await harness.close();
    await rm(home, { recursive: true, force: true });
  }
  try {
    await mkdir(cwd);
    await writeFile(memoryFile, '', { mode: 0o600 });
    await harness.start();
    console.info(JSON.stringify({ event: 'dsh.harness.ready', elapsedMs: Math.round(performance.now() - started) }));
    let alive = true;
    // The SDK fails subscriptions if the subprocess exits while waiting for a turn.
    const lifetime = harness.client.subscribe(() => false);
    void lifetime.next().catch(() => { alive = false; }).finally(() => lifetime.close());
    return { harness, home, memoryFile, accessorFile, bindings: settings.tools?.mcp ?? [], matches: (key: string, cap: number | undefined) => alive && headerKey === key && maxTokens === cap, close };
  } catch (error) { await close(); throw error; }
}

type Worker = Awaited<ReturnType<typeof startWorker>>;
type Bound = { thread: string; worker: Worker; snapshot: Snapshot; session: HarnessSession };

async function runTurn(bound: Bound, prompt: string, memory: string, signal: AbortSignal,
  emit: (event: AgentEvent) => void, streamText: boolean, caller: Caller, key?: RunKey) {
  const { snapshot, session, worker } = bound;
  const client = worker.harness.client;
  const checkpoints = client.subscribe(n => n.method === 'agentcore.checkpoint' && n.params.sessionId === snapshot.id);
  const abort = () => { void worker.harness.close().catch(() => {}); };
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    await writeFile(worker.memoryFile, memory);
    if (worker.accessorFile) {
      let wat = caller.wat;
      if (!wat && caller.delegatedWat && worker.bindings.some(b => !b.url && allowsCaller(b, caller))) {
        try { wat = await caller.delegatedWat(); }
        catch (error) {
          const code = (error as { code?: unknown })?.code;
          console.warn(JSON.stringify({ event: 'dsh.mcp.exchange_failed', session: snapshot.id,
            code: typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(code) ? code : 'ExchangeFailed' }));
        }
      }
      signal.throwIfAborted();
      await writeFile(worker.accessorFile, JSON.stringify({ owner: caller.owner, user: caller.user, wat, session: snapshot.id }), { mode: 0o600 });
    }
    const result = await session.run(prompt, { onNotification: projectSession(snapshot.id, emit, streamText) });
    signal.throwIfAborted();
    const end = result.events.findLast(e => e.type === 'turn/end');
    const reason = end?.data.reason;
    const usage = turnUsage(result.events);
    if (!end || (reason?.kind !== 'completed' && reason?.kind !== 'max-tokens')) {
      const code = reason?.kind === 'aborted' ? 'RUN_CANCELLED' :
        'DSH_' + (reason?.kind === 'error' ? reason.error.code : reason?.kind ?? 'missing_terminal').toUpperCase();
      throw new TurnFailure(code, usage);
    }
    // SDK idle and durable JSONL completion are separate notifications.
    const timeout = setTimeout(abort, 60000);
    try {
      let ack;
      do { ack = await checkpoints.next(); } while (ack.params.seq !== end.seq);
      if (ack.params.flushed !== true) throw new Error('DSH session flush failed');
    } finally { clearTimeout(timeout); }
    const completion: Completion = { finishReason: reason.kind === 'max-tokens' ? 'max_tokens' : 'stop', usage };
    await snapshot.commit(worker.home, signal, key && { key, answer: result.finalResponse, completion });
    return { id: snapshot.id, answer: result.finalResponse, completion, replayed: false };
  } finally {
    checkpoints.close();
    signal.removeEventListener('abort', abort);
    if (worker.accessorFile) await rm(worker.accessorFile, { force: true });
  }
}

// One unbound worker for the next new session, one idle worker for a follow-up.
// In-flight sessions always own their child; SDK cancellation closes that child.
export class HarnessRuntime {
  private spare?: Promise<Worker>;
  private idle?: Bound;
  private closed = false;

  constructor(private readonly settings: Settings, private readonly owner?: string) {}

  private async headers() {
    return Object.fromEntries(new Headers(await this.settings.headers()));
  }

  async prepare() {
    if (this.closed) throw new Error('DSH runtime stopped');
    const pending = this.spare ??= this.headers().then(headers => startWorker(this.settings, headers));
    try { await pending; } catch (error) {
      if (this.spare === pending) this.spare = undefined;
      throw error;
    }
  }

  async run(thread: string, prompt: string, memory: string, signal: AbortSignal,
    emit: (event: AgentEvent) => void,
    options: { streamText?: boolean; retain?: boolean; receivedAt?: number; caller?: Caller; runId?: string; configMs?: number; input?: string; runKey?: RunKey; maxTokens?: number } = {}) {
    const started = performance.now();
    const cap = tokenLimit(options.maxTokens, this.settings.maxTokens);
    signal.throwIfAborted();
    if (this.closed) throw new Error('DSH runtime stopped');
    const caller = options.caller ?? (this.owner ? { owner: this.owner, user: false } : undefined);
    if (!caller) throw new Error('Missing caller');
    const scope = JSON.stringify([caller.owner, thread]);
    const cached = this.idle?.thread === scope ? this.idle.snapshot : undefined;
    const snapshot = cached && await cached.current() ? cached : await openSnapshot(this.settings.backupRoot, caller.owner, thread);
    const trace = { runId: options.runId, session: snapshot.id, revision: this.settings.revision,
      model: this.settings.model, connection: this.settings.connection, thinking: this.settings.thinking,
      contextSize: this.settings.contextSize, maxTokens: cap, memoryStore: this.settings.memoryStore,
      skills: this.settings.tools?.skill === false ? [] : this.settings.skillNames,
      skillEnabled: this.settings.tools?.skill ?? true, mcp: this.settings.tools?.mcp.map(({server, tools}) => ({server, tools})) };
    if (options.runKey) {
      const saved = await snapshot.replay(options.runKey);
      if (saved) {
        signal.throwIfAborted();
        if (saved.answer) emit(new AgentEvent(EventType.TEXT, { delta: saved.answer }));
        console.info(JSON.stringify({ event: 'dsh.run.replayed', runId: trace.runId, session: trace.session, admittedRevision: trace.revision }));
        return { id: snapshot.id, ...saved, replayed: true, reused: false };
      }
    }
    const recallStarted = performance.now();
    const boundMemory = this.settings.memory?.(caller.owner);
    let context: string;
    try { context = boundMemory ? await boundMemory.recall(options.input ?? prompt, signal) : memory; }
    catch { signal.throwIfAborted(); console.warn('dsh.memory.recall_failed'); context = ''; }
    const recallMs = Math.round(performance.now() - recallStarted);
    signal.throwIfAborted();
    const headers = await this.headers();
    if (this.closed) throw new Error('DSH runtime stopped');
    const key = JSON.stringify(headers);
    let bound = this.idle?.thread === scope ? this.idle : undefined;
    if (bound) this.idle = undefined;
    let worker = bound?.worker;
    try {
      if (bound && (!bound.worker.matches(key, cap) || bound.snapshot !== snapshot)) {
        await bound.worker.close();
        worker = undefined;
        bound = undefined;
      }
      const reused = Boolean(bound);
      let source = 'session';
      if (!bound) {
        const spare = cap === this.settings.maxTokens ? this.spare : undefined;
        if (spare) this.spare = undefined;
        worker = spare ? await spare : undefined;
        if (worker && !worker.matches(key, cap)) { await worker.close(); worker = undefined; }
        source = worker ? 'prepared' : 'on-demand';
        worker ??= await startWorker(this.settings, headers, cap);
        signal.throwIfAborted();
        await snapshot.restoreInto(worker.home);
        const workspace = join(this.settings.workspace, snapshot.id);
        await mkdir(workspace, { recursive: true, mode: 0o700 });
        const session = snapshot.resumed ? await worker.harness.resumeSession(snapshot.id) : worker.harness.session(snapshot.id);
        await session.setWorkingDirectory(workspace);
        bound = { thread: scope, session, snapshot, worker };
      }
      const boundMs = Math.round(performance.now() - started) - recallMs;
      let first = true, firstReasoning = true;
      console.info(JSON.stringify({ event: 'dsh.run.started', ...trace, worker: source, configMs: options.configMs, recallMs }));
      const result = await runTurn(bound, prompt, context, signal, event => {
        emit(event);
        if (firstReasoning && event.event === EventType.REASONING) {
          firstReasoning = false;
          console.info(JSON.stringify({ event: 'dsh.run.first_reasoning', ...trace, elapsedMs: Math.round(performance.now() - (options.receivedAt ?? started)) }));
        }
        if (first && options.streamText && event.event === EventType.TEXT) {
          first = false;
          const now = performance.now();
          console.info(JSON.stringify({ event: 'dsh.run.first_text', ...trace,
            worker: source, boundMs, recallMs, adapterFirstTextMs: Math.round(now - started) - recallMs,
            endpointFirstTextMs: options.receivedAt === undefined ? undefined : Math.round(now - options.receivedAt) }));
        }
      }, options.streamText === true, caller, options.runKey);
      if (boundMemory) {
        try { await boundMemory.record(result.id, options.input ?? prompt, result.answer); }
        catch { console.warn('dsh.memory.record_failed'); }
      }
      if (options.retain !== false && !this.closed && !signal.aborted) {
        const previous = this.idle;
        this.idle = bound;
        worker = undefined;
        await previous?.worker.close();
      }
      return { ...result, reused };
    } finally {
      await worker?.close();
      if (!this.closed && !this.spare) void this.prepare().catch(() => {
        console.warn('DSH background initialization failed; next request will initialize on demand');
      });
    }
  }

  async close() {
    this.closed = true;
    const { spare, idle } = this;
    this.spare = this.idle = undefined;
    await Promise.all([idle?.worker.close(), spare?.then(worker => worker.close(), () => {})]);
  }
}
