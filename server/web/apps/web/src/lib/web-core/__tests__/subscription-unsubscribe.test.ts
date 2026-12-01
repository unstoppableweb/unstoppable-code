// An in-memory subscriptions table, enough for the pump and unsubscribe.
interface Row {
  id: number;
  externalId: string;
  connectionId: number;
  method: string;
  params: unknown;
  resumeEpoch: string;
  resumeSequence: bigint;
  maxInFlight: number;
  endedAt: Date | null;
  endFrame: unknown;
  firstItem: unknown;
}
const mockRows: Row[] = [];
let mockNext = 0;
const matches = (row: Row, where: Record<string, unknown>): boolean =>
  Object.entries(where).every(([key, value]) =>
    key === 'OR' ? true : Reflect.get(row, key) === value,
  );
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async () => 1,
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    webCoreSubscription: {
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const gone = mockRows.filter((row) => matches(row, where));
        gone.forEach((row) => mockRows.splice(mockRows.indexOf(row), 1));
        return { count: gone.length };
      },
      create: async ({ data }: { data: Partial<Row> }) => {
        mockNext += 1;
        const row: Row = {
          id: mockNext,
          externalId: `00000000-0000-4000-8000-00000000000${mockNext}`,
          connectionId: 0,
          method: '',
          params: {},
          resumeEpoch: '',
          resumeSequence: BigInt(0),
          maxInFlight: 1,
          endedAt: null,
          endFrame: null,
          firstItem: null,
          ...data,
        };
        mockRows.push(row);
        return row;
      },
      findMany: async ({ where }: { where: { connectionId: number } }) =>
        mockRows.filter((row) => row.connectionId === where.connectionId),
      updateMany: async () => ({ count: 0 }),
      findUnique: async ({ where }: { where: { id: number } }) =>
        mockRows.find((row) => row.id === where.id) ?? null,
      findFirst: async () => null,
    },
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  WEB_CORE_PUSH_CHANNEL: 'web_core_pushes',
}));

import {
  openWebCoreSubscription,
  pumpWebCoreSubscriptions,
  unsubscribeWebCoreSubscription,
} from '../streams';
import { webCoreTestSession } from './outcome';

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
const EPOCH = 'e';

describe('core.events.unsubscribe on the web core (CAN-5970)', () => {
  it('drops one subscription with its unsent items and no end frame while the other keeps delivering', async () => {
    const connection = { id: 3, externalId: 'conn-3' };
    const other = { id: 4, externalId: 'conn-4' };
    /** Items each subscription's source yields, by params.name. */
    const feeds = new Map<string, ((n: number) => void)[]>();
    const source = {
      async *frames(context: { params: unknown; signal: AbortSignal }) {
        const name = String(Reflect.get(Object(context.params), 'name'));
        let n = 0;
        while (!context.signal.aborted) {
          await new Promise<number>((resolve) => {
            const list = feeds.get(name) ?? [];
            list.push(resolve);
            feeds.set(name, list);
          });
          n += 1;
          yield {
            kind: 'item' as const,
            cursor: { daemonEpoch: EPOCH, sequence: n },
            itemId: `${name}-${n}`,
            occurredAt: '2026-11-10T00:00:00Z',
            item: { name, n },
          };
        }
      },
    };
    const push = (name: string): void =>
      (feeds.get(name) ?? []).splice(0).forEach((resolve) => resolve(1));
    const start = {
      from: { daemonEpoch: EPOCH, sequence: 0 },
      acceptedCursor: null,
      maxInFlight: 10,
    };
    const a = await openWebCoreSubscription(connection, {
      ...start,
      method: 'core.test.s',
      params: { name: 'a' },
    });
    await openWebCoreSubscription(connection, {
      ...start,
      method: 'core.test.s',
      params: { name: 'b' },
    });
    const written: string[] = [];
    const controller = new AbortController();
    const pump = pumpWebCoreSubscriptions({
      connection,
      session: webCoreTestSession(1),
      streamOf: () => source,
      write: (text) => written.push(text),
      signal: controller.signal,
    });
    pump.wake();
    await settle();
    push('a');
    push('b');
    await settle();
    expect(written).toHaveLength(2);

    expect(await unsubscribeWebCoreSubscription(other, a)).toBe(false);
    expect(await unsubscribeWebCoreSubscription(connection, 'not-a-uuid')).toBe(
      false,
    );
    expect(await unsubscribeWebCoreSubscription(connection, a)).toBe(true);
    expect(await unsubscribeWebCoreSubscription(connection, a)).toBe(false);
    pump.wake();
    await settle();
    push('a');
    push('b');
    await settle();
    const methods = written.map((text) => JSON.parse(text.slice(6)));
    expect(methods.map((m) => [m.method, m.params.item?.name])).toEqual([
      ['core.test.s.item', 'a'],
      ['core.test.s.item', 'b'],
      ['core.test.s.item', 'b'],
    ]);
    controller.abort();
  });
});
