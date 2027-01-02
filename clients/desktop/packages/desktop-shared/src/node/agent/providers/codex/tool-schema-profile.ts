import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import type { AiGatewayToolSchemaProfile } from '@canopy/protocol/ai-gateway-models';
import { flattenToolJsonSchema } from '@canopy/protocol/tool-schemas';

export function applyToolSchemaProfile(
  schema: JsonValue,
  profile: AiGatewayToolSchemaProfile,
): JsonValue {
  return profile === 'flat' ? flattenToolJsonSchema(schema) : schema;
}
