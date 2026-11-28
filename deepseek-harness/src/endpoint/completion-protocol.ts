import { IdentityUnavailable, WorkloadIdentityError, type Identify } from './identity.js';
import type { Caller } from '../dsh-adapter/harness.js';
import { Hono } from 'hono';
import { AGUIProtocolHandler, OpenAIProtocolHandler, type ProtocolHandler } from 'alibabacloud-agentcore-sdk/server';
import type { Completion, Usage } from '../dsh-adapter/completion.js';

export interface WireCompletion extends Partial<Completion> { includeUsage: boolean }

function openAIUsage(u: Usage) {
  return { prompt_tokens: u.inputTokens, completion_tokens: u.outputTokens, total_tokens: u.totalTokens,
    ...(u.cachedInputTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: u.cachedInputTokens } }),
    ...(u.reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: u.reasoningTokens } }) };
}

// SDK 0.1.12 owns validation, stream lifecycle and content/tool encoding. Extend its terminal frames.
export function completionProtocol(completions: WeakMap<Request, WireCompletion>, identify: Identify, callers: WeakMap<Request, { caller: Caller; receivedAt: number }>): ProtocolHandler {
  return { name: 'dsh', routes(invoker) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (c.req.method === 'POST') {
        const receivedAt = performance.now();
        try { callers.set(c.req.raw, { caller: await identify(c.req.raw.headers), receivedAt }); }
        catch (error) {
          const reason = error instanceof WorkloadIdentityError ? error.message : error instanceof Error ? error.name : 'Invalid credentials';
          console.warn(JSON.stringify({ event: 'dsh.identity.rejected', reason }));
          if (error instanceof IdentityUnavailable) return c.json({ error: 'User identity provider unavailable' }, 503);
          return c.json({ error: 'User authentication failed' }, 401);
        }
      }
      await next();
      const response = c.res;
      if (c.req.method !== 'POST' || !response.ok || !response.body) return;
      const key = c.req.raw;
      const type = response.headers.get('content-type') ?? '';
      if (type.includes('application/json')) {
        const result = completions.get(key);
        if (!result) return;
        const body = await response.json();
        body.choices[0].finish_reason = result.finishReason === 'max_tokens' ? 'length' : 'stop';
        if (result.usage) body.usage = openAIUsage(result.usage);
        c.res = c.json(body);
      } else if (type.includes('text/event-stream')) {
        let pending = '';
        const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({
          transform(chunk, controller) {
            const frames = (pending + chunk).split('\n\n');
            pending = frames.pop()!;
            for (const frame of frames) {
              const result = completions.get(key);
              controller.enqueue((result ? terminalFrame(frame, result) : frame) + '\n\n');
            }
          },
          flush(controller) { if (pending) controller.enqueue(pending); },
        })).pipeThrough(new TextEncoderStream());
        c.res = new Response(stream, response);
      }
    });
    app.route('/', new AGUIProtocolHandler().routes(invoker));
    app.route('/', new OpenAIProtocolHandler().routes(invoker));
    return app;
  } };
}

function terminalFrame(frame: string, result: WireCompletion): string {
  if (!frame.startsWith('data:') || frame.trim() === 'data: [DONE]') return frame;
  const data = JSON.parse(frame.slice(5));
  if (data.type === 'RUN_FINISHED') {
    data.outcome = { type: 'success' };
    data.result = { finishReason: result.finishReason };
    if (result.usage) data.usage = [result.usage];
  } else if (data.type === 'RUN_ERROR' && result.usage) {
    data.usage = [result.usage];
  } else if (data.choices?.[0]?.finish_reason != null) {
    data.choices[0].finish_reason = result.finishReason === 'max_tokens' ? 'length' : 'stop';
    if (result.includeUsage && result.usage) {
      const usage = { ...data, choices: [], usage: openAIUsage(result.usage) };
      return 'data: ' + JSON.stringify(data) + '\n\ndata: ' + JSON.stringify(usage);
    }
  } else return frame;
  return 'data: ' + JSON.stringify(data);
}
