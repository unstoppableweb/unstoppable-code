const { createTransformer: createSwcTransformer } = require('@swc/jest');

const EXPORT_GETTER = /enumerable: true,(\s+get:)/g;
const WILDCARD_COPY = 'newObj[key] = obj[key];';
const WILDCARD_LIVE =
  'Object.defineProperty(newObj, key, { enumerable: true, configurable: true, get: ((k) => () => obj[k])(key) });';
const matchTsJestInterop = (result) => ({
  ...result,
  code: result.code
    .replace(EXPORT_GETTER, 'enumerable: true, configurable: true,$1')
    .replace(WILDCARD_COPY, WILDCARD_LIVE),
});

function createTransformer(options) {
  const swc = createSwcTransformer(options);
  return {
    ...swc,
    process: (...args) => matchTsJestInterop(swc.process(...args)),
    processAsync: async (...args) =>
      matchTsJestInterop(await swc.processAsync(...args)),
    getCacheKey: (...args) =>
      `${swc.getCacheKey(...args)}:configurable-exports-v2`,
  };
}

const swcOptions = (parser) => ({
  swcrc: false,
  jsc: {
    parser,
    target: 'es2022',
    transform: {
      react: { runtime: 'automatic' },
      useDefineForClassFields: false,
    },
  },
});

const transform = {
  '^.+\\.ts$': [__filename, swcOptions({ syntax: 'typescript', tsx: false })],
  '^.+\\.tsx$': [__filename, swcOptions({ syntax: 'typescript', tsx: true })],
  '^.+\\.jsx?$': [__filename, swcOptions({ syntax: 'ecmascript', jsx: true })],
};

module.exports = { createTransformer, transform };
