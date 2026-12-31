import {
  concatBytes,
  copyBytes,
  readUint64BE,
  uint64BE,
  type Bytes,
} from './bytes';
import { subtleCrypto } from './web-crypto';

const COUNTER_BYTES = 8;
const TAG_BYTES = 16;
const NONCE_BYTES = 12;
export const SECURE_CHANNEL_OVERHEAD_BYTES = COUNTER_BYTES + TAG_BYTES;
export const SECURE_CHANNEL_MAX_COUNTER = (BigInt(1) << BigInt(64)) - BigInt(1);

export type SecureChannelErrorCode =
  | 'malformed'
  | 'replayed'
  | 'authentication'
  | 'exhausted'
  | 'concurrent';

export class SecureChannelError extends Error {
  constructor(
    readonly code: SecureChannelErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SecureChannelError';
  }
}

function nonceFor(counter: bigint): Bytes {
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce.set(uint64BE(counter), NONCE_BYTES - COUNTER_BYTES);
  return nonce;
}

export interface SecureChannelCounters {
  send: bigint;
  receive: bigint;
}

export class SecureChannel {
  private sendCounter: bigint;
  private receiveCounter: bigint;
  private opening = false;

  private constructor(
    private readonly sendKey: CryptoKey,
    private readonly receiveKey: CryptoKey,
    counters: SecureChannelCounters,
  ) {
    this.sendCounter = counters.send;
    this.receiveCounter = counters.receive;
  }

  static async create(
    sendKey: Uint8Array,
    receiveKey: Uint8Array,
    startCounters: SecureChannelCounters = {
      send: BigInt(0),
      receive: BigInt(0),
    },
  ): Promise<SecureChannel> {
    if (sendKey.byteLength !== 32 || receiveKey.byteLength !== 32) {
      throw new Error('Secure channel keys are 32 bytes.');
    }
    const subtle = subtleCrypto();
    const [send, receive] = await Promise.all([
      subtle.importKey('raw', copyBytes(sendKey), 'AES-GCM', false, [
        'encrypt',
      ]),
      subtle.importKey('raw', copyBytes(receiveKey), 'AES-GCM', false, [
        'decrypt',
      ]),
    ]);
    return new SecureChannel(send, receive, startCounters);
  }

  async seal(
    plaintext: Uint8Array,
    associatedData: Uint8Array,
  ): Promise<Bytes> {
    const counter = this.sendCounter;
    if (counter > SECURE_CHANNEL_MAX_COUNTER) {
      throw new SecureChannelError(
        'exhausted',
        'Encrypted session is exhausted.',
      );
    }
    this.sendCounter = counter + BigInt(1);
    const sealed = new Uint8Array(
      await subtleCrypto().encrypt(
        {
          name: 'AES-GCM',
          iv: nonceFor(counter),
          additionalData: copyBytes(associatedData),
          tagLength: TAG_BYTES * 8,
        },
        this.sendKey,
        copyBytes(plaintext),
      ),
    );
    return concatBytes([uint64BE(counter), sealed]);
  }

  async open(frame: Uint8Array, associatedData: Uint8Array): Promise<Bytes> {
    if (frame.byteLength < COUNTER_BYTES + TAG_BYTES) {
      throw new SecureChannelError('malformed', 'Encrypted frame too short.');
    }
    if (this.opening) {
      throw new SecureChannelError(
        'concurrent',
        'Encrypted frames must be opened in order.',
      );
    }
    const counter = readUint64BE(frame, 0);
    if (counter !== this.receiveCounter) {
      throw new SecureChannelError(
        'replayed',
        'Encrypted frame is out of sequence.',
      );
    }
    if (counter > SECURE_CHANNEL_MAX_COUNTER) {
      throw new SecureChannelError(
        'exhausted',
        'Encrypted session is exhausted.',
      );
    }
    this.opening = true;
    try {
      const plaintext = await subtleCrypto().decrypt(
        {
          name: 'AES-GCM',
          iv: nonceFor(counter),
          additionalData: copyBytes(associatedData),
          tagLength: TAG_BYTES * 8,
        },
        this.receiveKey,
        copyBytes(frame.subarray(COUNTER_BYTES)),
      );
      this.receiveCounter = counter + BigInt(1);
      return new Uint8Array(plaintext);
    } catch {
      throw new SecureChannelError(
        'authentication',
        'Encrypted frame failed authentication.',
      );
    } finally {
      this.opening = false;
    }
  }
}
