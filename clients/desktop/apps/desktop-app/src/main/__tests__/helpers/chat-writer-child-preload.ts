import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const MOCK = new URL('../../../__tests__/electronMock.ts', import.meta.url)
  .href;
const REAL_ELECTRON =
  /[\\/]node_modules[\\/]electron[\\/](?:index|install|cli)\.js$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: MOCK, shortCircuit: true };
    const resolved = nextResolve(specifier, context);
    if (
      resolved.url.startsWith('file:') &&
      REAL_ELECTRON.test(fileURLToPath(resolved.url))
    )
      throw new Error(
        `The child chat writer refuses the real electron package (${specifier}).`,
      );
    return resolved;
  },
});
