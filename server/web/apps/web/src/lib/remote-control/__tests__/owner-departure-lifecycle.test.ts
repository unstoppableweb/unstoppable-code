import type { SharedContainerOwnerDepartureNotice } from '@canopy/protocol/shared-containers';
import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';
import { SharedContainerOwnerDeparturesStore } from '../shared-container-owner-departures-store';

const account = 'recipient';
const notice: SharedContainerOwnerDepartureNotice = {
  id: 'a1111111-1111-4111-8111-111111111111',
  organizationId: 'a2222222-2222-4222-8222-222222222222',
  containerId: 'a3333333-3333-4333-8333-333333333333',
  containerType: 'CLOUD_CHAT',
  title: 'Departed share',
  ownerName: 'Former teammate',
  reason: 'LEFT',
  createdAt: '2026-11-11T20:00:00.000Z',
};

function listing(
  notices: readonly SharedContainerOwnerDepartureNotice[],
  recipient = account,
): Response {
  return Response.json(
    { notices },
    {
      headers: { [OWNER_DEPARTURE_ACCOUNT_HEADER]: recipient },
    },
  );
}

function signedInStore(): {
  store: SharedContainerOwnerDeparturesStore;
  request: jest.Mock<Promise<Response>, [string, RequestInit?]>;
} {
  const request = jest.fn<Promise<Response>, [string, RequestInit?]>();
  const store = new SharedContainerOwnerDeparturesStore(request);
  store.activate(account);
  request.mockResolvedValueOnce(listing([notice]));
  return { store, request };
}

it('clears a failed dismissal when a successful refresh confirms the notice is gone', async () => {
  const { store, request } = signedInStore();
  await store.refresh(account);
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await store.dismiss(account, notice.id);
  expect(store.getSnapshot().error).toEqual({
    kind: 'dismiss',
    noticeId: notice.id,
  });

  request.mockResolvedValueOnce(listing([notice]));
  await store.refresh(account);
  expect(store.getSnapshot().error).toEqual({
    kind: 'dismiss',
    noticeId: notice.id,
  });

  request.mockResolvedValueOnce(listing([]));
  await store.refresh(account);
  expect(store.getSnapshot()).toMatchObject({ notices: [], error: null });
  request.mockClear();
  await store.dismiss(account, notice.id);
  expect(request).not.toHaveBeenCalled();
});

it('ignores a late dismissal failure after a listing has removed the notice', async () => {
  const { store, request } = signedInStore();
  await store.refresh(account);
  let finishDismissal: (response: Response) => void = () => {
    throw new Error('Dismissal did not start');
  };
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishDismissal = resolve;
      }),
  );
  const pending = store.dismiss(account, notice.id);
  request.mockResolvedValueOnce(listing([]));
  await store.refresh(account);
  finishDismissal(new Response(null, { status: 503 }));
  await pending;
  expect(store.getSnapshot()).toMatchObject({ notices: [], error: null });
  expect(store.getSnapshot().dismissingIds.size).toBe(0);
});

it('keeps cached notices on 5xx and quietly backs off after a listing 404', async () => {
  const { store, request } = signedInStore();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  try {
    await store.refresh(account);
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await store.refresh(account);
    expect(store.getSnapshot()).toMatchObject({
      notices: [notice],
      error: { kind: 'load' },
    });

    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await store.refresh(account);
    expect(store.getSnapshot()).toMatchObject({ notices: [], error: null });
    await store.refresh(account);
    expect(request).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(301_000);
    request.mockResolvedValueOnce(listing([notice]));
    await store.refresh(account);
    expect(store.getSnapshot().notices).toEqual([notice]);

    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await store.refresh(account);
    store.activate('another-account');
    request.mockResolvedValueOnce(listing([], 'another-account'));
    await store.refresh('another-account');
    expect(request).toHaveBeenCalledTimes(6);
    expect(store.getSnapshot()).toMatchObject({ notices: [], error: null });
  } finally {
    clock.mockRestore();
  }
});
