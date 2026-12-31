import { createHash, createHmac, type Hash, type Hmac } from 'node:crypto';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { SignatureV4 } from '@smithy/signature-v4';
import { GoogleAuth } from 'google-auth-library';

type RequestSigner = (request: {
  readonly url: URL;
  readonly headers: Headers;
  readonly body: Buffer;
}) => Promise<Headers>;

export type AwsAccess =
  | {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    }
  | {
      readonly profile?: string;
      readonly configFilepath?: string;
      readonly filepath?: string;
    };

type HashInput = string | ArrayBuffer | ArrayBufferView;

const bytesOf = (input: HashInput): Buffer => {
  if (typeof input === 'string') return Buffer.from(input, 'utf8');
  return ArrayBuffer.isView(input)
    ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
    : Buffer.from(input);
};

class Sha256 {
  private readonly hash: Hash | Hmac;

  constructor(secret?: HashInput) {
    this.hash =
      secret === undefined
        ? createHash('sha256')
        : createHmac('sha256', bytesOf(secret));
  }

  update(input: HashInput): void {
    this.hash.update(bytesOf(input));
  }

  digest(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(this.hash.digest()));
  }
}

const signedOut = (cloud: 'AWS' | 'Google Cloud'): Error =>
  new Error(
    `Couldn't sign in to ${cloud} for this message. Sign in to ${cloud} again on this computer, then send it again.`,
  );

export function awsSigner(region: string, access: AwsAccess): RequestSigner {
  const signer = new SignatureV4({
    service: 'bedrock',
    region,
    sha256: Sha256,
    credentials: 'accessKeyId' in access ? access : defaultProvider(access),
  });
  return async ({ url, headers, body }) => {
    const signed = await signer
      .sign({
        method: 'POST',
        protocol: url.protocol,
        hostname: url.hostname,
        ...(url.port && { port: Number(url.port) }),
        path: url.pathname,
        query: {},
        headers: { ...Object.fromEntries(headers), host: url.host },
        body,
      })
      .catch(() => {
        throw signedOut('AWS');
      });
    const { host: _host, ...sent } = signed.headers;
    void _host;
    return new Headers(sent);
  };
}

export function googleSigner(keyFile: string | undefined): RequestSigner {
  const auth = new GoogleAuth({
    scopes: 'https://www.googleapis.com/auth/cloud-platform',
    ...(keyFile !== undefined && { keyFilename: keyFile }),
  });
  return async ({ headers }) => {
    const signed = new Headers(headers);
    try {
      const client = await auth.getClient();
      const own = new Headers(await client.getRequestHeaders());
      own.forEach((value, name) => signed.set(name, value));
    } catch {
      throw signedOut('Google Cloud');
    }
    if (!signed.has('authorization')) throw signedOut('Google Cloud');
    return signed;
  };
}
