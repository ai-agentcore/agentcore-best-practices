import { AgentCoreError, ConfigError } from 'alibabacloud-agentcore-sdk';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
}

export interface Completion {
  finishReason: 'stop' | 'max_tokens';
  usage?: Usage;
}

export class TurnFailure extends AgentCoreError {
  constructor(readonly code: string, readonly usage?: Usage) { super('DSH turn failed: ' + code); }
}

// Match Runtime: the latest reported usage for each step wins, including retry attempts.
export function turnUsage(events: RunResult['events']): Usage | undefined {
  type Message = Extract<RunResult['events'][number], { type: 'assistant/message' }>;
  const steps = new Map<number, NonNullable<Message['data']['usage']>>();
  for (const event of events) {
    if (event.type === 'assistant/message' && event.data.usage) steps.set(event.data.step, event.data.usage);
    if (event.type === 'assistant/attempt') {
      for (const item of event.data.stream) {
        if (item.type === 'chunk' && item.chunk.type === 'usage') steps.set(event.data.step, item.chunk.usage);
      }
    }
  }
  if (!steps.size) return;
  const total: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const u of steps.values()) {
    total.inputTokens += u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    total.outputTokens += u.outputTokens;
    if (u.cacheReadTokens !== undefined) total.cachedInputTokens = (total.cachedInputTokens ?? 0) + u.cacheReadTokens;
    if (u.cacheWriteTokens !== undefined) total.cacheWriteInputTokens = (total.cacheWriteInputTokens ?? 0) + u.cacheWriteTokens;
    if (u.reasoningTokens !== undefined) total.reasoningTokens = (total.reasoningTokens ?? 0) + u.reasoningTokens;
  }
  total.totalTokens = total.inputTokens + total.outputTokens;
  return total;
}

export function tokenLimit(value: unknown, ceiling?: number): number | undefined {
  if (value === undefined) return ceiling;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError('The output token limit must be a positive integer');
  }
  return ceiling === undefined ? value : Math.min(value, ceiling);
}
