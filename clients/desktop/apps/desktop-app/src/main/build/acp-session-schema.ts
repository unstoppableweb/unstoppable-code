import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import type { TransformResult } from 'rollup';
import type { Plugin } from 'vite';
import {
  deferClaudeSdkImports,
  lazyClaudeSdkId,
  lazyClaudeSdkSource,
  resolveLazyClaudeSdk,
} from './lazy-claude-sdk';

const schemaImport = '@agentclientprotocol/sdk/schema/v1/schema.unstable.json';
const sessionQuery = '?acp-session-notification';
const sdkRequire = "require('@agentclientprotocol/sdk/unstable')";
const sdkLoader = 'packages/desktop-shared/src/node/acp/sdk.ts';
const sdkEntry = 'packages/desktop-shared/src/node/acp/sdk-entry.ts';
const sdkFile = 'acp-sdk.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sessionSchema(source: string): string {
  const schema: unknown = JSON.parse(source);
  if (!isRecord(schema) || !isRecord(schema.$defs)) {
    throw new Error('Expected ACP schema definitions');
  }
  const definitions = schema.$defs;
  const selected = new Map<string, unknown>();

  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'const' || key === 'enum') continue;
        if (key === 'properties' && isRecord(child)) {
          Object.values(child).forEach(visit);
        } else if (key === 'description' && typeof child === 'string') {
          delete value[key];
        } else if (key === '$ref' && typeof child === 'string') {
          const match = /^#\/\$defs\/([\w-]+)$/.exec(child);
          if (!match) throw new Error(`Unsupported ACP reference: ${child}`);
          include(match[1]);
        } else visit(child);
      }
    }
  }

  function include(name: string): void {
    if (selected.has(name)) return;
    if (!Object.prototype.hasOwnProperty.call(definitions, name)) {
      throw new Error(`Missing ACP definition: ${name}`);
    }
    selected.set(name, definitions[name]);
    visit(definitions[name]);
  }

  include('SessionNotification');
  return JSON.stringify({
    $schema: schema.$schema,
    $defs: Object.fromEntries(selected),
  });
}

export function acpSessionSchemaPlugin(): Plugin {
  let repoRoot: string | undefined;
  return {
    name: 'canopy:acp-session-schema',
    enforce: 'pre',
    async resolveId(source, importer): Promise<string | null> {
      if (
        source !== schemaImport ||
        !importer?.endsWith('/acp/session-update-validation.ts')
      )
        return resolveLazyClaudeSdk(source);
      const result = await this.resolve(source, importer, { skipSelf: true });
      if (!result) throw new Error('Cannot resolve ACP schema');
      return result.id + sessionQuery;
    },
    load(id): string | null {
      return id === lazyClaudeSdkId ? lazyClaudeSdkSource : null;
    },
    transform(code, id): TransformResult {
      if (id.endsWith(`/${sdkLoader}`)) {
        if (!code.includes(sdkRequire))
          throw new Error('Expected the ACP SDK loader to require the SDK');
        repoRoot = resolve(id.slice(0, -sdkLoader.length));
        return {
          code: code.replace(sdkRequire, `require('./${sdkFile}')`),
          map: null,
        };
      }
      if (id.endsWith(sessionQuery))
        return { code: sessionSchema(code), map: null };
      const deferred = deferClaudeSdkImports(code, id);
      return deferred === null ? null : { code: deferred, map: null };
    },
    async writeBundle(options): Promise<void> {
      if (!repoRoot) return;
      if (!options.dir) throw new Error('Expected a main output directory');
      await build({
        absWorkingDir: repoRoot,
        entryPoints: [sdkEntry],
        outfile: join(options.dir, sdkFile),
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        minify: true,
        logLevel: 'warning',
        external: ['zod', 'zod/*'],
      });
    },
  };
}
