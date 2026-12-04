/**
 * CAN-8745: a paired computer's self-signed localhost certificate in its
 * preview tabs. Electron caches each partition's certificate verdicts for the
 * partition's life, rejects as well as accepts (spike on CAN-8745), so a
 * partition's trust is fixed when it is made and a person's grant makes the
 * next generation. The real partition code runs over a recording session;
 * the real `RemoteWebPreviews` and prompt manager run with stand-in deps.
 */
import { createHash, X509Certificate } from 'node:crypto';
import {
  REMOTE_PREVIEW_BROWSER_PROJECT_ID,
  type BrowserCertificateRequest,
} from '@canopy/execution-engine/types/browser';
import { BrowserService } from '../../browser/browser-service';
import {
  observeCertificateErrors,
  RemotePreviewCertificatePrompts,
} from '../../browser/remote-preview-certificates';
import {
  certificateFitsHost,
  certificatePromptTarget,
  certificateTrustKey,
  fingerprintHex,
  parsePreviewPartitionName,
  previewCertificateVerdict,
  previewPartitionName,
} from '../client/web-preview/preview-certificates';
import { PreviewPartition } from '../client/web-preview/preview-session';
import { allowPreviewRequest } from '../client/web-preview/request-origin';
import {
  RemoteWebPreviews,
  type WebPreviewConnection,
  type WebPreviewPartition,
  type WebPreviewProxy,
  type WebPreviewTrust,
} from '../client/web-preview/web-previews';

type Filter = (
  details: { url: string; resourceType?: string; initiatorOrigin?: string },
  respond: (response: { cancel: boolean }) => void,
) => void;
type VerifyProc = (
  request: {
    hostname: string;
    errorCode: number;
    certificate: { fingerprint: string; data: string };
  },
  verdict: (result: number) => void,
) => void;

interface MockSession {
  filters: Filter[];
  procs: VerifyProc[];
  connectionsClosed: number;
}
const mockSessions = new Map<string, MockSession>();

jest.mock('electron', () => {
  const sessionFor = (name: string): unknown => {
    let recorded = mockSessions.get(name);
    if (!recorded) {
      recorded = { filters: [], procs: [], connectionsClosed: 0 };
      mockSessions.set(name, recorded);
    }
    const state = recorded;
    return {
      setSpellCheckerEnabled: (): void => undefined,
      setSpellCheckerLanguages: (): void => undefined,
      setPermissionRequestHandler: (): void => undefined,
      setPermissionCheckHandler: (): void => undefined,
      on: (): void => undefined,
      webRequest: {
        onBeforeRequest: (filter: Filter): void => {
          state.filters.push(filter);
        },
      },
      setCertificateVerifyProc: (proc: VerifyProc): void => {
        state.procs.push(proc);
      },
      setProxy: (): Promise<void> => Promise.resolve(),
      clearAuthCache: (): Promise<void> => Promise.resolve(),
      closeAllConnections: (): Promise<void> => {
        state.connectionsClosed += 1;
        return Promise.resolve();
      },
    };
  };
  const sessions = new Map<string, unknown>();
  return {
    app: { on: (): void => undefined },
    // The real BrowserService registers its preload channels.
    ipcMain: {
      on: (): void => undefined,
      removeListener: (): void => undefined,
    },
    session: {
      fromPartition: (name: string): unknown => {
        if (!sessions.has(name)) sessions.set(name, sessionFor(name));
        return sessions.get(name);
      },
    },
    net: {
      // The warm-up request: the proxy answers it with 204.
      request: (): unknown => {
        const handlers = new Map<string, (value: unknown) => void>();
        return {
          on: (event: string, handler: (value: unknown) => void): void => {
            handlers.set(event, handler);
          },
          end: (): void => {
            handlers.get('response')?.({
              statusCode: 204,
              on: (event: string, handler: () => void): void => {
                if (event === 'end') handler();
              },
            });
          },
        };
      },
    },
  };
});

const DEVICE = 'studioDeviceId00000000';
const OTHER_DEVICE = 'officeDeviceId00000000';
/** A stand-in fingerprint, for trust keys only. */
const fingerprint = (byte: number): string =>
  `sha256/${Buffer.alloc(32, byte).toString('base64')}`;
/** Self-signed for localhost, 127.0.0.1 and ::1, valid 2026 to 2126. */
const LOCALHOST_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBrjCCAVSgAwIBAgIUDSTGxaaZ7Mx9Ee0CH6mfM+D5y0kwCgYIKoZIzj0EAwIw',
  'FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwMzA4MDMxMloYDzIxMjYxMTA5',
  'MDgwMzEyWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO',
  'PQMBBwNCAASZq5PqPRpwVJb6CX80oZybjhcce/dmrTXkDGu7UEQotP5BxcBvJO7A',
  '6znQVRVhDgtlMf2VZ/1uDZOE1o2Lq/qfo4GBMH8wHQYDVR0OBBYEFOwIEOjQBiQ6',
  'VXL0AR1uJdf6sNs1MB8GA1UdIwQYMBaAFOwIEOjQBiQ6VXL0AR1uJdf6sNs1MA8G',
  'A1UdEwEB/wQFMAMBAf8wLAYDVR0RBCUwI4IJbG9jYWxob3N0hwR/AAABhxAAAAAA',
  'AAAAAAAAAAAAAAABMAoGCCqGSM49BAMCA0gAMEUCIQCffOm75MGsHHqBQYNaby2C',
  'wFOwNYDDhmxwE+IsVvdI4wIgKlHsacv/H6Ncj657wwuxSw3/jlEgkOpM0pQeF3zM',
  'g9U=',
  '-----END CERTIFICATE-----',
].join('\n');
/** Self-signed for other.example only, valid 2026 to 2126. */
const OTHER_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBoDCCAUegAwIBAgIUOs/Wlvrp7EGzNr/MgkpjFEQWPhIwCgYIKoZIzj0EAwIw',
  'GDEWMBQGA1UEAwwNb3RoZXIuZXhhbXBsZTAgFw0yNjEyMDMwODAzMTJaGA8yMTI2',
  'MTEwOTA4MDMxMlowGDEWMBQGA1UEAwwNb3RoZXIuZXhhbXBsZTBZMBMGByqGSM49',
  'AgEGCCqGSM49AwEHA0IABKY3cbUOGXFTAu5OXmFmU8b5ohayDQ5Uf7fSZ7Y8mdOw',
  'wJWQNDIICIjdLir/DJNXK1shW7pvgLjcr0EKBoQBkpijbTBrMB0GA1UdDgQWBBTp',
  'RW6tbBY2ruc1uaWcGO7e2hsMwzAfBgNVHSMEGDAWgBTpRW6tbBY2ruc1uaWcGO7e',
  '2hsMwzAPBgNVHRMBAf8EBTADAQH/MBgGA1UdEQQRMA+CDW90aGVyLmV4YW1wbGUw',
  'CgYIKoZIzj0EAwIDRwAwRAIgSMWu9pPG1B8FTwlgVe74xmzw6r0PXMZRoa45uZk+',
  'qskCIE3RE8pwREMtlX0mv48SUHwQWbGs4mB1TkcJzv4OO+is',
  '-----END CERTIFICATE-----',
].join('\n');
/** Self-signed with CN=localhost and no SAN, which Chromium rejects by name. */
const CN_ONLY_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBezCCASKgAwIBAgIUT8eyIYJnfw4qkj5hmw8XfmqaxnAwCgYIKoZIzj0EAwIw',
  'FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwMzA5MTgxMloYDzIxMjYxMTA5',
  'MDkxODEyWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO',
  'PQMBBwNCAARZWjtrmGKKWNy/UeOqxssL24UT3rJXxqXH0j3lDPPHpfsrgqsehj6A',
  '6LW9FryXswrLcFepNHMYsGghvEB2aHLDo1AwTjAdBgNVHQ4EFgQUCYOXJF4WBwgr',
  'RarCbxmWIxNoYmcwHwYDVR0jBBgwFoAUCYOXJF4WBwgrRarCbxmWIxNoYmcwDAYD',
  'VR0TAQH/BAIwADAKBggqhkjOPQQDAgNHADBEAiB1qeE9ptpczbisGFc3Hdexe8M/',
  'n6Sv9Lu88xatPxGsUwIgeuwGmFFt3E7YIkCQAzLnZP58VeFj76lHp7Pa9SVx/k0=',
  '-----END CERTIFICATE-----',
].join('\n');
/** A PEM's fingerprint as Electron gives it. */
const fingerprintOf = (pem: string): string =>
  `sha256/${createHash('sha256').update(new X509Certificate(pem).raw).digest('base64')}`;
const CERT_A = fingerprintOf(LOCALHOST_PEM);
const CERT_B = fingerprintOf(OTHER_PEM);
const CERT_CN_ONLY = fingerprintOf(CN_ONLY_PEM);
const PEMS = new Map([
  [CERT_A, LOCALHOST_PEM],
  [CERT_B, OTHER_PEM],
  [CERT_CN_ONLY, CN_ONLY_PEM],
]);
const NOW = Date.parse('2030-01-01T00:00:00Z');
/** CERT_A's fingerprint as the prompt shows it. */
const HEX_A = createHash('sha256')
  .update(new X509Certificate(LOCALHOST_PEM).raw)
  .digest('hex')
  .toUpperCase()
  .replace(/(..)(?!$)/g, '$1:');
const AUTHORITY_INVALID = 'net::ERR_CERT_AUTHORITY_INVALID';
const certificateFor = (
  fp: string,
): {
  data: string;
  fingerprint: string;
  subjectName: string;
  issuerName: string;
} => ({
  data: PEMS.get(fp) ?? '',
  fingerprint: fp,
  subjectName: 'localhost',
  issuerName: 'localhost',
});

function verdictOf(
  proc: VerifyProc | undefined,
  fp: string,
  host = 'localhost',
): number {
  let result = Number.NaN;
  proc?.(
    {
      hostname: host,
      errorCode: -202,
      certificate: { fingerprint: fp, data: PEMS.get(fp) ?? '' },
    },
    (value) => {
      result = value;
    },
  );
  return result;
}

function filterCancels(filter: Filter | undefined, url: string): boolean {
  let cancel = false;
  filter?.({ url, resourceType: 'mainFrame' }, (response) => {
    cancel = response.cancel;
  });
  return cancel;
}

/** One session's streams: a session's identity, kept across a resume. */
const STREAMS = {
  openStream: (): never => {
    throw new Error('unused');
  },
};

/** The session a test's prompts are shown in. */
let promptSession: object | null = STREAMS;

const endpoint = {
  proxyRules: 'http://127.0.0.1:1',
  credentials: { username: 'preview', password: 'secret' },
};

describe("Self-signed certificates in a paired computer's preview (CAN-8745)", () => {
  it('names each generation of a preview partition, and parses no other name', () => {
    const name = previewPartitionName(DEVICE, 0);
    expect(name).toBe(`canopy-browser-remote-${DEVICE}-0`);
    expect(parsePreviewPartitionName(name)).toEqual({
      deviceId: DEVICE,
      generation: 0,
    });
    expect(parsePreviewPartitionName(previewPartitionName(DEVICE, 7))).toEqual({
      deviceId: DEVICE,
      generation: 7,
    });
    for (const lookalike of [
      `canopy-browser-remote-${DEVICE}`,
      `canopy-browser-remote-${DEVICE}-0-1`,
      `canopy-browser-remote-${DEVICE}-01`,
      `canopy-browser-remote-${DEVICE}-8`,
      `canopy-browser-remote-${DEVICE.slice(1)}-0`,
      `canopy-browser-${DEVICE}-0`,
      `x-canopy-browser-remote-${DEVICE}-0`,
      `canopy-browser-remote-${DEVICE}-0\n`,
      `persist:canopy-browser-remote-${DEVICE}-0`,
    ])
      expect([lookalike, parsePreviewPartitionName(lookalike)]).toEqual([
        lookalike,
        null,
      ]);
    expect(() => previewPartitionName(DEVICE, 8)).toThrow();
    expect(() => previewPartitionName('not a device', 0)).toThrow();
  });

  it("trusts only the certificates a partition was made trusting, on the paired computer's loopback", () => {
    const keyA = certificateTrustKey('localhost', CERT_A);
    expect(keyA).not.toBeNull();
    const trusted = new Set([keyA ?? '']);
    const verdict = (
      hostname: string,
      errorCode: number,
      fp: string,
      now = NOW,
    ): number =>
      previewCertificateVerdict(
        {
          hostname,
          errorCode,
          certificate: { fingerprint: fp, data: PEMS.get(fp) ?? '' },
        },
        trusted,
        now,
      );
    expect(verdict('localhost', -202, CERT_A)).toBe(0);
    // Out of date, it isn't trusted, whatever Chromium reports.
    expect(verdict('localhost', -202, CERT_A, Date.parse('2200-01-01'))).toBe(
      -3,
    );
    expect(verdict('localhost', -202, CERT_A, Date.parse('2020-01-01'))).toBe(
      -3,
    );
    // Nor is a trusted certificate that doesn't name the host, or names it
    // only in its subject's common name, as Chromium requires a SAN.
    trusted.add(certificateTrustKey('localhost', CERT_B) ?? '');
    expect(verdict('localhost', -202, CERT_B)).toBe(-3);
    trusted.add(certificateTrustKey('localhost', CERT_CN_ONLY) ?? '');
    expect(verdict('localhost', -202, CERT_CN_ONLY)).toBe(-3);
    trusted.add(certificateTrustKey('::1', CERT_A) ?? '');
    expect(verdict('::1', -202, CERT_A)).toBe(0);
    expect(verdict('[::1]', -202, CERT_A)).toBe(0);
    // The same host written another way is the same host.
    expect(verdict('LOCALHOST.', -202, CERT_A)).toBe(0);
    expect(certificateTrustKey('[::1]', CERT_A)).toBe(
      certificateTrustKey('::1', CERT_A),
    );
    // Another certificate, another loopback name, a name mismatch (-200),
    // an expired certificate (-201) or a valid one (0): Chromium decides.
    expect(verdict('localhost', -202, CERT_B)).toBe(-3);
    expect(verdict('app.localhost', -202, CERT_A)).toBe(-3);
    expect(verdict('localhost', -200, CERT_A)).toBe(-3);
    expect(verdict('localhost', -201, CERT_A)).toBe(-3);
    expect(verdict('localhost', 0, CERT_A)).toBe(-3);
    // A public host is never trusted, nor given a key.
    expect(certificateTrustKey('example.com', CERT_A)).toBeNull();
    expect(verdict('example.com', -202, CERT_A)).toBe(-3);
  });

  it("prompts only for a preview tab's own https page on the paired computer, for an untrusted issuer", () => {
    const page = 'https://localhost:5173/app?x=1';
    expect(
      certificatePromptTarget({
        url: page,
        error: AUTHORITY_INVALID,
        isMainFrame: true,
      }),
    ).toEqual({
      url: page,
      origin: 'https://localhost:5173',
      host: 'localhost',
    });
    // Not the page itself, or another fault: Chromium's error, no prompt.
    for (const [isMainFrame, error] of [
      [false, AUTHORITY_INVALID],
      [true, 'net::ERR_CERT_COMMON_NAME_INVALID'],
      [true, 'net::ERR_CERT_DATE_INVALID'],
      [true, 'net::ERR_CERT_REVOKED'],
    ] as const)
      expect(
        certificatePromptTarget({ url: page, error, isMainFrame }),
      ).toBeNull();
    // A page the preview's request rules refuse never prompts either.
    for (const url of [
      'https://example.com/',
      'https://192.168.1.5:8443/',
      'https://loopback.example.com/',
      'file:///etc/passwd',
    ]) {
      expect(allowPreviewRequest({ url, resourceType: 'mainFrame' })).toBe(
        false,
      );
      expect(
        certificatePromptTarget({
          url,
          error: AUTHORITY_INVALID,
          isMainFrame: true,
        }),
      ).toBeNull();
    }
    // Plain http has no certificate to trust.
    expect(
      certificatePromptTarget({
        url: 'http://localhost:5173/',
        error: AUTHORITY_INVALID,
        isMainFrame: true,
      }),
    ).toBeNull();
    expect(fingerprintHex(CERT_A)).toBe(HEX_A);
    expect(fingerprintHex('sha1/AAAA')).toBeNull();
  });

  it("fixes a partition's trust when it's made, and a retired partition refuses every request", async () => {
    const keyA = certificateTrustKey('localhost', CERT_A) ?? '';
    const keys: string[] = [];
    const first = await PreviewPartition.prepare(DEVICE, endpoint, {
      generation: 0,
      trusted: keys,
    });
    // A later change to the list it was made with changes nothing.
    keys.push(keyA);
    const firstSession = mockSessions.get(first.name);
    expect(verdictOf(firstSession?.procs.at(-1), CERT_A)).toBe(-3);
    const second = await PreviewPartition.prepare(DEVICE, endpoint, {
      generation: 1,
      trusted: [keyA],
    });
    expect(second.name).toBe(previewPartitionName(DEVICE, 1));
    const secondSession = mockSessions.get(second.name);
    expect(verdictOf(secondSession?.procs.at(-1), CERT_A)).toBe(0);
    expect(verdictOf(secondSession?.procs.at(-1), CERT_B)).toBe(-3);
    // The first generation still doesn't trust it.
    expect(verdictOf(firstSession?.procs.at(-1), CERT_A)).toBe(-3);

    // Retired, its own request rules refuse even a load they allowed.
    const ownFilter = firstSession?.filters[0];
    expect(filterCancels(ownFilter, 'http://localhost:3000/')).toBe(false);
    const closedBefore = firstSession?.connectionsClosed ?? 0;
    await first.retire();
    expect(filterCancels(ownFilter, 'http://localhost:3000/')).toBe(true);
    expect(firstSession?.connectionsClosed).toBe(closedBefore + 1);
    expect(
      filterCancels(secondSession?.filters[0], 'http://localhost:3000/'),
    ).toBe(false);
  });

  it('makes a new generation for each grant, retires the one before, and stops at the cap', async () => {
    const prepared: Array<{
      trust: WebPreviewTrust;
      partition: WebPreviewPartition & { retired: boolean; closed: boolean };
    }> = [];
    const previews = new RemoteWebPreviews({
      connection: (): WebPreviewConnection => ({
        tunnels: STREAMS,
        hasOpenSession: true,
        ended: false,
      }),
      allowed: (): boolean => true,
      startProxy: (): Promise<WebPreviewProxy> =>
        Promise.resolve({
          ...endpoint,
          setTunnels: (): void => undefined,
          close: (): Promise<void> => Promise.resolve(),
        }),
      preparePartition: (
        deviceId,
        _proxy,
        trust,
      ): Promise<WebPreviewPartition> => {
        const partition = {
          name: previewPartitionName(deviceId, trust.generation),
          retired: false,
          closed: false,
          close(): Promise<void> {
            this.closed = true;
            return Promise.resolve();
          },
          retire(): Promise<void> {
            this.retired = true;
            return Promise.resolve();
          },
        };
        prepared.push({ trust, partition });
        return Promise.resolve(partition);
      },
    });
    const key = (n: number): string => `localhost ${fingerprint(n)}`;

    // Without a grant, reopening uses the same generation again.
    await expect(previews.open(OTHER_DEVICE)).resolves.toBe(
      previewPartitionName(OTHER_DEVICE, 0),
    );
    previews.close(OTHER_DEVICE);
    await expect(previews.open(OTHER_DEVICE)).resolves.toBe(
      previewPartitionName(OTHER_DEVICE, 0),
    );
    expect(prepared[0]?.partition.closed).toBe(true);
    expect(prepared[0]?.partition.retired).toBe(false);
    prepared.length = 0;

    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 0),
    );
    await expect(previews.trust(DEVICE, key(1), STREAMS)).resolves.toBe(
      'trusted',
    );
    expect(prepared[0]?.partition.retired).toBe(true);
    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 1),
    );
    // Each generation's trust is fixed: the earlier one is unchanged.
    expect(prepared[0]?.trust.trusted).toEqual([]);
    expect(prepared[1]?.trust.trusted).toEqual([key(1)]);
    expect(Object.isFrozen(prepared[1]?.trust.trusted)).toBe(true);
    // Trusting it again makes nothing.
    await expect(previews.trust(DEVICE, key(1), STREAMS)).resolves.toBe(
      'trusted',
    );
    expect(prepared).toHaveLength(2);
    for (let n = 2; n <= 7; n += 1)
      await expect(previews.trust(DEVICE, key(n), STREAMS)).resolves.toBe(
        'trusted',
      );
    expect(prepared.at(-1)?.trust.generation).toBe(7);
    // Past the cap a grant changes nothing.
    await expect(previews.trust(DEVICE, key(8), STREAMS)).resolves.toBe(
      'limit',
    );
    expect(prepared).toHaveLength(8);
    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 7),
    );
    // A closed preview that trusted anything retires its partition, and
    // reopening needs a new generation, which the cap refuses.
    previews.close(DEVICE);
    await Promise.resolve();
    expect(prepared.at(-1)?.partition.retired).toBe(true);
    await expect(previews.open(DEVICE)).rejects.toThrow(
      'Restart the app to preview it again.',
    );
    await expect(previews.trust(DEVICE, key(9), STREAMS)).resolves.toBe(
      'unavailable',
    );
  });

  it('closes a preview that trusted a certificate when its session ends, and keeps one that trusted nothing', async () => {
    const sessions = new Map([
      [DEVICE, true],
      [OTHER_DEVICE, true],
    ]);
    const prepared: Array<{
      deviceId: string;
      trust: WebPreviewTrust;
      retired: boolean;
    }> = [];
    const previews = new RemoteWebPreviews({
      connection: (deviceId): WebPreviewConnection => ({
        tunnels: sessions.get(deviceId) ? STREAMS : null,
        hasOpenSession: sessions.get(deviceId) === true,
        ended: false,
      }),
      allowed: (): boolean => true,
      startProxy: (): Promise<WebPreviewProxy> =>
        Promise.resolve({
          ...endpoint,
          setTunnels: (): void => undefined,
          close: (): Promise<void> => Promise.resolve(),
        }),
      preparePartition: (
        deviceId,
        _proxy,
        trust,
      ): Promise<WebPreviewPartition> => {
        const record = { deviceId, trust, retired: false };
        prepared.push(record);
        return Promise.resolve({
          name: previewPartitionName(deviceId, trust.generation),
          close: (): Promise<void> => Promise.resolve(),
          retire: (): Promise<void> => {
            record.retired = true;
            return Promise.resolve();
          },
        });
      },
    });
    const closed: string[] = [];
    previews.onClosed((deviceId) => closed.push(deviceId));
    await previews.open(DEVICE);
    await previews.open(OTHER_DEVICE);
    await expect(
      previews.trust(DEVICE, `localhost ${CERT_A}`, STREAMS),
    ).resolves.toBe('trusted');
    // A relay drop that resumes keeps its session open: the trust stays.
    previews.updateAll();
    expect(closed).toEqual([]);
    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 1),
    );
    // Both sessions end without resuming; the connections retry.
    sessions.set(DEVICE, false);
    sessions.set(OTHER_DEVICE, false);
    previews.updateAll();
    await Promise.resolve();
    // The trusting preview closes, and its generation retires.
    expect(closed).toEqual([DEVICE]);
    expect(
      prepared.find((p) => p.deviceId === DEVICE && p.trust.generation === 1)
        ?.retired,
    ).toBe(true);
    // The next session starts over, with nothing trusted.
    sessions.set(DEVICE, true);
    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 2),
    );
    expect(prepared.at(-1)?.trust.trusted).toEqual([]);
  });

  it('grants nothing while the session is down, or when it ends during the grant', async () => {
    let sessionUp = true;
    const prepared: Array<{ trust: WebPreviewTrust; retired: boolean }> = [];
    let holdNext: ((value: void) => void) | null = null;
    let hold = false;
    const previews = new RemoteWebPreviews({
      connection: (): WebPreviewConnection => ({
        tunnels: sessionUp ? STREAMS : null,
        hasOpenSession: sessionUp,
        ended: false,
      }),
      allowed: (): boolean => true,
      startProxy: (): Promise<WebPreviewProxy> =>
        Promise.resolve({
          ...endpoint,
          setTunnels: (): void => undefined,
          close: (): Promise<void> => Promise.resolve(),
        }),
      preparePartition: async (
        deviceId,
        _proxy,
        trust,
      ): Promise<WebPreviewPartition> => {
        const record = { trust, retired: false };
        prepared.push(record);
        if (hold)
          await new Promise<void>((resolve) => {
            holdNext = resolve;
          });
        return {
          name: previewPartitionName(deviceId, trust.generation),
          close: (): Promise<void> => Promise.resolve(),
          retire: (): Promise<void> => {
            record.retired = true;
            return Promise.resolve();
          },
        };
      },
    });
    await previews.open(DEVICE);
    // A prompt shows; the session's loss dismisses it, without answering
    // any certificate error (the listener never holds a callback).
    const shown: Array<BrowserCertificateRequest | null> = [];
    const prompts = new RemotePreviewCertificatePrompts({
      session: (): object | null => promptSession,
      now: (): number => NOW,
      show: (_deviceId, request): void => {
        shown.push(request);
      },
      trust: (): Promise<'trusted'> => Promise.resolve('trusted'),
      reopen: (): Promise<void> => Promise.resolve(),
    });
    previews.onSessionLost((deviceId) => prompts.endAll(deviceId));
    prompts.observe(
      { browserId: 'tab-1', deviceId: DEVICE },
      {
        url: 'https://localhost:5173/',
        error: AUTHORITY_INVALID,
        isMainFrame: true,
        certificate: certificateFor(CERT_A),
      },
    );
    // A drop that resumes keeps the session, and the prompt.
    previews.updateAll();
    expect(shown.at(-1)?.origin).toBe('https://localhost:5173');
    // The session ends; a preview that trusted nothing stays open, and its
    // prompt is dismissed so it can't be answered into the gap.
    sessionUp = false;
    previews.updateAll();
    expect(shown.at(-1)).toBeNull();
    // The answer comes from the session that ended.
    await expect(
      previews.trust(DEVICE, `localhost ${CERT_A}`, STREAMS),
    ).resolves.toBe('unavailable');
    expect(prepared).toHaveLength(1);
    // The next session: a grant starts, and the session ends meanwhile.
    sessionUp = true;
    previews.updateAll();
    hold = true;
    const grant = previews.trust(DEVICE, `localhost ${CERT_A}`, STREAMS);
    await new Promise((resolve) => setTimeout(resolve, 0));
    sessionUp = false;
    (holdNext as ((value: void) => void) | null)?.();
    await expect(grant).resolves.toBe('unavailable');
    expect(prepared.at(-1)?.retired).toBe(true);
    // Nothing is trusted when the session comes back.
    sessionUp = true;
    previews.updateAll();
    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 0),
    );
  });

  it('grants only into the session the person answered in, not a replacement that opened meanwhile', async () => {
    const newSession = (): WebPreviewConnection['tunnels'] => ({
      openStream: (): never => {
        throw new Error('unused');
      },
    });
    let tunnels: WebPreviewConnection['tunnels'] = newSession();
    const prepared: Array<{ trust: WebPreviewTrust; retired: boolean }> = [];
    let release: (() => void) | null = null;
    const previews = new RemoteWebPreviews({
      connection: (): WebPreviewConnection => ({
        tunnels,
        hasOpenSession: tunnels !== null,
        ended: false,
      }),
      allowed: (): boolean => true,
      startProxy: (): Promise<WebPreviewProxy> =>
        Promise.resolve({
          ...endpoint,
          setTunnels: (): void => undefined,
          close: (): Promise<void> => Promise.resolve(),
        }),
      preparePartition: async (
        deviceId,
        _proxy,
        trust,
      ): Promise<WebPreviewPartition> => {
        const record = { trust, retired: false };
        prepared.push(record);
        if (trust.generation > 0)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return {
          name: previewPartitionName(deviceId, trust.generation),
          close: (): Promise<void> => Promise.resolve(),
          retire: (): Promise<void> => {
            record.retired = true;
            return Promise.resolve();
          },
        };
      },
    });
    const pending = (): void => release?.();
    await previews.open(DEVICE);
    const sessionA = previews.session(DEVICE) ?? {};
    // The person answers; their session ends and a replacement opens while
    // the new partition is made.
    const grant = previews.trust(DEVICE, `localhost ${CERT_A}`, sessionA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    tunnels = null;
    previews.updateAll();
    tunnels = newSession();
    previews.updateAll();
    pending();
    await expect(grant).resolves.toBe('unavailable');
    expect(prepared.at(-1)?.retired).toBe(true);
    await expect(previews.open(DEVICE)).resolves.toBe(
      previewPartitionName(DEVICE, 0),
    );
    // A prompt shown in the first session, answered once the replacement is
    // open (before its dismissal arrives), is refused without a partition.
    const before = prepared.length;
    await expect(
      previews.trust(DEVICE, `localhost ${CERT_A}`, sessionA),
    ).resolves.toBe('unavailable');
    expect(prepared).toHaveLength(before);
    // A drop that resumes keeps the session (and its streams): it grants.
    const resumed = previews.trust(
      DEVICE,
      `localhost ${CERT_A}`,
      previews.session(DEVICE) ?? {},
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    previews.updateAll();
    pending();
    await expect(resumed).resolves.toBe('trusted');
  });

  it("shows one prompt per computer, replaces a tab's older prompt, and takes the answer only from that computer's window", async () => {
    const shown: Array<[string, BrowserCertificateRequest | null]> = [];
    const trusts: Array<[string, string]> = [];
    const trustSessions: object[] = [];
    promptSession = STREAMS;
    const reopened: Array<[string, string]> = [];
    let outcome: 'trusted' | 'limit' = 'trusted';
    const prompts = new RemotePreviewCertificatePrompts({
      session: (): object | null => promptSession,
      now: (): number => NOW,
      lifetimeMs: 40,
      show: (deviceId, request): void => {
        shown.push([deviceId, request]);
      },
      trust: (deviceId, key, session): Promise<'trusted' | 'limit'> => {
        trusts.push([deviceId, key]);
        trustSessions.push(session);
        return Promise.resolve(outcome);
      },
      reopen: (deviceId, url): Promise<void> => {
        reopened.push([deviceId, url]);
        return Promise.resolve();
      },
    });
    const certificate = certificateFor(CERT_A);
    const see = (browserId: string, url: string, isMainFrame = true): void =>
      prompts.observe(
        { browserId, deviceId: DEVICE },
        { url, error: AUTHORITY_INVALID, isMainFrame, certificate },
      );

    // A subresource never prompts, nor does anything while no session is open.
    see('tab-1', 'https://localhost:5173/app.js', false);
    promptSession = null;
    see('tab-1', 'https://localhost:5173/');
    promptSession = STREAMS;
    expect(shown).toEqual([]);
    // Nor does a certificate for another name, or one out of date, though
    // Chromium reports only its untrusted issuer.
    prompts.observe(
      { browserId: 'tab-1', deviceId: DEVICE },
      {
        url: 'https://localhost:5173/',
        error: AUTHORITY_INVALID,
        isMainFrame: true,
        certificate: certificateFor(CERT_B),
      },
    );
    expect(shown).toEqual([]);
    see('tab-1', 'https://localhost:5173/');
    see('tab-2', 'https://localhost:8443/');
    // Only the first shows; the second waits behind it.
    expect(shown.map(([, request]) => request?.browserId)).toEqual(['tab-1']);
    const first = shown[0]?.[1];
    expect(first?.origin).toBe('https://localhost:5173');
    expect(first?.fingerprint).toBe(HEX_A);
    // A newer prompt in the same tab replaces its older one.
    see('tab-1', 'https://localhost:5174/');
    expect(shown.map(([, request]) => request?.browserId ?? null)).toEqual([
      'tab-1',
      null,
      'tab-2',
    ]);
    const answer = (
      browserId: string,
      id: string | undefined,
      choice: 'trust' | 'cancel',
      sender = DEVICE,
    ): Promise<string> =>
      prompts.answer(
        { browserId, certificateRequestId: id ?? '', answer: choice },
        sender,
      );
    await expect(answer('tab-1', first?.id, 'trust')).resolves.toBe('stale');
    const second = shown.at(-1)?.[1];
    await expect(
      answer('tab-2', second?.id, 'trust', OTHER_DEVICE),
    ).resolves.toBe('stale');
    await expect(answer('tab-2', second?.id, 'cancel')).resolves.toBe(
      'cancelled',
    );
    expect(trusts).toEqual([]);
    const third = shown.at(-1)?.[1];
    expect(third?.origin).toBe('https://localhost:5174');
    // The grant is bound to the session the prompt was shown in, whatever
    // the current one is when the person answers.
    promptSession = {};
    await expect(answer('tab-1', third?.id, 'trust')).resolves.toBe('trusted');
    expect(trustSessions).toEqual([STREAMS]);
    promptSession = STREAMS;
    expect(trusts).toEqual([
      [DEVICE, certificateTrustKey('localhost', CERT_A)],
    ]);
    expect(reopened).toEqual([[DEVICE, 'https://localhost:5174/']]);

    // Past the cap nothing reopens.
    outcome = 'limit';
    see('tab-3', 'https://localhost:9000/');
    await expect(answer('tab-3', shown.at(-1)?.[1]?.id, 'trust')).resolves.toBe(
      'limit',
    );
    expect(reopened).toHaveLength(1);

    // A prompt nobody answers ends, as does every prompt when the preview closes.
    see('tab-4', 'https://localhost:9001/');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(shown.at(-1)?.[1]).toBeNull();
    see('tab-5', 'https://localhost:9002/');
    see('tab-6', 'https://localhost:9003/');
    prompts.endAll(DEVICE);
    expect(shown.at(-1)).toEqual([DEVICE, null]);
  });

  it('still prompts for a certificate naming the host it is loaded by, and fails closed on one it cannot read', () => {
    const shown: Array<[string, BrowserCertificateRequest | null]> = [];
    const prompts = new RemotePreviewCertificatePrompts({
      session: (): object | null => promptSession,
      now: (): number => NOW,
      show: (deviceId, request): void => {
        shown.push([deviceId, request]);
      },
      trust: (): Promise<'trusted'> => Promise.resolve('trusted'),
      reopen: (): Promise<void> => Promise.resolve(),
    });
    // An mkcert-style certificate (SAN localhost, 127.0.0.1 and ::1), by
    // each of those names; one computer each, so each one shows.
    const pages = [
      ['laptopDeviceId00000000', 'https://localhost:5173/'],
      ['desktopDeviceId0000000', 'https://127.0.0.1:5173/'],
      ['serverDeviceId00000000', 'https://[::1]:5173/'],
    ] as const;
    for (const [deviceId, url] of pages)
      prompts.observe(
        { browserId: `tab-${deviceId}`, deviceId },
        {
          url,
          error: AUTHORITY_INVALID,
          isMainFrame: true,
          certificate: certificateFor(CERT_A),
        },
      );
    expect(
      shown.map(([deviceId, request]) => [deviceId, request?.origin]),
    ).toEqual(pages.map(([deviceId, url]) => [deviceId, new URL(url).origin]));
    for (const host of ['localhost', '127.0.0.1', '[::1]', '::1'])
      expect([host, certificateFitsHost(LOCALHOST_PEM, host, NOW)]).toEqual([
        host,
        true,
      ]);
    // A certificate naming the host only in its common name never prompts.
    prompts.observe(
      { browserId: 'tab-cn-only', deviceId: DEVICE },
      {
        url: 'https://localhost:5173/',
        error: AUTHORITY_INVALID,
        isMainFrame: true,
        certificate: certificateFor(CERT_CN_ONLY),
      },
    );
    expect(shown).toHaveLength(pages.length);
    expect(certificateFitsHost(CN_ONLY_PEM, 'localhost', NOW)).toBe(false);
    // A certificate that won't parse never prompts, and is never trusted.
    const unreadable = { ...certificateFor(CERT_A), data: 'not a certificate' };
    prompts.observe(
      { browserId: 'tab-unreadable', deviceId: DEVICE },
      {
        url: 'https://localhost:5173/',
        error: AUTHORITY_INVALID,
        isMainFrame: true,
        certificate: unreadable,
      },
    );
    expect(shown).toHaveLength(pages.length);
    expect(certificateFitsHost('not a certificate', 'localhost', NOW)).toBe(
      false,
    );
    expect(
      previewCertificateVerdict(
        {
          hostname: 'localhost',
          errorCode: -202,
          certificate: { fingerprint: CERT_A, data: 'not a certificate' },
        },
        new Set([certificateTrustKey('localhost', CERT_A) ?? '']),
        NOW,
      ),
    ).toBe(-3);
    for (const [deviceId] of pages) prompts.endAll(deviceId);
  });

  it('never answers a certificate error itself, for a page or anything on it', () => {
    const shown: Array<BrowserCertificateRequest | null> = [];
    const prompts = new RemotePreviewCertificatePrompts({
      session: (): object | null => promptSession,
      now: (): number => NOW,
      show: (_deviceId, request): void => {
        shown.push(request);
      },
      trust: (): Promise<'trusted'> => Promise.resolve('trusted'),
      reopen: (): Promise<void> => Promise.resolve(),
    });
    const listener = observeCertificateErrors(prompts, {
      browserId: 'tab-1',
      deviceId: DEVICE,
    });
    const certificate = certificateFor(CERT_A);
    for (const isMainFrame of [false, true]) {
      const event = { preventDefault: jest.fn() };
      const callback = jest.fn();
      listener(
        event,
        'https://localhost:5173/',
        AUTHORITY_INVALID,
        certificate,
        callback,
        isMainFrame,
      );
      expect([isMainFrame, event.preventDefault.mock.calls.length]).toEqual([
        isMainFrame,
        0,
      ]);
      expect([isMainFrame, callback.mock.calls.length]).toEqual([
        isMainFrame,
        0,
      ]);
    }
    // The page's own error still prompted.
    expect(shown).toHaveLength(1);
    prompts.endAll(DEVICE);
  });

  it("reopens only the prompting tab after a grant, and closes the computer's other preview tabs", async () => {
    // The real BrowserService, with its tabs as records: a sibling's last
    // address can be one the request rules refused, and reopening it as a
    // fresh load would send it anyway.
    const sent: BrowserCertificateRequest[] = [];
    const studioWindow = {
      isDestroyed: (): boolean => false,
      webContents: {
        isDestroyed: (): boolean => false,
        isCrashed: (): boolean => false,
        mainFrame: { isDestroyed: (): boolean => false, detached: false },
        send: (_channel: string, event: unknown): void => {
          if (
            typeof event === 'object' &&
            event !== null &&
            'type' in event &&
            event.type === 'remote-preview-certificate' &&
            'request' in event &&
            event.request !== null
          )
            sent.push(event.request as BrowserCertificateRequest);
        },
      },
    };
    const browser = new BrowserService({
      getWindow: (): null => null,
      remotePreview: {
        partition: (): Promise<string> => Promise.reject(new Error('unused')),
        hostWindow: (deviceId): Electron.BrowserWindow | null =>
          deviceId === DEVICE
            ? (studioWindow as unknown as Electron.BrowserWindow)
            : null,
        remoteSender: (): null => null,
        answerProxyLogin: (): boolean => false,
        session: (): object => STREAMS,
        trustCertificate: (): Promise<'trusted'> => Promise.resolve('trusted'),
      },
    });
    const internals = browser as unknown as {
      sessions: Map<string, { snapshot: Record<string, string> }>;
      certificatePrompts: RemotePreviewCertificatePrompts;
    };
    const tab = (id: string, worktreeId: string, url: string): void => {
      internals.sessions.set(id, {
        snapshot: {
          id,
          projectId: REMOTE_PREVIEW_BROWSER_PROJECT_ID,
          worktreeId,
          url,
        },
      });
    };
    // Another local server a framed page sent its tab to, which was refused.
    tab('refused-sibling', DEVICE, 'http://localhost:9999/admin');
    tab('sibling', DEVICE, 'http://localhost:5173/');
    tab('prompter', DEVICE, 'https://localhost:5174/');
    tab('office-tab', OTHER_DEVICE, 'http://localhost:3000/');
    const closed: string[] = [];
    const opened: Array<[string, string]> = [];
    jest
      .spyOn(browser, 'destroyWorktree')
      .mockImplementation((_projectId, worktreeId) => {
        closed.push(worktreeId);
        for (const [id, state] of internals.sessions)
          if (state.snapshot.worktreeId === worktreeId)
            internals.sessions.delete(id);
        return Promise.resolve();
      });
    jest
      .spyOn(browser, 'openRemotePreviewTab')
      .mockImplementation((deviceId, url) => {
        opened.push([deviceId, url]);
        return Promise.reject(new Error('unused'));
      });
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      internals.certificatePrompts.observe(
        { browserId: 'prompter', deviceId: DEVICE },
        {
          url: 'https://localhost:5174/',
          error: AUTHORITY_INVALID,
          isMainFrame: true,
          certificate: certificateFor(CERT_A),
        },
      );
      expect(sent.map((request) => request.browserId)).toEqual(['prompter']);
      await expect(
        browser.answerRemotePreviewCertificate(
          {
            browserId: 'prompter',
            certificateRequestId: sent[0]?.id ?? '',
            answer: 'trust',
          },
          DEVICE,
        ),
      ).rejects.toThrow('unused');
    } finally {
      jest.restoreAllMocks();
    }
    expect(closed).toEqual([DEVICE]);
    // Only the page whose certificate the person trusted; nothing goes to
    // the refused address or reopens the sibling.
    expect(opened).toEqual([[DEVICE, 'https://localhost:5174/']]);
    expect(Array.from(internals.sessions.keys())).toEqual(['office-tab']);
  });
});
