import { randomBytes } from 'node:crypto';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import { CORE_RUNTIME_CLAIM_OWNER_CODES } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  createCanopyOwnerHandover,
  type CanopyOwnerHandoverOptions,
  type CanopyOwnerProcessState,
} from '../owner-handover';

const ROOT = 'a'.repeat(64);
const UID = 501;
const OWNER = { pid: 100, startIdentity: 'owner-start' };
const CLAIMANT = { uid: UID, pid: 200 };

type Processes = Map<number, CanopyOwnerProcessState>;

function handover(
  processes: Processes,
  overrides: Partial<CanopyOwnerHandoverOptions> = {},
): {
  readonly handover: ReturnType<typeof createCanopyOwnerHandover>;
  readonly secret: Buffer;
} {
  const secret = randomBytes(32);
  return {
    secret,
    handover: createCanopyOwnerHandover({
      secret,
      dataRootHash: ROOT,
      owner: OWNER,
      uid: UID,
      inspectProcess: (pid) =>
        Promise.resolve(processes.get(pid) ?? { state: 'absent' }),
      ...overrides,
    }),
  };
}

function proves(
  verifier: { verify(connectionId: string, proof: string): boolean },
  secret: Buffer,
): boolean {
  return verifier.verify('conn', createCanopyOwnerProof(secret, 'conn', ROOT));
}

async function refusal(work: Promise<unknown>): Promise<{
  readonly kind: string;
  readonly code: string | undefined;
  readonly retry: string;
}> {
  const error: unknown = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CanopyOperationError))
    throw new Error('Expected a typed refusal.');
  return {
    kind: error.payload.kind,
    code: error.payload.code,
    retry: error.payload.retry.kind,
  };
}

const fresh = (): { hex: string; bytes: Buffer } => {
  const bytes = randomBytes(32);
  return { hex: bytes.toString('hex'), bytes };
};

describe('daemon owner handover (CAN-6986)', () => {
  it('never displaces a live owner', async () => {
    const processes: Processes = new Map([
      [OWNER.pid, { state: 'running', startIdentity: OWNER.startIdentity }],
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject, secret } = handover(processes);
    const next = fresh();

    expect(
      await refusal(subject.claim({ peer: CLAIMANT, secret: next.hex })),
    ).toEqual({
      kind: 'unavailable',
      code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive,
      retry: 'same_request',
    });
    expect(proves(subject.verifier, secret)).toBe(true);
    expect(proves(subject.verifier, next.bytes)).toBe(false);
  });

  it('refuses another user, and a connection with no peer credentials', async () => {
    const { handover: subject, secret } = handover(new Map());
    for (const peer of [{ uid: UID + 1, pid: CLAIMANT.pid }, null, undefined])
      expect(
        await refusal(subject.claim({ peer, secret: fresh().hex })),
      ).toEqual({
        kind: 'permission_denied',
        code: CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused,
        retry: 'never',
      });
    expect(proves(subject.verifier, secret)).toBe(true);
  });

  it('takes over from a dead owner, and only the new secret proves', async () => {
    const processes: Processes = new Map([
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject, secret } = handover(processes);
    const swaps = jest.fn();
    subject.onSwap(swaps);
    const next = fresh();

    expect(await subject.claim({ peer: CLAIMANT, secret: next.hex })).toEqual({
      ownerGeneration: 1,
    });
    expect(swaps).toHaveBeenCalledTimes(1);
    expect(proves(subject.verifier, next.bytes)).toBe(true);
    expect(proves(subject.verifier, secret)).toBe(false);
  });

  it('counts a recycled pid with another start time as dead', async () => {
    const processes: Processes = new Map([
      [OWNER.pid, { state: 'running', startIdentity: 'someone-else' }],
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject } = handover(processes);
    const next = fresh();

    expect(await subject.claim({ peer: CLAIMANT, secret: next.hex })).toEqual({
      ownerGeneration: 1,
    });
    expect(proves(subject.verifier, next.bytes)).toBe(true);
  });

  it('refuses while the owner cannot be checked', async () => {
    const processes: Processes = new Map([
      [OWNER.pid, { state: 'unknown' }],
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject, secret } = handover(processes);

    expect(
      await refusal(subject.claim({ peer: CLAIMANT, secret: fresh().hex })),
    ).toEqual({
      kind: 'unavailable',
      code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
      retry: 'same_request',
    });
    expect(proves(subject.verifier, secret)).toBe(true);
  });

  it('gives two racing reopened apps exactly one owner', async () => {
    const second = { uid: UID, pid: 300 };
    const processes: Processes = new Map([
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
      [second.pid, { state: 'running', startIdentity: 'second' }],
    ]);
    const { handover: subject } = handover(processes);
    const first = fresh();
    const other = fresh();

    const results = await Promise.allSettled([
      subject.claim({ peer: CLAIMANT, secret: first.hex }),
      subject.claim({ peer: second, secret: other.hex }),
    ]);

    expect(results.map(({ status }) => status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const lost = results[1];
    expect(
      lost.status === 'rejected' && lost.reason instanceof CanopyOperationError
        ? lost.reason.payload.code
        : undefined,
    ).toBe(CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive);
    expect(proves(subject.verifier, first.bytes)).toBe(true);
    expect(proves(subject.verifier, other.bytes)).toBe(false);
  });

  it('answers a repeated claim by the new owner without another swap', async () => {
    const processes: Processes = new Map([
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject } = handover(processes);
    const swaps = jest.fn();
    subject.onSwap(swaps);
    const next = fresh();

    await subject.claim({ peer: CLAIMANT, secret: next.hex });
    expect(await subject.claim({ peer: CLAIMANT, secret: next.hex })).toEqual({
      ownerGeneration: 1,
    });
    expect(swaps).toHaveBeenCalledTimes(1);
  });

  it('refuses a malformed secret or a claimant that is not running', async () => {
    const { handover: subject } = handover(new Map());
    expect(
      await refusal(subject.claim({ peer: CLAIMANT, secret: 'not-hex' })),
    ).toMatchObject({
      kind: 'invalid_argument',
      code: CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
    });
    expect(
      await refusal(subject.claim({ peer: CLAIMANT, secret: fresh().hex })),
    ).toMatchObject({
      kind: 'invalid_argument',
      code: CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
    });
  });

  it('never puts the secret in a refusal', async () => {
    const processes: Processes = new Map([
      [OWNER.pid, { state: 'running', startIdentity: OWNER.startIdentity }],
    ]);
    const { handover: subject } = handover(processes);
    const next = fresh();
    const error: unknown = await subject
      .claim({ peer: CLAIMANT, secret: next.hex })
      .catch((thrown: unknown) => thrown);

    expect(JSON.stringify(error)).not.toContain(next.hex);
    expect(String(error)).not.toContain(next.hex);
  });

  it('refuses a claimant whose start identity cannot be read, and keeps the owner', async () => {
    const processes: Processes = new Map([
      [CLAIMANT.pid, { state: 'unknown' }],
    ]);
    const { handover: subject, secret } = handover(processes);

    expect(
      await refusal(subject.claim({ peer: CLAIMANT, secret: fresh().hex })),
    ).toMatchObject({
      code: CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
      retry: 'never',
    });
    expect(proves(subject.verifier, secret)).toBe(true);
  });

  it('after a takeover, the dead owner credential proves nothing, as owner or as desktop peer', async () => {
    const processes: Processes = new Map([
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject, secret } = handover(processes);
    const next = fresh();
    const peerProof = (key: Buffer): boolean =>
      subject.verifier.verifyPeer(
        'conn',
        createCanopyDesktopPeerProof(key, 'conn', ROOT),
      );
    expect(peerProof(secret)).toBe(true);

    await subject.claim({ peer: CLAIMANT, secret: next.hex });

    expect(proves(subject.verifier, secret)).toBe(false);
    expect(peerProof(secret)).toBe(false);
    expect(proves(subject.verifier, next.bytes)).toBe(true);
    expect(peerProof(next.bytes)).toBe(true);
  });

  it('refuses every claim once disposed', async () => {
    const processes: Processes = new Map([
      [CLAIMANT.pid, { state: 'running', startIdentity: 'claimant' }],
    ]);
    const { handover: subject } = handover(processes);
    subject.dispose();

    expect(
      await refusal(subject.claim({ peer: CLAIMANT, secret: fresh().hex })),
    ).toMatchObject({ kind: 'failed_precondition', retry: 'never' });
  });
});
