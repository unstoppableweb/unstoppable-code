export const MCP_SERVER_VAULT_SLOTS_KEY = 'vaultSecretSlots';

export type McpServerVaultSlots = ReadonlySet<string> | 'every-empty-slot';

export const NO_MCP_SERVER_VAULT_SLOTS: McpServerVaultSlots = new Set<string>();

export function readMcpServerVaultSlots(file: unknown): McpServerVaultSlots {
  if (typeof file !== 'object' || file === null || Array.isArray(file))
    return NO_MCP_SERVER_VAULT_SLOTS;
  const marker: unknown = Reflect.get(file, MCP_SERVER_VAULT_SLOTS_KEY);
  if (marker === undefined) return NO_MCP_SERVER_VAULT_SLOTS;
  if (
    !Array.isArray(marker) ||
    !marker.every(
      (slot): slot is string => typeof slot === 'string' && slot.length > 0,
    )
  )
    return 'every-empty-slot';
  return new Set(marker);
}

export const MCP_SERVER_VAULT_GENERATION_KEY = 'vaultSecretGeneration';

const VAULT_GENERATION_RE = /^[A-Za-z0-9-]{1,64}$/;

export type McpServerVaultGeneration = string | undefined | null;

export function readMcpServerVaultGeneration(
  file: unknown,
): McpServerVaultGeneration {
  if (typeof file !== 'object' || file === null || Array.isArray(file))
    return undefined;
  const generation: unknown = Reflect.get(
    file,
    MCP_SERVER_VAULT_GENERATION_KEY,
  );
  if (generation === undefined) return undefined;
  return typeof generation === 'string' && VAULT_GENERATION_RE.test(generation)
    ? generation
    : null;
}

export function isMcpServerVaultSlot(
  marked: McpServerVaultSlots,
  slot: string,
): boolean {
  return marked === 'every-empty-slot' || marked.has(slot);
}

export function hasMcpServerVaultSlots(marked: McpServerVaultSlots): boolean {
  return marked === 'every-empty-slot' || marked.size > 0;
}
