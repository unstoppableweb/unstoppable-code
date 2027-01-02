import { AcpClientError } from './errors';
import type * as acpSdk from './sdk-entry';

type AcpSdk = typeof acpSdk;

let loaded: AcpSdk | undefined;

function isAcpSdk(value: unknown): value is AcpSdk {
  if (typeof value !== 'object' || value === null) return false;
  return (
    ['client', 'ndJsonStream'].every(
      (name) => typeof Reflect.get(value, name) === 'function',
    ) &&
    ['AGENT_METHODS', 'PROTOCOL_METHODS'].every((name) => {
      const member: unknown = Reflect.get(value, name);
      return typeof member === 'object' && member !== null;
    })
  );
}

export function loadAcpSdk(): AcpSdk {
  if (loaded) return loaded;
  let sdk: unknown;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sdk = require('@agentclientprotocol/sdk/unstable');
  } catch (error) {
    throw new AcpClientError('protocol', 'The ACP SDK did not load', {
      runtimeCause: error,
    });
  }
  if (!isAcpSdk(sdk))
    throw new AcpClientError('protocol', 'The ACP SDK did not load');
  loaded = sdk;
  return sdk;
}
