import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';

export const name = 'checkpoint';
export const inject = ['sessions'];
export function apply(ctx: Context) {
  const notifications = new JsonRpcLineTransport(process.stdin, process.stdout);
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    // Let every synchronous JSONL listener enqueue this terminal event first.
    setImmediate(async () => {
      let flushed = false;
      try { flushed = await ctx.sessions.flush(session); }
      catch { /* The host rejects this revision on a failed flush. */ }
      notifications.notify('agentcore.checkpoint', { sessionId: session.id, seq: event.seq, flushed });
    });
  });
}
