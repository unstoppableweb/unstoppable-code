export const INVOCABLE_INVENTORY_CHANNELS = {
  LOAD: 'invocable-inventory:load',
  REFRESH: 'invocable-inventory:refresh',
  RESOLVE: 'invocable-inventory:resolve',
  CHANGED: 'invocable-inventory:changed',
} as const;

export type InvocableInventoryChannel =
  (typeof INVOCABLE_INVENTORY_CHANNELS)[keyof typeof INVOCABLE_INVENTORY_CHANNELS];
