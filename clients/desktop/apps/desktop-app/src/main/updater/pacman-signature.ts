import { open } from 'node:fs/promises';
import { isNativeError } from 'node:util/types';
import type * as openpgp from 'openpgp';

export type PacmanSignatureReason =
  | 'keyring-missing'
  | 'keyring-malformed'
  | 'signature-malformed'
  | 'key-unknown'
  | 'key-revoked'
  | 'key-untrusted'
  | 'certificate-invalid'
  | 'key-expired'
  | 'key-unsupported'
  | 'signature-invalid';

export type PacmanSignatureResult =
  | { kind: 'verified' }
  | { kind: 'unusable'; reason: PacmanSignatureReason; detail?: string };

export type PacmanKeyringFiles = {
  key: string;
  trusted: string;
  revoked: string;
};

type Keyring = {
  certificates: openpgp.Key[];
  trusted: Set<string>;
  revoked: Set<string>;
};

type KeyringRead =
  | { kind: 'ok'; keyring: Keyring }
  | { kind: 'unusable'; reason: 'keyring-missing' | 'keyring-malformed' };

type Issuer = { fingerprint?: string; keyID?: string };

const MAX_KEY_BYTES = 1024 * 1024;
const MAX_POLICY_BYTES = 64 * 1024;
const UNUSABLE_MALFORMED: PacmanSignatureResult = {
  kind: 'unusable',
  reason: 'signature-malformed',
};

type OpenPgp = typeof openpgp;
type Verifier = { lib: OpenPgp; config: openpgp.Config };

let loadedVerifier: Verifier | undefined;

function isOpenPgp(value: unknown): value is OpenPgp {
  if (typeof value !== 'object' || value === null) return false;
  return (
    ['readKeys', 'readSignature', 'createMessage', 'verify', 'Subkey'].every(
      (name) => typeof Reflect.get(value, name) === 'function',
    ) &&
    ['enums', 'config'].every((name) => {
      const member: unknown = Reflect.get(value, name);
      return typeof member === 'object' && member !== null;
    })
  );
}

// OpenPGP loads on first use. The Electron main build inlines dynamic imports
// of local modules, so a static import here would load it at every launch on
// every platform, and packaged main runs as bytecode, where import() of an
// external module throws. scripts/check-desktop-main-bundle.mjs guards this.
// A load failure throws; the reader reports it as `unexpected`, which keeps
// the release-feed behavior, and the next check tries again.
function loadVerifier(): Verifier {
  if (loadedVerifier) return loadedVerifier;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const lib: unknown = require('openpgp');
  if (!isOpenPgp(lib)) throw new Error('OpenPGP did not load');
  const { publicKey, hash } = lib.enums;
  // Keep the library's own certificate algorithms and certification hash
  // policy, which accepts SHA-1 self-certifications as pacman's GnuPG does,
  // but do not let it accept a weak digest on the database signature itself
  // or signing algorithms outside the pacman policy.
  const rejectedPublicKeyAlgorithms = new Set<openpgp.enums.publicKey>(
    Object.values(publicKey).filter(
      (value): value is openpgp.enums.publicKey =>
        typeof value === 'number' &&
        value !== publicKey.rsaEncryptSign &&
        value !== publicKey.rsaSign &&
        value !== publicKey.eddsaLegacy &&
        value !== publicKey.ed25519,
    ),
  );
  const rejectedHashes = new Set<openpgp.enums.hash>([
    hash.md5,
    hash.ripemd,
    hash.sha1,
  ]);
  loadedVerifier = {
    lib,
    config: {
      ...lib.config,
      minRSABits: 2048,
      rejectMessageHashAlgorithms: rejectedHashes,
      rejectPublicKeyAlgorithms: rejectedPublicKeyAlgorithms,
    },
  };
  return loadedVerifier;
}

async function readBounded(path: string, max: number): Promise<Uint8Array> {
  const file = await open(path, 'r');
  try {
    const bytes = new Uint8Array(max + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > max) throw new Error('Keyring file exceeds limit');
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

function parsePolicy(
  bytes: Uint8Array,
  kind: 'trusted' | 'revoked',
): Set<string> {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const lines = text.endsWith('\n')
    ? text.slice(0, -1).split('\n')
    : text.split('\n');
  if (text.length === 0) return new Set();
  const pattern =
    kind === 'trusted' ? /^([0-9A-F]{40}):[0-9]+:$/ : /^([0-9A-F]{40})$/;
  const fingerprints = new Set<string>();
  for (const line of lines) {
    const match = pattern.exec(line);
    if (!match) throw new Error('Invalid keyring policy line');
    fingerprints.add(match[1]);
  }
  return fingerprints;
}

async function readKeyring(
  files: PacmanKeyringFiles,
  { lib, config }: Verifier,
): Promise<KeyringRead> {
  let keyBytes: Uint8Array;
  let trustedBytes: Uint8Array;
  let revokedBytes: Uint8Array;
  try {
    [keyBytes, trustedBytes, revokedBytes] = await Promise.all([
      readBounded(files.key, MAX_KEY_BYTES),
      readBounded(files.trusted, MAX_POLICY_BYTES),
      readBounded(files.revoked, MAX_POLICY_BYTES),
    ]);
  } catch (error) {
    return {
      kind: 'unusable',
      reason:
        isNativeError(error) && 'code' in error && error.code === 'ENOENT'
          ? 'keyring-missing'
          : 'keyring-malformed',
    };
  }
  try {
    const certificates = await lib.readKeys({
      binaryKeys: keyBytes,
      config,
    });
    if (certificates.length === 0) throw new Error('Empty keyring');
    return {
      kind: 'ok',
      keyring: {
        certificates,
        trusted: parsePolicy(trustedBytes, 'trusted'),
        revoked: parsePolicy(revokedBytes, 'revoked'),
      },
    };
  } catch {
    return { kind: 'unusable', reason: 'keyring-malformed' };
  }
}

function packetBody(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 3 || (bytes[0] & 0x80) === 0) return null;
  if ((bytes[0] & 0x40) === 0) {
    // The old packet header is still emitted by some v4 signing tools.
    if (((bytes[0] >> 2) & 0x0f) !== 2) return null;
    const form = bytes[0] & 3;
    if (form === 3) return null;
    const width = 1 << form;
    if (bytes.length < 1 + width) return null;
    let length = 0;
    for (let index = 1; index <= width; index += 1)
      length = length * 256 + bytes[index];
    return 1 + width + length === bytes.length
      ? bytes.subarray(1 + width)
      : null;
  }
  if ((bytes[0] & 0x3f) !== 2) return null;
  const first = bytes[1];
  let length: number;
  let start: number;
  if (first < 192) {
    length = first;
    start = 2;
  } else if (first < 224) {
    if (bytes.length < 4) return null;
    length = ((first - 192) << 8) + bytes[2] + 192;
    start = 3;
  } else if (first === 255) {
    if (bytes.length < 6) return null;
    length =
      bytes[2] * 0x1000000 + bytes[3] * 0x10000 + bytes[4] * 0x100 + bytes[5];
    start = 6;
  } else {
    // Partial-body packet lengths are not a single, complete signature.
    return null;
  }
  return start + length === bytes.length ? bytes.subarray(start) : null;
}

function subpacketLength(
  bytes: Uint8Array,
  offset: number,
): { length: number; header: number } | null {
  const first = bytes[offset];
  if (first === undefined) return null;
  if (first < 192) return { length: first, header: 1 };
  if (first < 255) {
    if (first >= 224 || offset + 1 >= bytes.length) return null;
    return {
      length: ((first - 192) << 8) + bytes[offset + 1] + 192,
      header: 2,
    };
  }
  if (offset + 4 >= bytes.length) return null;
  return {
    length:
      bytes[offset + 1] * 0x1000000 +
      bytes[offset + 2] * 0x10000 +
      bytes[offset + 3] * 0x100 +
      bytes[offset + 4],
    header: 5,
  };
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

function scanSubpackets(
  bytes: Uint8Array,
  hashed: boolean,
  counts: Map<number, number>,
  issuer: Issuer,
): boolean {
  let cursor = 0;
  while (cursor < bytes.length) {
    const size = subpacketLength(bytes, cursor);
    if (!size || size.length < 1) return false;
    const start = cursor + size.header;
    const end = start + size.length;
    if (end > bytes.length) return false;
    const type = bytes[start] & 0x7f;
    const value = bytes.subarray(start + 1, end);
    if (
      (hashed && (type === 2 || type === 3 || type === 33)) ||
      (!hashed && type === 16)
    ) {
      const count = (counts.get(type) ?? 0) + 1;
      counts.set(type, count);
      if (count > 1) return false;
    }
    if (hashed && type === 2 && value.length !== 4) return false;
    if (hashed && type === 33) {
      if (value.length !== 21 || value[0] !== 4) return false;
      issuer.fingerprint = hex(value.subarray(1));
    }
    if (type === 16) {
      if (value.length !== 8) return false;
      // Hashed issuer IDs are valid lookup hints too. Prefer one in the
      // hashed area over an untrusted unhashed ID if both are present.
      if (hashed || !issuer.keyID) issuer.keyID = hex(value);
    }
    cursor = end;
  }
  return true;
}

function scanSignature(sig: Uint8Array): Issuer | null {
  const body = packetBody(sig);
  if (!body || body.length < 12 || body[0] !== 4 || body[1] !== 0) return null;
  const hashedLength = body[4] * 256 + body[5];
  const hashedEnd = 6 + hashedLength;
  if (hashedEnd + 2 > body.length) return null;
  const unhashedLength = body[hashedEnd] * 256 + body[hashedEnd + 1];
  const unhashedEnd = hashedEnd + 2 + unhashedLength;
  if (unhashedEnd + 2 > body.length) return null;
  const issuer: Issuer = {};
  const hashedCounts = new Map<number, number>();
  if (
    !scanSubpackets(body.subarray(6, hashedEnd), true, hashedCounts, issuer) ||
    !scanSubpackets(
      body.subarray(hashedEnd + 2, unhashedEnd),
      false,
      new Map(),
      issuer,
    ) ||
    hashedCounts.get(2) !== 1 ||
    (!issuer.fingerprint && !issuer.keyID)
  )
    return null;
  return issuer;
}

function matchesIssuer(cert: openpgp.Key, issuer: Issuer): boolean {
  const keys = [cert, ...cert.subkeys];
  return keys.some((key) =>
    issuer.fingerprint
      ? key.getFingerprint().toUpperCase() === issuer.fingerprint
      : key.getKeyID().toHex().toUpperCase() === issuer.keyID,
  );
}

function signingKeyForIssuer(
  cert: openpgp.Key,
  issuer: Issuer,
): openpgp.Key | openpgp.Subkey | undefined {
  const keys = [cert, ...cert.subkeys];
  return keys.find((key) =>
    issuer.fingerprint
      ? key.getFingerprint().toUpperCase() === issuer.fingerprint
      : key.getKeyID().toHex().toUpperCase() === issuer.keyID,
  );
}

function expired(
  expiration: Date | typeof Infinity | null,
  now: Date,
): boolean {
  return expiration instanceof Date && expiration.getTime() <= now.getTime();
}

function supportedSigningAlgorithm(
  key: openpgp.Key | openpgp.Subkey,
  { lib }: Verifier,
): boolean {
  const packet = key.keyPacket;
  const { publicKey } = lib.enums;
  if (
    packet.algorithm === publicKey.rsaEncryptSign ||
    packet.algorithm === publicKey.rsaSign
  )
    return (key.getAlgorithmInfo().bits ?? 0) >= 2048;
  return (
    packet.algorithm === publicKey.eddsaLegacy ||
    packet.algorithm === publicKey.ed25519
  );
}

export async function verifyPacmanSignature(
  data: Uint8Array,
  sig: Uint8Array,
  keyringFiles: PacmanKeyringFiles,
  now: Date,
): Promise<PacmanSignatureResult> {
  const pgp = loadVerifier();
  const { lib, config } = pgp;
  const loaded = await readKeyring(keyringFiles, pgp);
  if (loaded.kind === 'unusable') return loaded;
  const issuer = scanSignature(sig);
  if (!issuer) return UNUSABLE_MALFORMED;
  const candidates = loaded.keyring.certificates.filter((cert) =>
    matchesIssuer(cert, issuer),
  );
  if (!issuer.fingerprint && candidates.length > 1) return UNUSABLE_MALFORMED;
  if (candidates.length === 0)
    return { kind: 'unusable', reason: 'key-unknown' };
  if (candidates.length > 1) return UNUSABLE_MALFORMED;
  const cert = candidates[0];
  const primaryFingerprint = cert.getFingerprint().toUpperCase();
  if (loaded.keyring.revoked.has(primaryFingerprint))
    return { kind: 'unusable', reason: 'key-revoked' };
  if (!loaded.keyring.trusted.has(primaryFingerprint))
    return { kind: 'unusable', reason: 'key-untrusted' };
  const signingKey = signingKeyForIssuer(cert, issuer);
  if (!signingKey) return { kind: 'unusable', reason: 'key-unknown' };
  try {
    if (await cert.isRevoked(undefined, undefined, now, config))
      return { kind: 'unusable', reason: 'key-revoked' };
    const certExpiration = await cert.getExpirationTime(undefined, config);
    if (certExpiration === null)
      return { kind: 'unusable', reason: 'certificate-invalid' };
    if (expired(certExpiration, now))
      return { kind: 'unusable', reason: 'key-expired' };
    if (signingKey instanceof lib.Subkey) {
      // verify(now) throws for both revocation and expiry; inspect those in
      // policy order so the result preserves the specific reason.
      for (const binding of signingKey.bindingSignatures) {
        if (await signingKey.isRevoked(binding, cert.keyPacket, now, config))
          return { kind: 'unusable', reason: 'key-revoked' };
      }
      const expiration = await signingKey.getExpirationTime(now, config);
      if (expiration === null)
        return { kind: 'unusable', reason: 'certificate-invalid' };
      if (expired(expiration, now))
        return { kind: 'unusable', reason: 'key-expired' };
      if (signingKey.bindingSignatures.length === 0)
        return { kind: 'unusable', reason: 'certificate-invalid' };
    }
  } catch {
    return { kind: 'unusable', reason: 'certificate-invalid' };
  }
  if (!supportedSigningAlgorithm(signingKey, pgp))
    return { kind: 'unusable', reason: 'key-unsupported' };
  try {
    const resolved = await cert.getSigningKey(
      signingKey.getKeyID(),
      now,
      undefined,
      config,
    );
    if (resolved.getFingerprint() !== signingKey.getFingerprint())
      return { kind: 'unusable', reason: 'key-unsupported' };
  } catch {
    return { kind: 'unusable', reason: 'key-unsupported' };
  }
  try {
    const signature = await lib.readSignature({
      binarySignature: sig,
      config,
    });
    const message = await lib.createMessage({ binary: data });
    const result = await lib.verify({
      message,
      signature,
      verificationKeys: [cert],
      date: now,
      expectSigned: true,
      config,
    });
    if (result.signatures.length !== 1)
      return { kind: 'unusable', reason: 'signature-invalid' };
    await result.signatures[0].verified;
    // The verifier can resolve a different certificate member from the
    // unhashed issuer ID. Only the member checked at the current time may sign.
    const signers = [cert, ...cert.subkeys].filter((key) =>
      key.getKeyID().equals(result.signatures[0].keyID),
    );
    if (
      signers.length !== 1 ||
      signers[0].getFingerprint() !== signingKey.getFingerprint()
    )
      return { kind: 'unusable', reason: 'signature-invalid' };
    return { kind: 'verified' };
  } catch {
    return { kind: 'unusable', reason: 'signature-invalid' };
  }
}

// K1 can check the shipped certificate without needing a release signature.
export async function selfCheckPacmanSigningKey(
  keyringFiles: PacmanKeyringFiles,
  expectedFingerprint: string,
  now: Date,
  expectedOverlapFingerprints: string[] = [],
): Promise<PacmanSignatureResult> {
  const pgp = loadVerifier();
  const { config } = pgp;
  const loaded = await readKeyring(keyringFiles, pgp);
  if (loaded.kind === 'unusable') return loaded;
  const fingerprint = expectedFingerprint.toUpperCase();
  const expected = new Set([
    fingerprint,
    ...expectedOverlapFingerprints.map((value) => value.toUpperCase()),
  ]);
  const present = new Set(
    loaded.keyring.certificates.map((cert) =>
      cert.getFingerprint().toUpperCase(),
    ),
  );
  if (
    present.size !== expected.size ||
    [...expected].some(
      (value) => !present.has(value) || !loaded.keyring.trusted.has(value),
    ) ||
    [...loaded.keyring.trusted].some((value) => !expected.has(value))
  )
    return { kind: 'unusable', reason: 'keyring-malformed' };
  const matches = loaded.keyring.certificates.filter(
    (cert) => cert.getFingerprint().toUpperCase() === fingerprint,
  );
  if (matches.length !== 1) return { kind: 'unusable', reason: 'key-unknown' };
  if (loaded.keyring.revoked.has(fingerprint))
    return { kind: 'unusable', reason: 'key-revoked' };
  if (!loaded.keyring.trusted.has(fingerprint))
    return { kind: 'unusable', reason: 'key-untrusted' };
  const cert = matches[0];
  try {
    if (await cert.isRevoked(undefined, undefined, now, config))
      return { kind: 'unusable', reason: 'key-revoked' };
    const expiration = await cert.getExpirationTime(undefined, config);
    if (expiration === null)
      return { kind: 'unusable', reason: 'certificate-invalid' };
    if (expired(expiration, now))
      return { kind: 'unusable', reason: 'key-expired' };
    const signingKey = await cert.getSigningKey(
      undefined,
      now,
      undefined,
      config,
    );
    return supportedSigningAlgorithm(signingKey, pgp)
      ? { kind: 'verified' }
      : { kind: 'unusable', reason: 'key-unsupported' };
  } catch {
    return { kind: 'unusable', reason: 'key-unsupported' };
  }
}
