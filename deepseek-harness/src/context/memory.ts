import { isDeepStrictEqual } from 'node:util';
import { CreateEventsOutcomeUnknownError, type AgentCore, type ContextEvent } from 'alibabacloud-agentcore-sdk';

export function bindMemory(core: AgentCore, store: string, userId: string, agentId: string) {
  const memory = core.contextMemory(store);
  const scope = { userId, agentId };
  return {
    async recall(prompt: string, signal: AbortSignal) {
      const result = await memory.searchMemories(prompt, { scope, topK: 4, signal, timeoutMs: 5000 });
      const recalled = result.memories.map(hit => hit.memory.content.text).join('\n').slice(0, 8000);
      return '此部署已启用长期记忆。宿主在每轮完成后保存对话，异步提取偏好供同一用户跨会话使用。' +
        (recalled ? '\n与当前问题相关的历史记忆：\n' + recalled : '');
    },
    async record(sessionId: string, prompt: string, answer: string) {
      const timestamp = Date.now();
      const events: ContextEvent[] = [
        { type: 'message', timestamp, data: { role: 'user', content: [{ type: 'text', text: prompt }] } },
        { type: 'message', timestamp, data: { role: 'assistant', content: [{ type: 'text', text: answer }] } },
      ];
      const sessionScope = { ...scope, sessionId };
      try {
        const receipts = await memory.createEvents(events, { scope: sessionScope, timeoutMs: 5000 });
        if (receipts.results.length !== events.length || receipts.results.some(receipt => receipt.kind !== 'stored')) {
          throw new Error('MemoryStore did not accept both events');
        }
      } catch (error) {
        if (!(error instanceof CreateEventsOutcomeUnknownError)) throw error;
        // A successful receipt may omit inputIndex=0. Confirm both messages without replaying the write.
        const missing = new Set(events);
        const signal = AbortSignal.timeout(5000);
        let nextToken: string | undefined;
        do {
          const page = await memory.listEvents({ scope: sessionScope, nextToken, signal });
          for (const event of missing) {
            if (page.items.some(row => row.timestamp === timestamp && row.type === event.type && isDeepStrictEqual(row.data, event.data))) {
              missing.delete(event);
            }
          }
          if (!missing.size) return;
          nextToken = page.nextToken;
        } while (nextToken);
        throw error;
      }
    },
  };
}
