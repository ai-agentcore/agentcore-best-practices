import { readFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';

export const name = 'agentcore-memory';
export const inject = ['systemPrompt'];
export function apply(ctx: Context) {
  const file = process.env.DSH_TURN_MEMORY_FILE;
  if (file) ctx.systemPrompt.context({ name: 'agentcore:memory', order: 111, interpolate: false,
    text: () => readFileSync(file, 'utf8') });
}
