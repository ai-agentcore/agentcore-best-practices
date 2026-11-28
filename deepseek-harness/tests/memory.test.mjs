import assert from 'node:assert/strict';
import test from 'node:test';
import { CreateEventsOutcomeUnknownError } from 'alibabacloud-agentcore-sdk';
import { bindMemory } from '../dist/context/memory.js';

test('an unknown write requires both original messages in the same session and is never replayed', async () => {
  const uncertain = new CreateEventsOutcomeUnknownError('CreateEvents', {});
  for (const hasBoth of [true, false]) {
    let written;
    let calls = 0;
    const client = {
      async createEvents(events) {
        calls++;
        written = events;
        throw uncertain;
      },
      async listEvents({ scope, nextToken }) {
        assert.deepEqual(scope, { userId: 'u', agentId: 'a', sessionId: 's' });
        if (!nextToken) return { items: [written[0]], nextToken: 'page2' };
        return { items: [hasBoth ? written[1] : { ...written[1], timestamp: written[1].timestamp - 1 }] };
      },
    };
    const write = bindMemory({ contextMemory: () => client }, 'store', 'u', 'a').record('s', 'hello', 'hi');
    if (hasBoth) await write;
    else await assert.rejects(write, error => error === uncertain);
    assert.equal(calls, 1);
  }
});
