import { aiGatewayActionSchema } from '../../families/settings/ai-gateway';
import { installedItemActionSchema } from '../../families/installed-items';
import Ajv from 'ajv';
import { REFERENCE_HOST_PROFILES } from '../profiles';
import { createReferenceHost } from '../reference-host';
import { loadConformanceWorld } from '../world';

const world = loadConformanceWorld();

describe('generated tool schemas', () => {
  for (const [profile, capabilities] of Object.entries(
    REFERENCE_HOST_PROFILES,
  )) {
    it(`compile as draft-07 JSON Schema (${profile})`, () => {
      // The Feed tools' schemas, derived from the protocol's Zod schemas,
      // annotate ids and times with the standard `uuid` and `date-time`
      // formats, as desktop advertises them; Ajv's strict mode only needs
      // to know their names to compile the structure.
      const ajv = new Ajv({ formats: { uuid: true, 'date-time': true } });
      const host = createReferenceHost(world, { capabilities });
      for (const definition of host.surface.toolDefinitions()) {
        expect({
          tool: definition.key,
          error: ((): string | null => {
            try {
              ajv.compile(definition.inputSchema);
              return null;
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            }
          })(),
        }).toEqual({ tool: definition.key, error: null });
      }
    });
  }
});

// The shared settings contract keeps secrets out of model-facing actions on every host.
describe('AI gateway action contract', () => {
  const scope = {
    kind: 'personal',
    expectedOrganizationId: '11111111-1111-4111-8111-111111111111',
  };
  it('refuses secret parameters, unknown fields and ambiguous discovery updates', () => {
    for (const action of [
      { type: 'settings.ai_gateway.get', scope },
      {
        type: 'settings.ai_gateway.connect',
        scope,
        baseUrl: 'https://gateway.example',
      },
      {
        type: 'settings.ai_gateway.update',
        scope,
        expectedRevision: 'absent',
        patch: { enabled: false },
      },
    ]) {
      expect(aiGatewayActionSchema.safeParse(action).success).toBe(true);
      expect(
        aiGatewayActionSchema.safeParse({
          ...action,
          apiKey: 'never-a-tool-parameter',
        }).success,
      ).toBe(false);
      expect(
        aiGatewayActionSchema.safeParse({ ...action, unknown: true }).success,
      ).toBe(false);
    }
    expect(
      aiGatewayActionSchema.safeParse({
        type: 'settings.ai_gateway.update',
        scope,
        expectedRevision: 'absent',
        patch: { models: [], addDiscovered: true },
        discoveryId: scope.expectedOrganizationId,
      }).success,
    ).toBe(false);
    expect(
      aiGatewayActionSchema.safeParse({
        type: 'settings.ai_gateway.update',
        scope,
        expectedRevision: 'absent',
        patch: { apiKey: 'never-nested-either' },
      }).success,
    ).toBe(false);
  });
});

describe('installed-item action contract', () => {
  it.each([
    {
      type: 'installed_items.set_status',
      target: { kind: 'collection', collectionId: 'collection-id' },
      status: 'available',
    },
    {
      type: 'installed_items.uninstall',
      target: { kind: 'collection', collectionId: 'collection-id' },
    },
  ])('rejects renderer revision preconditions on $type', (action) => {
    expect(installedItemActionSchema.safeParse(action).success).toBe(true);
    expect(
      installedItemActionSchema.safeParse({
        ...action,
        expectedWorkspaceRevision: 1,
      }).success,
    ).toBe(false);
  });
});
