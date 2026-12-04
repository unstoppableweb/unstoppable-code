/** @jest-environment jsdom */
/**
 * The account surface's web core connection for marketplace sources
 * (CAN-6924): it opens only on the sources pages, for a signed-in account,
 * never for a guest. A page's first read waits for it to come online, on
 * first entry and on returning, and takes the routes once it ends.
 */
const mockPath = { current: '/portal/plugins/sources' };
jest.mock('next/navigation', () => ({ usePathname: () => mockPath.current }));

/** A connection that starts connecting and moves only when a case says so. */
function mockConnection() {
  const listeners = new Set<() => void>();
  let state = 'connecting';
  const set = (next: string): void => {
    state = next;
    for (const listener of Array.from(listeners)) listener();
  };
  return {
    getSnapshot: () => ({
      state,
      authorityId: null,
      generation: state === 'online' ? 1 : 0,
      error: null,
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set,
    listenerCount: () => listeners.size,
    close: jest.fn(async () => set('closed')),
  };
}
const mockOpened: ReturnType<typeof mockConnection>[] = [];
jest.mock('@/lib/web-core-client/web-core-connection', () => ({
  ...jest.requireActual('@/lib/web-core-client/web-core-connection'),
  createWebCoreConnection: () => {
    const connection = mockConnection();
    mockOpened.push(connection);
    return connection;
  },
}));

import { act, useEffect, useLayoutEffect, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountMarketplaceSourcesWebCore } from '@/lib/canopy-client/account-canopy-client';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import type { RecommendedConnectorsSession } from '../use-account-recommended-connectors';
import { useAccountMarketplaceSourcesWebCore } from '../use-account-marketplace-sources-web-core';

const SESSION: RecommendedConnectorsSession = {
  accountKey: 'account-1',
  authGeneration: 'auth-1',
};

const OTHER: RecommendedConnectorsSession = {
  accountKey: 'account-2',
  authGeneration: 'auth-2',
};

/** What each mounted page's first read was handed. */
let reads: Promise<WebCoreConnection | null>[] = [];
/** The boundary's current hand-off to the account client. */
let handed: AccountMarketplaceSourcesWebCore | undefined;
let root: Root | undefined;

/** A sources page: it reads in its mount effect, before the boundary's. */
function Page({
  read,
}: {
  read: () => WebCoreConnection | null | Promise<WebCoreConnection | null>;
}): JSX.Element {
  useEffect(() => {
    reads.push(Promise.resolve(read()));
  }, [read]);
  return <></>;
}

function Boundary({
  session,
  page,
}: {
  session: RecommendedConnectorsSession | undefined;
  page: boolean;
}): JSX.Element {
  const webCore = useAccountMarketplaceSourcesWebCore(session);
  useLayoutEffect(() => {
    handed = webCore;
  }, [webCore]);
  return page ? <Page read={webCore.connection} /> : <></>;
}

async function renderAt(
  path: string,
  session: RecommendedConnectorsSession | undefined,
): Promise<void> {
  mockPath.current = path;
  root ??= createRoot(document.createElement('div'));
  await act(async () =>
    root?.render(
      <Boundary
        session={session}
        page={path.startsWith('/portal/plugins/sources')}
      />,
    ),
  );
}

const online = async (index: number): Promise<void> => {
  await act(async () => mockOpened[index]?.set('online'));
};

beforeEach(() => {
  mockOpened.length = 0;
  reads = [];
  handed = undefined;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

it("waits for the sources pages' connection on first entry, then reads over it", async () => {
  await renderAt('/portal/plugins/sources', SESSION);
  expect(mockOpened).toHaveLength(1);
  await online(0);
  await expect(reads[0]).resolves.toBe(mockOpened[0]);
  // A source's page keeps the same connection.
  await renderAt(
    '/portal/plugins/sources/00000000-0000-4000-8000-0000000000d1',
    SESSION,
  );
  expect(mockOpened).toHaveLength(1);
});

it('reads over the new connection on returning, never the closed one', async () => {
  await renderAt('/portal/plugins/sources', SESSION);
  await online(0);
  await renderAt('/portal/plugins/marketplace', SESSION);
  expect(mockOpened[0]?.close).toHaveBeenCalled();
  await renderAt('/portal/plugins/sources', SESSION);
  expect(mockOpened).toHaveLength(2);
  await online(1);
  await expect(reads[1]).resolves.toBe(mockOpened[1]);
});

it('takes the routes once the connection ends without coming online', async () => {
  await renderAt('/portal/plugins/sources', SESSION);
  await act(async () => mockOpened[0]?.set('closed'));
  await expect(reads[0]).resolves.toBeNull();
});

it('opens none for a guest, whose session is not passed, and reads the routes', async () => {
  await renderAt('/portal/plugins/sources', undefined);
  expect(mockOpened).toHaveLength(0);
  await expect(reads[0]).resolves.toBeNull();
});

it('opens none off the sources pages', async () => {
  await renderAt('/portal/plugins/marketplace', SESSION);
  expect(mockOpened).toHaveLength(0);
});

/** A write the case settles by hand. */
function heldWrite(): {
  readonly settled: Promise<unknown>;
  readonly finish: (failure?: Error) => void;
} {
  let finish: (failure?: Error) => void = () => undefined;
  const done = new Promise<void>((resolve, reject) => {
    finish = (failure) => (failure ? reject(failure) : resolve());
  });
  const hold = handed?.hold;
  if (!hold) throw new Error('nothing was handed to the account client');
  const settled = hold(() => done).catch((error: unknown) => error);
  return { settled, finish: (failure) => finish(failure) };
}

it('keeps the connection for an Update or Remove in flight after leaving the pages, then closes it', async () => {
  await renderAt('/portal/plugins/sources', SESSION);
  await online(0);
  const write = heldWrite();
  await renderAt('/portal/plugins/marketplace', SESSION);
  expect(mockOpened[0]?.close).not.toHaveBeenCalled();
  // The write's next call still goes over it.
  await expect(handed?.connection()).resolves.toBe(mockOpened[0]);
  await act(async () => {
    write.finish();
    await write.settled;
  });
  expect(mockOpened[0]?.close).toHaveBeenCalled();
});

it('releases the connection when the write fails, as when the account changed', async () => {
  await renderAt('/portal/plugins/sources', SESSION);
  await online(0);
  const write = heldWrite();
  await renderAt('/portal/plugins/marketplace', SESSION);
  await act(async () => {
    write.finish(new Error('You switched accounts. Nothing more was changed.'));
    await write.settled;
  });
  expect(mockOpened[0]?.close).toHaveBeenCalled();
});

it('closes at once on an account change, a write in flight or not', async () => {
  await renderAt('/portal/plugins/sources', SESSION);
  await online(0);
  const write = heldWrite();
  await renderAt('/portal/plugins/sources', OTHER);
  expect(mockOpened[0]?.close).toHaveBeenCalled();
  await act(async () => {
    write.finish();
    await write.settled;
  });
});

it('waits once per connection start: a later read takes the routes at once', async () => {
  jest.useFakeTimers();
  try {
    await renderAt('/portal/plugins/sources', SESSION);
    // The connection never comes online; the first read waits out the bound.
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    await expect(reads[0]).resolves.toBeNull();
    let later: WebCoreConnection | null | 'waiting' = 'waiting';
    void handed?.connection().then((value) => {
      later = value;
    });
    await act(async () => {});
    expect(later).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

it("leaves no listener on a connection that didn't come online in time", async () => {
  jest.useFakeTimers();
  try {
    await renderAt('/portal/plugins/sources', SESSION);
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    await expect(reads[0]).resolves.toBeNull();
    expect(mockOpened[0]?.listenerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
