import type { AgentActionBrand } from '../brand';
import type { AgentJsonSchema } from '../tools/definition';
import { composeDispatchActionJsonSchema } from '../tools/dispatch-action';
import type { AgentActionHostCapabilities } from './capabilities';
import type { AgentActionFamilyJsonSchemaSource } from './family';

export interface AgentActionFamilyDispatchSchema {
  readonly types: readonly string[];
  readonly jsonEnumOrder?: readonly string[];
  readonly dispatchJsonSchema?: AgentActionFamilyJsonSchemaSource;
  readonly targetFields?: readonly string[];
}

export function agentActionDispatchJsonSchema(
  brand: AgentActionBrand,
  families: readonly AgentActionFamilyDispatchSchema[],
  actionTypes: readonly string[],
  capabilities?: AgentActionHostCapabilities,
): AgentJsonSchema {
  return composeDispatchActionJsonSchema(
    brand,
    families.map((family) => {
      const schema =
        typeof family.dispatchJsonSchema === 'function'
          ? family.dispatchJsonSchema(capabilities)
          : family.dispatchJsonSchema;
      return {
        actionTypes: (family.jsonEnumOrder ?? family.types).filter((type) =>
          actionTypes.includes(type),
        ),
        ...(schema?.properties ? { properties: schema.properties } : {}),
        ...(schema?.allOf ? { allOf: schema.allOf } : {}),
        ...(family.targetFields ? { targetFields: family.targetFields } : {}),
      };
    }),
  );
}
