import { addAbortSignal, type Readable } from 'node:stream';

export const CLAIM_HANDOFF_ENV = 'CANOPY_DAEMON_CLAIM_HANDOFF';
const CLAIM_HANDOFF_PROTOCOL = 'stdin-v1';
export const CLAIM_HANDOFF_LIMITS = { maxBytes: 4096, timeoutMs: 2000 };

export interface ClaimHandoffSource {
  readonly env: NodeJS.ProcessEnv;
  readonly openStream: () => Readable;
}

class ClaimHandoffRejected extends Error {}

async function readBounded(
  stream: Readable,
  { maxBytes, timeoutMs }: typeof CLAIM_HANDOFF_LIMITS,
): Promise<string> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  try {
    addAbortSignal(timeout.signal, stream);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const bytes: unknown = chunk;
      if (!Buffer.isBuffer(bytes)) throw new ClaimHandoffRejected();
      size += bytes.length;
      if (size > maxBytes) throw new ClaimHandoffRejected();
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

export async function consumeClaimHandoff(
  { env, openStream }: ClaimHandoffSource,
  limits = CLAIM_HANDOFF_LIMITS,
): Promise<object | undefined> {
  const marker = env[CLAIM_HANDOFF_ENV];
  if (marker === undefined) return undefined;
  Reflect.deleteProperty(env, CLAIM_HANDOFF_ENV);
  const stream = openStream();
  try {
    if (marker !== CLAIM_HANDOFF_PROTOCOL) throw new ClaimHandoffRejected();
    const handle: unknown = JSON.parse(await readBounded(stream, limits));
    if (typeof handle !== 'object' || handle === null || Array.isArray(handle))
      throw new ClaimHandoffRejected();
    return handle;
  } catch {
    throw new Error('Startup claim handoff rejected.');
  } finally {
    stream.destroy();
  }
}

export interface DaemonHandoff {
  readonly recoveryAuth?: {
    readonly secret: string;
    readonly dataRootHash: string;
  };
  readonly claimHandle?: object;
  readonly migrationAuth?: {
    readonly secret: string;
    readonly dataRootHash: string;
  };
  readonly ownerSecret?: Uint8Array;
  readonly ownerProcess?: {
    readonly pid: number;
    readonly startIdentity: string;
  };
}

async function consumeOwnerHandoff(
  source: ClaimHandoffSource,
): Promise<DaemonHandoff> {
  Reflect.deleteProperty(source.env, CLAIM_HANDOFF_ENV);
  const stream = source.openStream();
  try {
    const value: unknown = JSON.parse(
      await readBounded(stream, CLAIM_HANDOFF_LIMITS),
    );
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'claim,owner' ||
      !('claim' in value) ||
      !('owner' in value)
    )
      throw new ClaimHandoffRejected();
    const { claim, owner } = value;
    if (
      (claim !== null && (typeof claim !== 'object' || Array.isArray(claim))) ||
      typeof owner !== 'object' ||
      owner === null ||
      Array.isArray(owner) ||
      Object.keys(owner).join(',') !== 'secret' ||
      !('secret' in owner) ||
      typeof owner.secret !== 'string' ||
      !/^[0-9a-f]{64}$/.test(owner.secret)
    )
      throw new ClaimHandoffRejected();
    return {
      ...(claim && { claimHandle: claim }),
      ownerSecret: Buffer.from(owner.secret, 'hex'),
    };
  } catch {
    throw new Error('Startup claim handoff rejected.');
  } finally {
    stream.destroy();
  }
}

async function consumeOwnerHandoffV2(
  source: ClaimHandoffSource,
): Promise<DaemonHandoff> {
  Reflect.deleteProperty(source.env, CLAIM_HANDOFF_ENV);
  const stream = source.openStream();
  try {
    const value: unknown = JSON.parse(
      await readBounded(stream, CLAIM_HANDOFF_LIMITS),
    );
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'claim,owner' ||
      !('claim' in value) ||
      !('owner' in value)
    )
      throw new ClaimHandoffRejected();
    const { claim, owner } = value;
    if (
      (claim !== null && (typeof claim !== 'object' || Array.isArray(claim))) ||
      typeof owner !== 'object' ||
      owner === null ||
      Array.isArray(owner) ||
      Object.keys(owner).sort().join(',') !== 'pid,secret,startIdentity' ||
      !('secret' in owner) ||
      !('pid' in owner) ||
      !('startIdentity' in owner)
    )
      throw new ClaimHandoffRejected();
    const { secret, pid, startIdentity } = owner;
    if (
      typeof secret !== 'string' ||
      !/^[0-9a-f]{64}$/.test(secret) ||
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof startIdentity !== 'string' ||
      startIdentity.length === 0 ||
      startIdentity.length > 256
    )
      throw new ClaimHandoffRejected();
    return {
      ...(claim && { claimHandle: claim }),
      ownerSecret: Buffer.from(secret, 'hex'),
      ownerProcess: { pid, startIdentity },
    };
  } catch {
    throw new Error('Startup claim handoff rejected.');
  } finally {
    stream.destroy();
  }
}

function migrationOwner(
  owner: unknown,
): Pick<DaemonHandoff, 'ownerSecret' | 'ownerProcess'> {
  if (typeof owner !== 'object' || owner === null || Array.isArray(owner))
    throw new ClaimHandoffRejected();
  const keys = Object.keys(owner).sort().join(',');
  const secret: unknown = Reflect.get(owner, 'secret');
  if (
    (keys !== 'secret' && keys !== 'pid,secret,startIdentity') ||
    typeof secret !== 'string' ||
    !/^[0-9a-f]{64}$/.test(secret)
  )
    throw new ClaimHandoffRejected();
  if (keys === 'secret') return { ownerSecret: Buffer.from(secret, 'hex') };
  const pid: unknown = Reflect.get(owner, 'pid');
  const startIdentity: unknown = Reflect.get(owner, 'startIdentity');
  if (
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof startIdentity !== 'string' ||
    startIdentity.length === 0 ||
    startIdentity.length > 256
  )
    throw new ClaimHandoffRejected();
  return {
    ownerSecret: Buffer.from(secret, 'hex'),
    ownerProcess: { pid, startIdentity },
  };
}

export async function consumeDaemonHandoff(
  source: ClaimHandoffSource,
): Promise<DaemonHandoff> {
  if (source.env[CLAIM_HANDOFF_ENV] === 'stdin-recovery-v1') {
    Reflect.deleteProperty(source.env, CLAIM_HANDOFF_ENV);
    const stream = source.openStream();
    try {
      const value: unknown = JSON.parse(
        await readBounded(stream, CLAIM_HANDOFF_LIMITS),
      );
      if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        Object.keys(value).join() !== 'auth' ||
        !('auth' in value)
      )
        throw new ClaimHandoffRejected();
      const auth = value.auth;
      if (
        typeof auth !== 'object' ||
        auth === null ||
        Array.isArray(auth) ||
        Object.keys(auth).sort().join() !== 'dataRootHash,secret' ||
        !('secret' in auth) ||
        typeof auth.secret !== 'string' ||
        !/^[a-f0-9]{64}$/.test(auth.secret) ||
        !('dataRootHash' in auth) ||
        typeof auth.dataRootHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(auth.dataRootHash)
      )
        throw new ClaimHandoffRejected();
      return {
        recoveryAuth: { secret: auth.secret, dataRootHash: auth.dataRootHash },
      };
    } catch {
      throw new Error('Recovery handoff rejected.');
    } finally {
      stream.destroy();
    }
  }
  if (source.env[CLAIM_HANDOFF_ENV] === 'stdin-owner-v1')
    return consumeOwnerHandoff(source);
  if (source.env[CLAIM_HANDOFF_ENV] === 'stdin-owner-v2')
    return consumeOwnerHandoffV2(source);
  if (source.env[CLAIM_HANDOFF_ENV] !== 'stdin-migration-v1') {
    const claimHandle = await consumeClaimHandoff(source);
    return claimHandle ? { claimHandle } : {};
  }
  Reflect.deleteProperty(source.env, CLAIM_HANDOFF_ENV);
  const stream = source.openStream();
  try {
    const value: unknown = JSON.parse(
      await readBounded(stream, CLAIM_HANDOFF_LIMITS),
    );
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !['auth,claim', 'auth,claim,owner'].includes(
        Object.keys(value).sort().join(','),
      ) ||
      !('claim' in value) ||
      !('auth' in value)
    )
      throw new ClaimHandoffRejected();
    const { claim, auth } = value;
    const owner = 'owner' in value ? migrationOwner(value.owner) : {};
    if (
      (claim !== null && (typeof claim !== 'object' || Array.isArray(claim))) ||
      typeof auth !== 'object' ||
      auth === null ||
      Array.isArray(auth) ||
      Object.keys(auth).sort().join(',') !== 'dataRootHash,secret' ||
      !('secret' in auth) ||
      typeof auth.secret !== 'string' ||
      !/^[0-9a-f]{64}$/.test(auth.secret) ||
      !('dataRootHash' in auth) ||
      typeof auth.dataRootHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(auth.dataRootHash)
    )
      throw new ClaimHandoffRejected();
    return {
      ...(claim && { claimHandle: claim }),
      migrationAuth: { secret: auth.secret, dataRootHash: auth.dataRootHash },
      ...owner,
    };
  } catch {
    throw new Error('Startup claim handoff rejected.');
  } finally {
    stream.destroy();
  }
}
