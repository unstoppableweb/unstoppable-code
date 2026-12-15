import type {
  CanopyQueryParams,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import type {
  AgentChatDetail,
  AgentEnvironmentPort,
  AgentModelList,
  AgentPortQueryName,
  AgentPostMessageReceipt,
  AgentStartChatReceipt,
} from '../../port/environment-port';
import type { AgentActionCall } from '../../surface/family';
import { createWriteHolds } from '../holds';
import {
  createReferenceProjectWriteHost,
  runProjectWriteConformance,
} from '../projects';

type Host = null;

/** A port whose methods live on the prototype and read private state. */
class ClassPort implements AgentEnvironmentPort<Host> {
  readonly #calls: string[] = [];

  get calls(): readonly string[] {
    return this.#calls;
  }

  query<N extends AgentPortQueryName>(
    name: N,
    params: CanopyQueryParams<N>,
    call: AgentActionCall<Host>,
  ): Promise<CanopyQueryResult<N>> {
    this.#calls.push(`query:${name}:${String(call.host)}:${typeof params}`);
    return Promise.reject(new Error('answered'));
  }

  getChat(): Promise<AgentChatDetail | null> {
    this.#calls.push('getChat');
    return Promise.resolve(null);
  }

  startChat(): Promise<AgentStartChatReceipt> {
    this.#calls.push('startChat');
    return Promise.resolve({
      chatId: 'c',
      worktreeId: 't',
      delivery: 'submitted',
    });
  }

  postMessage(): Promise<AgentPostMessageReceipt> {
    this.#calls.push('postMessage');
    return Promise.resolve({ chatId: 'c', delivery: 'submitted' });
  }

  listModels(): Promise<AgentModelList> {
    this.#calls.push('listModels');
    return Promise.resolve({ models: [], defaultModelId: null });
  }

  callerDepth(): Promise<number> {
    this.#calls.push('callerDepth');
    return Promise.resolve(0);
  }
}

describe('conformance write holds', () => {
  it('delegate every port member to a class-based port with its receiver', async () => {
    const port = new ClassPort();
    const wrapped = createWriteHolds().wrap(port);
    const call: AgentActionCall<Host> = { host: null };
    const scope = { workspaceId: 'w', worktreeId: 't' };
    await expect(
      wrapped.query('core.workspace.get', { workspaceId: 'w' }, call),
    ).rejects.toThrow('answered');
    await wrapped.getChat({ scope: { workspaceId: 'w' }, chatId: 'c' }, call);
    await wrapped.startChat(
      {
        scope,
        placement: 'current',
        message: { text: 'hi' },
        lineage: { parentChatId: 'p', depth: 1 },
        idempotencyKey: 'k',
      },
      call,
    );
    await wrapped.postMessage(
      { scope, chatId: 'c', text: 'hi', idempotencyKey: 'k' },
      call,
    );
    await wrapped.listModels({ scope }, call);
    await wrapped.callerDepth(call);
    expect(port.calls).toEqual([
      'query:core.workspace.get:null:object',
      'getChat',
      'startChat',
      'postMessage',
      'listModels',
      'callerDepth',
    ]);
  });
});

describe('reference project write host', () => {
  runProjectWriteConformance({ describe, it }, createReferenceProjectWriteHost);
});
