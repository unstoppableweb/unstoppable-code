import { deserialize, serialize } from 'node:v8';
import rootPackage from '../../../../package.json';

// jsdom omits structuredClone even though supported browsers provide it.
// Recovery snapshots need a detached copy, including undefined fields, so use
// V8 serialization rather than JSON. Keep Node's native implementation intact.
if (typeof globalThis.structuredClone === 'undefined') {
  globalThis.structuredClone = (value) => deserialize(serialize(value));
}

process.env.DATABASE_URL ??=
  'postgresql://test:test@localhost:5432/canopy_test';

// `next.config.ts` inlines the product version for the browser bundle; tests
// read it from the same source.
process.env.NEXT_PUBLIC_CANOPY_VERSION ??= rootPackage.version;

// jsdom implements no layout, so `Element.prototype.scrollIntoView` is absent
// while every real browser provides it. Components that reveal a row (the
// shared sidebar scrolls the selected worktree into view) would otherwise throw
// here for a reason that cannot occur in production. The Electron specs stub it
// the same way.
// Guarded on `Element` because this setup file also runs for node-environment
// suites, which have no DOM globals at all.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView(): void {};
}

// jsdom does not install `TextEncoder`/`TextDecoder` as globals, while every
// browser this app ships to has had both since 2018. Without them the consent
// cookie's byte-length bound (`lib/cookie-consent/preferences.ts`) throws on
// every parse, which the fail-closed callers read as "undecided" — so a
// component suite would deny consent it was explicitly granted, for a reason
// that cannot occur in production.
if (typeof globalThis.TextEncoder === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { TextEncoder, TextDecoder } = require('node:util');
  Object.assign(globalThis, { TextEncoder, TextDecoder });
}
