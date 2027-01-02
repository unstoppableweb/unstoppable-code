const sdk = '@anthropic-ai/claude-agent-sdk';
const lazySdk = 'canopy:lazy-claude-sdk';
const valueImport =
  /(\bimport\s+\{[^}]*\}\s+from\s+)'@anthropic-ai\/claude-agent-sdk'/g;

export const lazyClaudeSdkId = `\0${lazySdk}`;

export const lazyClaudeSdkSource = `
let loaded;
function load() {
  if (loaded) return loaded;
  let sdk;
  try {
    sdk = require('${sdk}');
  } catch (cause) {
    throw new Error('The Claude SDK did not load', { cause });
  }
  if (['createSdkMcpServer', 'query', 'tool'].some((name) => typeof sdk?.[name] !== 'function'))
    throw new Error('The Claude SDK did not load');
  loaded = sdk;
  return sdk;
}
export function createSdkMcpServer(...input) {
  return load().createSdkMcpServer(...input);
}
export function query(...input) {
  return load().query(...input);
}
export function tool(...input) {
  return load().tool(...input);
}
`;

export function resolveLazyClaudeSdk(source: string): string | null {
  return source === lazySdk ? lazyClaudeSdkId : null;
}

export function deferClaudeSdkImports(code: string, id: string): string | null {
  if (id.includes('/node_modules/') || !code.includes(sdk)) return null;
  const deferred = code.replace(valueImport, `$1'${lazySdk}'`);
  return deferred === code ? null : deferred;
}
