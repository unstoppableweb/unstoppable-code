import type { PlatformSecretProtectionServices } from '@canopy/core-runtime';
import {
  createWindowsSecretProtection,
  type CredentialNative,
} from '../secret-protection/win32';

type Port = PlatformSecretProtectionServices;
type Options = { signal: AbortSignal; interaction: 'never' };
const slot = { name: 'slot' };
const call = (signal = new AbortController().signal): Options => ({
  signal,
  interaction: 'never',
});
const write =
  (mode: 'create' | 'replace') =>
  (port: Port, options: Options): Promise<unknown> =>
    port.writeKeySlot(slot, new Uint8Array([1]), { ...options, mode });
const operations: [
  string,
  (port: Port, options: Options) => Promise<unknown>,
  object,
][] = [
  [
    'read',
    (port, options) => port.readKeySlot(slot, options),
    { kind: 'blocked', reason: 'unavailable' },
  ],
  ['create', write('create'), { kind: 'uncertain' }],
  ['replace', write('replace'), { kind: 'uncertain' }],
  [
    'delete',
    (port, options) => port.deleteKeySlot(slot, options),
    { kind: 'uncertain' },
  ],
];

function credentialManager(): {
  port: Port;
  run: jest.Mock<Promise<unknown>, Parameters<CredentialNative['run']>>;
} {
  const run = jest.fn<Promise<unknown>, Parameters<CredentialNative['run']>>(
    () => Promise.resolve({ code: 'absent' }),
  );
  return {
    run,
    port: createWindowsSecretProtection(() => ({ run }), {
      prefix: 'canopy/',
      principalSid: 'S-1-5-21-1-2-3-1001',
    }),
  };
}

describe('Windows Credential Manager', () => {
  it.each(operations)(
    'a %s it stopped gives the caller its own reason, and one that broke does not block the next',
    async (_name, act, broken) => {
      const { port, run } = credentialManager();
      for (const reason of [new Error('left'), null, { caller: 'left' }]) {
        const control = new AbortController();
        run.mockImplementationOnce(() => {
          control.abort(reason);
          return Promise.resolve({ code: 'cancelled' });
        });
        await expect(act(port, call(control.signal))).rejects.toBe(reason);
      }
      run.mockRejectedValueOnce(new Error('secret backend path'));
      expect(await act(port, call())).toEqual(broken);
      expect(await port.readKeySlot(slot, call())).toEqual({ kind: 'absent' });
    },
  );

  it('checks its status without sending or saving a credential', async () => {
    const { port, run } = credentialManager();
    run.mockResolvedValue({ code: 'unknown' });
    expect(await port.status(call())).toEqual({ state: 'unknown' });
    expect(run.mock.calls.map(([name, , , sent]) => [name, sent])).toEqual([
      ['status', new Uint8Array()],
    ]);
  });
});
