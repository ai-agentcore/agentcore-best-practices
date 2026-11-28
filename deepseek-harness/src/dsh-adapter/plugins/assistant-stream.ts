import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';

export const name = 'assistant-stream';
export function apply(ctx: Context) {
  // Share the SDK's ordered stdout notifications. The SDK owns the stdin reader.
  const notifications = new JsonRpcLineTransport(process.stdin, process.stdout);
  const starts = new Map<string, number>();
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'start') starts.set(frame.attemptId, performance.now());
    if (frame.type === 'end') starts.delete(frame.attemptId);
    if (frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    if (chunk.type === 'reasoning-delta' && chunk.text) {
      notifications.notify('agentcore.reasoning.delta', { sessionId: agent.session.id, text: chunk.text });
    } else if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
      notifications.notify('agentcore.reasoning.end', { sessionId: agent.session.id });
    } else if (chunk.type === 'text-delta' && chunk.text) {
      const start = starts.get(frame.attemptId);
      starts.delete(frame.attemptId);
      notifications.notify('agentcore.text.delta', { sessionId: agent.session.id, text: chunk.text,
        attemptFirstTextMs: start === undefined ? undefined : Math.round(performance.now() - start) });
    }
  });
}
