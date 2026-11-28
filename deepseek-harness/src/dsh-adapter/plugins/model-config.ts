import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';

export const name = 'agentcore-model-config';
export function apply(ctx: Context) {
  // On resume DSH inherits the last explicit effort for this model. Clearing the
  // Agent setting must restore the provider default for existing threads too.
  if (process.env.DSH_THINKING_LEVEL) return;
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.on('agent/request', async (_request, next) => {
      const { reasoningEffort: _previous, ...current } = await next();
      return current;
    });
    return undefined;
  });
}
