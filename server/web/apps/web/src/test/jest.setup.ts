import { deserialize, serialize } from 'node:v8';
import rootPackage from '../../../../package.json';

if (typeof globalThis.structuredClone === 'undefined') {
  globalThis.structuredClone = (value) => deserialize(serialize(value));
}

process.env.DATABASE_URL ??=
  'postgresql://test:test@localhost:5432/canopy_test';

process.env.NEXT_PUBLIC_CANOPY_VERSION ??= rootPackage.version;

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView(): void {};
}

if (typeof globalThis.TextEncoder === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { TextEncoder, TextDecoder } = require('node:util');
  Object.assign(globalThis, { TextEncoder, TextDecoder });
}
