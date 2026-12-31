export const PRODUCT_ACTIVITY_TURNS_PATH = '/api/v1/product-activity/turns';

export interface ProductActivityTurnRequest {
  readonly turnKey: string;
  readonly organizationExternalId?: string;
}

export const PRODUCT_ACTIVITY_TURN_KEY_PATTERN = /^[0-9a-f]{64}$/;

export const MAX_PRODUCT_ACTIVITY_ORGANIZATION_ID_LENGTH = 128;
