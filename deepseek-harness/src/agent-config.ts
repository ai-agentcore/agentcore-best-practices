import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelClient, modelBaseURL } from 'alibabacloud-agentcore-sdk/model';
import type { AgentCore } from 'alibabacloud-agentcore-sdk';
import { loadAgentConfig, RuntimeEnvironmentProvider } from 'alibabacloud-agentcore-sdk/runtime';
import { HarnessRuntime, type Settings } from './dsh-adapter/harness.js';
import { bindMemory } from './context/memory.js';
import { tokenLimit } from './dsh-adapter/completion.js';
import { parseAgentTools } from './dsh-adapter/tool-config.js';

const keys = ['DSH_INSTRUCTION', 'DSH_AGENT_TOOLS', 'AGENTCORE_SKILLS', 'AGENTCORE_TEMPLATE_NAME',
  'AGENTCORE_TEMPLATE_VERSION', 'AGENTCORE_AGENT_SPEC_NAME', 'AGENTCORE_AGENT_SPEC_VERSION', 'AGENTCORE_MODEL_NAME', 'AGENTCORE_MODEL_CONNECTION', 'AGENTCORE_MODEL_CONNECTION_ID', 'DSH_MAX_TOKENS',
  'DSH_THINKING_LEVEL', 'DSH_CONTEXT_SIZE', 'AGENTCORE_MEMORY_STORE', 'DSH_AGENT_ID'] as const;
type Inputs = Partial<Record<typeof keys[number], string>>;

// Once the Controller has supplied a key, removing it must also remove the grant on this process.
function projectedInputs() {
  const fallback: Inputs = {};
  for (const key of keys) if (process.env[key] !== undefined) fallback[key] = process.env[key];
  const provider = new RuntimeEnvironmentProvider(process.env.AGENTCORE_ENV_PATH || undefined);
  let required = Boolean(process.env.AGENTCORE_ENV_PATH);
  return async () => {
    const env = await provider.read();
    if (!Object.keys(env).length) {
      // The SDK returns an empty map for both a missing file and an empty projection.
      if (!required && !existsSync(provider.path)) return { ...fallback };
      throw new Error('Missing or empty projected Agent environment');
    }
    required = true;
    const inputs: Inputs = {};
    for (const key of keys) {
      if (Object.hasOwn(env, key)) {
        delete fallback[key];
        inputs[key] = env[key];
      } else if (fallback[key] !== undefined) inputs[key] = fallback[key];
    }
    return inputs;
  };
}

type BaseSettings = Pick<Settings, 'workspace' | 'backupRoot'>;
async function loadSettings(core: AgentCore, inputs: Inputs, paths: BaseSettings) {
  const modelName = inputs.AGENTCORE_MODEL_NAME;
  if (!modelName) throw new Error('Missing AGENTCORE_MODEL_NAME');
  const connection = inputs.AGENTCORE_MODEL_CONNECTION;
  const id = inputs.AGENTCORE_MODEL_CONNECTION_ID;
  const url = process.env.DSH_DIRECT_MODEL_URL;
  let model: ModelClient;
  if (url) {
    if (!process.env.DSH_DIRECT_MODEL_KEY) throw new Error('Missing direct model key');
    model = ModelClient.direct({ provider: 'openai', baseURL: url, apiKey: process.env.DSH_DIRECT_MODEL_KEY, model: modelName });
  } else if (id) {
    if (!/^mc-[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid model connection ID');
    const configPath = process.env.AGENTCORE_CONFIG_PATH;
    const { modelGatewayUrl } = await loadAgentConfig(configPath);
    model = ModelClient.direct({ provider: 'openai', model: modelName,
      baseURL: modelBaseURL(modelGatewayUrl, id, 'OpenAI/v1'),
      headersProvider: async () => {
        const current = await loadAgentConfig(configPath);
        if (current.modelGatewayUrl !== modelGatewayUrl) throw new Error('Model gateway changed. Reload the Agent configuration.');
        return current.gatewayHeaders;
      } });
  } else {
    if (!connection) throw new Error('Missing model connection');
    model = await core.model(connection, { model: modelName });
  }
  if (model.settings.provider !== 'openai') throw new Error('Expected an OpenAI-compatible model');
  const limit = (value: string | undefined, ceiling?: number) => tokenLimit(value === undefined ? undefined : Number(value), ceiling);
  const maxTokens = limit(inputs.DSH_MAX_TOKENS, model.settings.maxTokens);
  const contextSize = limit(inputs.DSH_CONTEXT_SIZE, model.descriptor?.contextSize);
  if (contextSize && maxTokens && maxTokens > contextSize) throw new Error('Output limit exceeds context size');
  const thinking = inputs.DSH_THINKING_LEVEL;
  if (thinking !== undefined && !['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(thinking)) throw new Error('Invalid DSH_THINKING_LEVEL');
  const store = inputs.AGENTCORE_MEMORY_STORE;
  const agent = inputs.DSH_AGENT_ID;
  if (store && !agent) throw new Error('Missing DSH_AGENT_ID for memory');
  const base = { ...paths, model: model.settings.model, url: model.settings.baseURL, headers: () => model.headers(),
    connection: url ? 'direct' : id || connection, memoryStore: store, contextSize, maxTokens, thinking, memory: store ? (owner: string) => bindMemory(core, store, owner, agent!) : undefined };
  const tools = parseAgentTools(inputs.DSH_AGENT_TOOLS);
  const name = inputs.AGENTCORE_TEMPLATE_NAME || inputs.AGENTCORE_AGENT_SPEC_NAME;
  const version = inputs.AGENTCORE_TEMPLATE_NAME ? inputs.AGENTCORE_TEMPLATE_VERSION : inputs.AGENTCORE_AGENT_SPEC_VERSION;
  if (name && !version) throw new Error('Agent template requires a version');
  const template = name ? await core.templates.get(name, { version }) : undefined;
  const instruction = template?.instruction || inputs.DSH_INSTRUCTION || '';
  const skills: import('alibabacloud-agentcore-sdk/skill').Skill[] = [];
  if (template) {
    skills.push(...await template.loadSkills());
  } else if (inputs.AGENTCORE_SKILLS !== undefined) {
    const refs: unknown = JSON.parse(inputs.AGENTCORE_SKILLS);
    if (!Array.isArray(refs)) throw new Error('AGENTCORE_SKILLS must be an array');
    for (const ref of refs) {
      if (!ref || typeof ref.name !== 'string' || !ref.name.trim() ||
          (ref.version !== undefined && (typeof ref.version !== 'string' || !ref.version.trim()))) throw new Error('Invalid Skill reference');
      skills.push(await core.skills.managed(ref.name, { version: ref.version }));
    }
  }
  if (!skills.length) return { settings: { ...base, tools, instruction, skillDirs: [], skillNames: [] }, root: undefined };
  const root = await mkdtemp(join(tmpdir(), 'dsh-skills-'));
  try {
    for (const skill of skills) {
      if (!/^[\w.-]+$/.test(skill.name) || skill.name === '.' || skill.name === '..') throw new Error('Invalid Skill name');
      await cp(skill.root, join(root, skill.name), { recursive: true, errorOnExist: true, force: false });
    }
    return { settings: { ...base, tools, instruction, skillDirs: [root], skillNames: skills.map(skill => skill.version ? skill.name + '@' + skill.version : skill.name) }, root };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

interface Revision {
  key: string;
  runtime: HarnessRuntime;
  root?: string;
  runs: number;
}
async function dispose(revision: Revision) {
  try { await revision.runtime.close(); }
  finally { if (revision.root) await rm(revision.root, { recursive: true, force: true }); }
}

export class ConfiguredHarness {
  private readonly inputs = projectedInputs();
  private current?: Revision;
  private queue = Promise.resolve();
  private poll?: NodeJS.Timeout;
  private closed = false;
  ready = false;

  constructor(private readonly core: AgentCore, private readonly base: BaseSettings) {}

  // Serialize only configuration selection and publication. Runs execute outside the queue.
  private select(acquire: boolean) {
    const task = this.queue.then(async () => {
      while (!this.closed) {
        const inputs = await this.inputs();
        const key = JSON.stringify(inputs);
        if (this.current?.key !== key) {
          const { settings, root } = await loadSettings(this.core, inputs, this.base);
          const revision = createHash('sha256').update(key).digest('hex').slice(0, 12);
          const next = { key, root, runtime: new HarnessRuntime({ ...settings, revision }), runs: 0 };
          let publish = false;
          try {
            await next.runtime.prepare();
            publish = !this.closed && key === JSON.stringify(await this.inputs());
          } finally {
            if (!publish) await dispose(next);
          }
          if (!publish) continue;
          const previous = this.current;
          this.current = next;
          if (previous && !previous.runs) await dispose(previous);
          console.info(JSON.stringify({ event: 'dsh.config.applied', revision }));
        }
        this.ready = true;
        if (acquire) this.current.runs++;
        return this.current;
      }
      throw new Error('DSH runtime stopped');
    });
    this.queue = task.then(() => {}, () => {
      if (this.ready) console.warn('dsh.config.refresh_failed');
      this.ready = false;
    });
    return task;
  }

  async prepare() {
    await this.select(false);
    const poll = async () => {
      try { await this.select(false); } catch { /* Retried on the next poll or admission. */ }
      if (!this.closed) this.poll = setTimeout(poll, 2000).unref();
    };
    this.poll = setTimeout(poll, 2000).unref();
  }

  async run(...args: Parameters<HarnessRuntime['run']>) {
    const started = performance.now();
    const revision = await this.select(true).catch(() => { throw new Error('Agent configuration is unavailable'); });
    args[5] = { ...args[5], configMs: Math.round(performance.now() - started) };
    try { return await revision.runtime.run(...args); }
    finally { if (--revision.runs === 0 && revision !== this.current) await dispose(revision); }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.poll);
    await this.queue;
    const previous = this.current;
    this.current = undefined;
    if (previous && !previous.runs) await dispose(previous);
  }
}
