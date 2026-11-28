import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { AgentCoreServer, type AgentEvent, type AgentRequest } from 'alibabacloud-agentcore-sdk/server';
import type { Caller, Runtime } from '../dsh-adapter/harness.js';
import { completionProtocol, type WireCompletion } from './completion-protocol.js';
import { tokenLimit, TurnFailure } from '../dsh-adapter/completion.js';
import { Lifecycle } from '../lifecycle.js';
import type { Identify } from './identity.js';

function textOf(message: AgentRequest['messages'][number]) {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content) && message.content.every(block => block.type === 'text' && typeof block.text === 'string')) {
    return message.content.map(block => block.text).join('\n');
  }
  throw new Error('This example accepts text messages');
}

export function endpoint(runtime: Runtime, identify: Identify) {
  const lifecycle = new Lifecycle();
  const callers = new WeakMap<Request, { caller: Caller; receivedAt: number }>();
  const completions = new WeakMap<Request, WireCompletion>();
  const server = new AgentCoreServer({
    protocols: [completionProtocol(completions, identify, callers)],
    startup: () => runtime.prepare(),
    shutdown: () => runtime.close(),
    readiness: () => lifecycle.ready && runtime.ready !== false,
    async *invoke(request) {
      const admission = callers.get(request.rawRequest);
      if (!admission) throw new Error('Missing caller');
      const { caller, receivedAt } = admission;
      const thread = request.protocol === 'agui' ? request.rawPayload.threadId : request.rawRequest.headers.get('x-session-id');
      if (thread != null && (typeof thread !== 'string' || !thread.trim() || thread.length > 512)) throw new Error('Invalid session ID');
      const latest = request.messages.at(-1);
      if (!latest || latest.role !== 'user') throw new Error('Last message must be user input');
      const input = textOf(latest);
      const payload = request.rawPayload;
      const forwarded = payload.forwardedProps as Record<string, unknown> | undefined;
      const maxTokens = tokenLimit(request.protocol === 'agui' ? forwarded?.maxTokens :
        payload.max_completion_tokens ?? payload.max_tokens);
      const includeUsage = (payload.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
      // OpenAI callers without a durable session supply their own message history.
      const prompt = !thread && request.messages.length > 1
        ? JSON.stringify(request.messages.map(message => ({ role: message.role, content: textOf(message) }))) : input;
      const id = thread || randomUUID();
      const run = lifecycle.begin(JSON.stringify([caller.owner, id]), request.signal);
      const events = new PassThrough({ objectMode: true });
      const task = (async () => {
        try {
          const runId = request.protocol === 'agui' ? request.rawPayload.runId : undefined;
          const runKey = typeof runId === 'string' && runId && thread ? { runId, input, maxTokens } : undefined;
          const result = await runtime.run(id, prompt, '', run.signal, event => { events.write(event); },
            { caller, runId: typeof runId === 'string' ? runId : randomUUID(), input, streamText: request.stream, retain: Boolean(thread), receivedAt, runKey, maxTokens });
          completions.set(request.rawRequest, { ...result.completion, includeUsage });
          events.end();
        } catch (error) {
          if (error instanceof TurnFailure) completions.set(request.rawRequest, { usage: error.usage, includeUsage });
          events.destroy(error instanceof Error ? error : new Error('Run failed'));
        } finally { run.release(); }
      })();
      try { for await (const event of events) yield event as AgentEvent; }
      finally { await task; }
    },
  });
  return { server, stop: async () => {
    await lifecycle.stop();
    await server.close();
  } };
}
