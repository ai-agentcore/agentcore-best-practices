import { validatedSessionEvent, type HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { AgentEvent, EventType } from 'alibabacloud-agentcore-sdk/server';

export function projectSession(sessionId: string, emit: (event: AgentEvent) => void, streamText: boolean) {
  let streamed = '';
  return (notification: HarnessNotification) => {
    if (notification.params.sessionId !== sessionId) return;
    if (notification.method === 'agentcore.mcp.audit') {
      const { server, tool, action, outcome } = notification.params;
      console.info(JSON.stringify({ event: 'dsh.mcp', session: sessionId, server, tool, action, outcome }));
      return;
    }
    if (notification.method === 'agentcore.reasoning.delta') {
      if (!streamText) return;
      const delta = notification.params.text;
      if (typeof delta !== 'string') throw new Error('Invalid DSH reasoning delta');
      emit(new AgentEvent(EventType.REASONING, { delta }));
      return;
    }
    if (notification.method === 'agentcore.reasoning.end') {
      if (streamText) emit(new AgentEvent(EventType.REASONING_END, {}));
      return;
    }
    if (notification.method === 'agentcore.text.delta') {
      if (!streamText) return;
      const attemptFirstTextMs = notification.params.attemptFirstTextMs;
      if (typeof attemptFirstTextMs === 'number') {
        console.info(JSON.stringify({ event: 'dsh.model.first_text', session: sessionId, attemptFirstTextMs }));
      }
      const delta = notification.params.text;
      if (typeof delta !== 'string') throw new Error('Invalid DSH text delta');
      streamed += delta;
      emit(new AgentEvent(EventType.TEXT, { delta }));
      return;
    }
    if (notification.method !== 'session.event') return;
    const event = validatedSessionEvent(notification.params.event);
    switch (event.type) {
      case 'assistant/message': {
        const text = event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
        if (!text.startsWith(streamed)) throw new Error('Committed DSH text differs from streamed text');
        const delta = text.slice(streamed.length);
        if (delta) emit(new AgentEvent(EventType.TEXT, { delta }));
        streamed = '';
        break;
      }
      case 'assistant/attempt':
        if (streamed) throw new Error('DSH model attempt failed after streaming text');
        break;
      case 'tool/call':
        emit(new AgentEvent(EventType.TOOL_CALL, { id: event.data.callId, name: event.data.name, args: event.data.arguments }));
        break;
      case 'tool/result':
        emit(new AgentEvent(EventType.TOOL_RESULT, { id: event.data.message.toolCallId, result: event.data.message.content }));
        break;
    }
  };
}
