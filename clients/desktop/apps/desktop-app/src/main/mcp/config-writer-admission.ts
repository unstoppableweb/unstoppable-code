import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
  type StorageWriterPrincipal,
} from '@canopy/core-runtime/storage';

/**
 * Config/index ownership stays legacy; these are current-writer assertions.
 * Main asserts only the rows it still writes: core-daemon is the sole writer
 * of removal evidence (CAN-10223), so a main write never names that row.
 */
export function assertMcpConfigAdmission(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  principal: StorageWriterPrincipal = 'electron_main',
): void {
  for (const namespace of ['mcp_server_configs', 'mcp_servers_index'])
    assertAdmittedWriter(
      namespace,
      principal,
      'main/mcp/config-repository',
      rows,
    );
}
