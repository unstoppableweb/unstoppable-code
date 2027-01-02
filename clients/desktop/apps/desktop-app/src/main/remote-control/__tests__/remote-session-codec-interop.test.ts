/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { randomBytes } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync } from 'node:zlib';
import { MAX_FRAGMENT_BYTES } from '@canopy/protocol/remote-control';
import {
  FRAGMENT_FLAG_COMPRESSED,
  FRAGMENT_FLAG_FINAL,
  MessageAssembler,
  SECURE_CHANNEL_MAX_COUNTER,
  SecureChannel,
  decodeEnvelope,
  deserializeV8,
  encodeEnvelope,
  encodeMessage,
  envelopeHeader,
  inflateRawBounded,
  serializeMessage,
  serializeV8,
} from '@canopy/remote-session';
import { registerDaemonChatCopySuite } from '../../canopy-runtime/__tests__/daemon-chat-copy-suite';
import { registerHostedThreadRestoreSuite } from '../../canopy-runtime/__tests__/hosted-thread-restore-suite';
import { registerPortalChatArchiveRouteSuite } from '../../canopy-runtime/__tests__/portal-chat-archive-route-suite';
import { registerRemoteChatSettingsRouteSuite } from '../../canopy-runtime/__tests__/remote-chat-settings-route-suite';
import { registerKeptTerminalPromptsGolden } from '../../terminal/__tests__/kept-terminal-prompts-suite';
import { SecureChannel as DesktopSecureChannel } from '../crypto/secure-channel';
import {
  encodeEnvelope as desktopEncodeEnvelope,
  envelopeHeader as desktopEnvelopeHeader,
} from '../transport/envelope';
import {
  decodeMessage as desktopDecodeMessage,
  deflateSmallMessage,
  fragmentPayload,
  inflateSmallMessage,
  MessageAssembler as DesktopMessageAssembler,
  serializeMessage as desktopSerializeMessage,
  wantsCompression,
  zlibMessageCompressor,
} from '../transport/message-codec';
import { ipcResultCorpus, rpcEnvelopes } from './helpers/ipc-result-corpus';

jest.mock('../../services/files-service', () => ({
  listFileTreeRoots: jest.fn(),
}));

const LOG = 'line of log output\n';
const hex = (text: string): Buffer => Buffer.from(text, 'hex');
const viaNode = (value: unknown): unknown => deserialize(serialize(value));

async function desktopEncodeMessage(
  value: unknown,
  options: Parameters<typeof desktopSerializeMessage>[1] = {},
): Promise<Buffer[]> {
  const serialized = desktopSerializeMessage(value, options);
  const deflated = wantsCompression(serialized, options)
    ? await zlibMessageCompressor.deflate(serialized)
    : null;
  return deflated === null
    ? fragmentPayload(serialized, false)
    : fragmentPayload(deflated, true);
}

function thrownCode(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : null;
  }
  return null;
}

async function decodeWith(
  assembler: {
    push(fragment: Buffer): Promise<{ complete: true; value: unknown } | null>;
  },
  fragments: Uint8Array[],
): Promise<unknown> {
  let result: { complete: true; value: unknown } | null = null;
  for (const fragment of fragments) {
    expect(result).toBeNull();
    result = await assembler.push(Buffer.from(fragment));
  }
  if (result === null) throw new Error('No message decoded.');
  return result.value;
}
const portableDecode = (
  fragments: Uint8Array[],
  maxMessageBytes?: number,
): Promise<unknown> =>
  decodeWith(new MessageAssembler({ maxMessageBytes }), fragments);
const desktopDecode = (
  fragments: Uint8Array[],
  maxMessageBytes?: number,
): Promise<unknown> =>
  decodeWith(new DesktopMessageAssembler({ maxMessageBytes }), fragments);

function split(payload: Buffer, compressed: boolean): Buffer[] {
  const fragments: Buffer[] = [];
  for (let from = 0; from < payload.byteLength; from += MAX_FRAGMENT_BYTES) {
    const flags =
      (from + MAX_FRAGMENT_BYTES >= payload.byteLength
        ? FRAGMENT_FLAG_FINAL
        : 0) | (compressed ? FRAGMENT_FLAG_COMPRESSED : 0);
    fragments.push(
      Buffer.concat([
        Buffer.of(flags),
        payload.subarray(from, from + MAX_FRAGMENT_BYTES),
      ]),
    );
  }
  return fragments;
}

function previousRelease(value: unknown): Buffer[] {
  const serialized = serialize(value);
  if (serialized.byteLength < 8 * 1024) return split(serialized, false);
  const deflated = deflateRawSync(serialized, { level: 1 });
  return deflated.byteLength < serialized.byteLength
    ? split(deflated, true)
    : split(serialized, false);
}

function bytesOfSerializedSize(size: number): Uint8Array {
  for (let length = size - 9; length <= size; length += 1)
    if (serialize(new Uint8Array(length)).byteLength === size)
      return new Uint8Array(randomBytes(length));
  throw new Error(`No payload serializes to ${size} bytes.`);
}

const same = (actual: Uint8Array[], expected: Uint8Array[]): boolean =>
  actual.length === expected.length &&
  actual.every((part, index) =>
    Buffer.from(part).equals(expected[index] ?? hex('')),
  );

const NODE_VECTORS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['ff0f410349022201615f240003', () => [1, 'a', undefined]],
  [
    'ff0f61034900490249044906400203',
    (): unknown[] => {
      const holey: unknown[] = [1];
      holey[2] = 3;
      return holey;
    },
  ],
  [
    'ff0f6f2201784902220473656c665e007b02',
    () => {
      const value: Record<string, unknown> = { x: 1 };
      value.self = value;
      return value;
    },
  ],
  ['ff0f3b49022201613a02', () => new Map([[1, 'a']])],
  ['ff0f272201612c01', () => new Set(['a'])],
  ['ff0f4400008056febc7842', () => new Date(1_700_000_000_000)],
  ['ff0f4203010203', () => new Uint8Array([1, 2, 3]).buffer],
  ['ff0f5c010107', () => new Uint8Array([7])],
  ['ff0f41022201610063022d4e240002', () => ['a', '中']],
  ['ff0f63043dd800de', () => '\u{1F600}'],
  ['ff0f63023dd8', () => '\ud83d'],
  [
    'ff0f41025a1001000000000000005a2100000000000000000100000000000000240002',
    () => [1n, -(2n ** 64n)],
  ],
  ['ff0f522202616203', () => /ab/gi],
];

describe('V8 serialization outside Node', () => {
  it('writes the bytes Node writes, and reads them back', () => {
    for (const [bytes, build] of NODE_VECTORS) {
      const value = build();
      expect(Buffer.from(serializeV8(value)).toString('hex')).toBe(bytes);
      expect(deserializeV8(hex(bytes))).toEqual(value);
      expect(deserialize(hex(bytes))).toEqual(value);
    }
  });

  it('reads Node views, Buffers and errors, and the newer Electron 45 format', () => {
    expect(deserializeV8(hex('ff0f5c0a020203'))).toEqual(
      new Uint8Array([2, 3]),
    );
    expect(
      deserializeV8(hex('ff0f6f2201785c0a0202032201795c0404010002007b02')),
    ).toEqual({ x: new Uint8Array([2, 3]), y: new Uint16Array([1, 2]) });
    const typeError = deserializeV8(hex('ff0f72546d2204626f6f6d732201532e'));
    expect(typeError).toBeInstanceOf(TypeError);
    expect(typeError).toMatchObject({ message: 'boom', stack: 'S' });
    expect(deserializeV8(hex('ff0f726d22016d7322015363490a2e'))).toMatchObject({
      message: 'm',
      cause: 5,
    });
    const shared = deserializeV8(hex('ff1041025c0101095e01240002'));
    expect(Array.isArray(shared) && shared[0] === shared[1]).toBe(true);
    expect(deserializeV8(hex('ff10410349022201615f240003'))).toEqual([
      1,
      'a',
      undefined,
    ]);
    expect(
      deserializeV8(
        hex('ff1041024208010203040506070856420002005e015642020200240002'),
      ),
    ).toEqual([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
  });

  it('keeps the type, bytes and range of every kind of view, both ways', () => {
    const backing = new Uint8Array(randomBytes(64));
    for (const value of [
      backing.subarray(5, 21),
      new Int16Array(backing.buffer, 8, 4),
      new Float64Array([Math.PI, -0, Number.NaN]),
      new DataView(backing.buffer, 3, 9),
      new BigUint64Array([2n ** 63n]),
      Buffer.from(backing).subarray(10, 30),
    ]) {
      const decoded: unknown[] = [
        deserializeV8(serialize(value)),
        deserialize(Buffer.from(serializeV8(value))),
      ];
      for (const view of decoded) {
        if (!ArrayBuffer.isView(view)) throw new Error('Expected a view.');
        expect(
          Buffer.from(view.buffer, view.byteOffset, view.byteLength),
        ).toEqual(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
        const type = (of: ArrayBufferView): string =>
          Buffer.isBuffer(of) ? 'Uint8Array' : of.constructor.name;
        expect(type(view)).toBe(type(value));
      }
    }
  });

  it('refuses malformed, unsupported and too deep input, and never sets a prototype from it', () => {
    const refused = [
      ...[
        ...['', 'ff0f22', 'ff0f2205616263', 'ff0f5e07', 'ff0f41ffffffff0f'],
        ...['ff0f6301', 'ff0f5f5f', 'ff0f6f7b01', 'ff0f6f6f7b007b01', 'ff0f2d'],
        ...['ff0f5c030101', 'ff0f49ffffffffff7f'],
      ].map((bytes) => [bytes, 'malformed']),
      ...['0f5f', 'ff11', 'ff0c5f'].map((bytes) => [
        bytes,
        'unsupported_version',
      ]),
      ...['ff0f7501', 'ff0f5c0e0100'].map((bytes) => [
        bytes,
        'unsupported_tag',
      ]),
      [`ff0f${'4101'.repeat(2_000)}5f${'240001'.repeat(2_000)}`, 'too_deep'],
    ];
    expect(
      refused.map(([bytes = '']) => [
        bytes,
        thrownCode(() => deserializeV8(hex(bytes))),
      ]),
    ).toEqual(refused);
    const value = deserializeV8(hex('ff0f6f22095f5f70726f746f5f5f49027b01'));
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.entries(value ?? {})).toEqual([['__proto__', 1]]);
  });

  it('refuses to send a value Node refuses, or one nested too deep', () => {
    for (const value of [
      (): number => 1,
      Symbol('x'),
      Promise.resolve(),
      new WeakMap(),
      [new WeakSet()],
      { [Symbol.toStringTag]: 'Custom', a: 1 },
    ])
      expect(thrownCode(() => serializeMessage(value))).toBe(
        'unsupported_value',
      );
    let nested: unknown[] = [];
    for (let depth = 0; depth < 1_100; depth += 1) nested = [nested];
    expect(thrownCode(() => serializeV8(nested))).toBe('too_deep');
  });
});

describe('messages between a browser or phone and the desktop', () => {
  it('carry every kind of IPC result unchanged, both ways', async () => {
    for (const [id, entry] of ipcResultCorpus().entries())
      for (const envelope of rpcEnvelopes(entry, id)) {
        const portable = await encodeMessage(envelope);
        const desktop = await desktopEncodeMessage(envelope);
        for (const received of [
          await desktopDecode(portable),
          await portableDecode(desktop),
          await portableDecode(portable),
        ])
          expect(viaNode(received)).toEqual(viaNode(envelope));
      }
  });

  it('are split into the same bytes as on the previous release, which each can read', async () => {
    for (const size of [
      100,
      8 * 1024 - 1,
      MAX_FRAGMENT_BYTES - 1,
      MAX_FRAGMENT_BYTES,
      MAX_FRAGMENT_BYTES + 1,
      2 * MAX_FRAGMENT_BYTES,
      2 * MAX_FRAGMENT_BYTES + 1,
    ]) {
      const value = bytesOfSerializedSize(size);
      const previous = previousRelease(value);
      expect(previous).toHaveLength(Math.ceil(size / MAX_FRAGMENT_BYTES));
      for (const sent of [
        await encodeMessage(value),
        await desktopEncodeMessage(value),
      ])
        expect([size, same(sent, previous)]).toEqual([size, true]);
      for (const received of [
        await portableDecode(previous),
        await desktopDecode(previous),
      ])
        expect([
          size,
          received instanceof Uint8Array && same([received], [value]),
        ]).toEqual([size, true]);
    }
  });

  it('are compressed from 8 KiB when that is smaller, as the previous release did', async () => {
    const flag = (fragments: Uint8Array[]): number =>
      (fragments[0]?.[0] ?? 0) & FRAGMENT_FLAG_COMPRESSED;
    const large = { log: LOG.repeat(200_000) };
    const small = { log: 'a'.repeat(8 * 1024 - 40) };
    const random = new Uint8Array(randomBytes(20_000));
    for (const [value, compressed] of [
      [small, 0],
      [random, 0],
      [large, FRAGMENT_FLAG_COMPRESSED],
    ] as const) {
      const previous = previousRelease(value);
      expect(flag(await encodeMessage(value))).toBe(compressed);
      expect(same(await desktopEncodeMessage(value), previous)).toBe(true);
      expect(viaNode(await portableDecode(previous))).toEqual(viaNode(value));
      expect(viaNode(await desktopDecode(await encodeMessage(value)))).toEqual(
        viaNode(value),
      );
    }
  });

  it('keep the previous release’s bytes when a desktop session compresses them itself', () => {
    for (const value of [
      { small: true },
      { log: LOG.repeat(500) },
      { log: LOG.repeat(1_700) },
      new Uint8Array(randomBytes(30_000)),
    ]) {
      const previous = previousRelease(value);
      const serialized = desktopSerializeMessage(value);
      const deflated = wantsCompression(serialized)
        ? deflateSmallMessage(serialized)
        : null;
      expect(
        same(
          fragmentPayload(deflated ?? serialized, deflated !== null),
          previous,
        ),
      ).toBe(true);
      const assembler = new DesktopMessageAssembler();
      const [assembled] = previous.map((fragment) =>
        assembler.pushFragment(fragment),
      );
      if (!assembled) throw new Error('No message assembled.');
      const payload = assembled.compressed
        ? inflateSmallMessage(assembled.payload, assembler.maxMessageBytes)
        : assembled.payload;
      if (!payload) throw new Error('Not inflated.');
      expect(viaNode(desktopDecodeMessage(payload))).toEqual(viaNode(value));
    }
  });

  it('are refused past the size limit, also while still arriving or being inflated', async () => {
    const limit = 1024 * 1024;
    const bomb = deflateRawSync(Buffer.alloc(64 * limit), { level: 9 });
    const tooLarge = { code: 'too_large' };
    await expect(
      portableDecode(split(bomb, true), limit),
    ).rejects.toMatchObject(tooLarge);
    await expect(desktopDecode(split(bomb, true), limit)).rejects.toThrow(
      'too large',
    );
    await expect(
      inflateRawBounded(new Uint8Array(bomb), limit),
    ).rejects.toMatchObject(tooLarge);
    const assembler = new MessageAssembler({
      maxMessageBytes: 2 * MAX_FRAGMENT_BYTES,
    });
    const full = new Uint8Array(MAX_FRAGMENT_BYTES + 1);
    expect(await assembler.push(full)).toBeNull();
    expect(await assembler.push(full)).toBeNull();
    await expect(assembler.push(full)).rejects.toMatchObject(tooLarge);
    const text = 'x'.repeat(2_000);
    expect(
      thrownCode(() => serializeMessage(text, { maxMessageBytes: 1_000 })),
    ).toBe('too_large');
    await expect(
      desktopEncodeMessage(text, { maxMessageBytes: 1_000 }),
    ).rejects.toThrow('too large');
  });

  it('are refused when a fragment or the message is malformed', async () => {
    const [valid = new Uint8Array(0)] = await encodeMessage({ ok: true });
    const compressed = FRAGMENT_FLAG_FINAL | FRAGMENT_FLAG_COMPRESSED;
    for (const [fragments, code] of [
      [[new Uint8Array(0)], 'malformed_fragment'],
      [[Uint8Array.of(0x05, 1)], 'malformed_fragment'],
      [[Uint8Array.of(0x00, 1, 2, 3)], 'malformed_fragment'],
      [
        [new Uint8Array(MAX_FRAGMENT_BYTES + 1), Uint8Array.of(compressed, 1)],
        'malformed_fragment',
      ],
      [
        [Uint8Array.of(FRAGMENT_FLAG_FINAL, 0xff, 0x0f, 0x22, 0x09)],
        'malformed_message',
      ],
      [[Uint8Array.of(compressed, 0xff, 0xff)], 'decompression_failed'],
      [[valid.subarray(0, 4)], 'malformed_message'],
    ] as const)
      await expect(portableDecode([...fragments])).rejects.toMatchObject({
        code,
      });
  });
});

describe('sealed frames between a browser or phone and the desktop', () => {
  const header = desktopEnvelopeHeader('data', Buffer.alloc(16, 7));

  it('open on the other side, with the same bytes from the same keys', async () => {
    const [keyA, keyB] = [randomBytes(32), randomBytes(32)];
    const desktop = new DesktopSecureChannel(keyA, keyB);
    const twin = await SecureChannel.create(keyA, keyB);
    const portable = await SecureChannel.create(keyB, keyA);
    expect(
      Buffer.from(envelopeHeader('data', new Uint8Array(16).fill(7))),
    ).toEqual(header);
    for (let index = 0; index < 5; index += 1) {
      const plaintext = randomBytes(index * 1_000 + 1);
      const sealed = desktop.seal(plaintext, header);
      expect(Buffer.from(await twin.seal(plaintext, header))).toEqual(sealed);
      expect(Buffer.from(await portable.open(sealed, header))).toEqual(
        plaintext,
      );
      expect(
        desktop.open(await portable.seal(plaintext, header), header),
      ).toEqual(plaintext);
    }
  });

  it('are refused when tampered with, replayed, skipped ahead, from another session or past the last counter', async () => {
    const [send, receive] = [randomBytes(32), randomBytes(32)];
    const desktop = new DesktopSecureChannel(send, receive);
    const receiver = await SecureChannel.create(receive, send);
    const flip = (frame: Uint8Array, at: number): Buffer => {
      const copy = Buffer.from(frame);
      copy.writeUInt8(copy.readUInt8(at) ^ 1, at);
      return copy;
    };
    const refuses = (
      frame: Uint8Array,
      code: string,
      aad: Uint8Array = header,
    ): Promise<void> =>
      expect(receiver.open(frame, aad)).rejects.toMatchObject({ code });
    const first = desktop.seal(Buffer.from('zero'), header);
    await refuses(flip(first, 10), 'authentication');
    await refuses(
      first,
      'authentication',
      desktopEnvelopeHeader('data', Buffer.alloc(16, 8)),
    );
    expect(Buffer.from(await receiver.open(first, header)).toString()).toBe(
      'zero',
    );
    await refuses(first, 'replayed');
    desktop.seal(Buffer.from('one'), header);
    await refuses(desktop.seal(Buffer.from('two'), header), 'replayed');
    await refuses(Buffer.alloc(10), 'malformed');

    const sender = await SecureChannel.create(send, receive);
    const sealed = await sender.seal(Buffer.from('x'), header);
    expect(() =>
      new DesktopSecureChannel(receive, send).open(
        flip(sealed, sealed.length - 1),
        header,
      ),
    ).toThrow('failed authentication');

    const exhausted = await SecureChannel.create(send, receive, {
      send: SECURE_CHANNEL_MAX_COUNTER,
      receive: 0n,
    });
    const last = await exhausted.seal(Buffer.from('last'), header);
    expect(Buffer.from(last.subarray(0, 8)).toString('hex')).toBe(
      'ffffffffffffffff',
    );
    await expect(
      exhausted.seal(Buffer.from('wrap'), header),
    ).rejects.toMatchObject({ code: 'exhausted' });
  });

  it('use one envelope format for every message type', () => {
    const sessionId = new Uint8Array(randomBytes(16));
    const body = new Uint8Array(randomBytes(40));
    for (const type of [
      ...(['hello1', 'hello2', 'hello3', 'hello4'] as const),
      ...(['data', 'abort'] as const),
    ]) {
      const portable = encodeEnvelope(type, sessionId, body);
      expect(Buffer.from(portable)).toEqual(
        desktopEncodeEnvelope(type, Buffer.from(sessionId), Buffer.from(body)),
      );
      expect(decodeEnvelope(portable)).toEqual({ type, sessionId, body });
    }
    expect(decodeEnvelope(new Uint8Array(17).fill(0x99))).toBeNull();
    expect(decodeEnvelope(new Uint8Array(5))).toBeNull();
  });
});

registerRemoteChatSettingsRouteSuite();
registerHostedThreadRestoreSuite();
registerPortalChatArchiveRouteSuite();
registerDaemonChatCopySuite();
registerKeptTerminalPromptsGolden();
