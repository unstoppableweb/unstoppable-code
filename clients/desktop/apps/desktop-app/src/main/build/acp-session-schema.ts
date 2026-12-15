import type { TransformResult } from 'rollup';
import type { Plugin } from 'vite';

const schemaImport = '@agentclientprotocol/sdk/schema/schema.json';
const sessionQuery = '?acp-session-notification';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The stream only asks Ajv to validate SessionNotification. Keep its complete
// reference graph, including recursive definitions, without the SDK's prose.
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
        // Literal data and property schemas named "description" must survive.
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
  return {
    name: 'canopy:acp-session-schema',
    enforce: 'pre',
    async resolveId(source, importer): Promise<string | null> {
      if (
        source !== schemaImport ||
        !importer?.endsWith('/acp/session-update-validation.ts')
      )
        return null;
      const result = await this.resolve(source, importer, { skipSelf: true });
      if (!result) throw new Error('Cannot resolve ACP schema');
      return result.id + sessionQuery;
    },
    transform(code, id): TransformResult {
      if (!id.endsWith(sessionQuery)) return null;
      return { code: sessionSchema(code), map: null };
    },
  };
}
