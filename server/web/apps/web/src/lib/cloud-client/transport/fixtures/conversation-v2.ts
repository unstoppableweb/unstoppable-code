export const V2_SESSION_ID = '11111111-1111-4111-8111-111111111111';
export const V2_TURN_ID = '22222222-2222-4222-8222-222222222222';
export const V2_REQUEST_ID = '33333333-3333-4333-8333-333333333333';
export const V2_USER_MESSAGE_ID = '44444444-4444-4444-8444-444444444444';

export const v2Turn = {
  turnId: V2_TURN_ID,
  queueOrder: '900719925474099312345',
  clientRequestId: V2_REQUEST_ID,
  userMessageId: V2_USER_MESSAGE_ID,
  inferenceRunId: null,
  assistantMessageId: null,
  startedAt: null,
  completedAt: null,
  status: 'QUEUED',
} as const;

export const v2Message = {
  id: V2_USER_MESSAGE_ID,
  seq: 1,
  role: 'USER',
  content: [{ type: 'text', text: 'hello' }],
  clientRequestId: V2_REQUEST_ID,
  costUsd: '12345678901234567890.123456789',
  providerMetadata: { provider: 'test' },
  artifacts: [
    {
      id: '55555555-5555-4555-8555-555555555555',
      order: 1,
      toolCallId: 'tool-1',
      toolName: 'Write',
      artifactIndex: 0,
      kind: 'document',
      storageKind: 'inline',
      sizeBytes: '900719925474099312345',
      payload: { content: 'artifact' },
      createdAt: '2026-09-09T12:00:00.000Z',
    },
  ],
  createdAt: '2026-09-09T12:00:00.000Z',
  updatedAt: '2026-09-09T12:00:00.000Z',
  turnId: V2_TURN_ID,
} as const;
