import {
  MAX_PRODUCT_ACTIVITY_ORGANIZATION_ID_LENGTH,
  PRODUCT_ACTIVITY_TURN_KEY_PATTERN,
  type ProductActivityTurnRequest,
} from '@canopy/protocol/product-activity';

export type ProductActivityTurnParseResult =
  | { readonly ok: true; readonly value: ProductActivityTurnRequest }
  | { readonly ok: false; readonly error: string };

function failure(error: string): ProductActivityTurnParseResult {
  return { ok: false, error };
}

export function parseProductActivityTurnRequest(
  text: string,
): ProductActivityTurnParseResult {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return failure('Invalid JSON');
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return failure('Request body must be an object');
  }
  if (
    !('turnKey' in body) ||
    typeof body.turnKey !== 'string' ||
    !PRODUCT_ACTIVITY_TURN_KEY_PATTERN.test(body.turnKey)
  ) {
    return failure('turnKey must be 64 lowercase hexadecimal characters');
  }

  if (!('organizationExternalId' in body)) {
    return { ok: true, value: { turnKey: body.turnKey } };
  }
  const organizationExternalId = body.organizationExternalId;
  if (
    typeof organizationExternalId !== 'string' ||
    organizationExternalId.trim().length === 0 ||
    organizationExternalId.length > MAX_PRODUCT_ACTIVITY_ORGANIZATION_ID_LENGTH
  ) {
    return failure('organizationExternalId is invalid');
  }

  return {
    ok: true,
    value: { turnKey: body.turnKey, organizationExternalId },
  };
}
