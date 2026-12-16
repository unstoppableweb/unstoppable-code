import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  McpRemovalEvidenceError,
  type McpRemovalLeaf,
} from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import { isAbsentError } from './config-repository-format';
import type { McpRemovalSourceReader } from './config-repository';
import { validateMcpRemovalId } from './config-removal-policy';

/**
 * Read-only leaf identity of a live server definition, which ordinary
 * removal compares before and after its unlink. Electron main no longer
 * writes removal evidence: core-daemon owns forced removal (CAN-10223).
 */
export function createMcpRemovalSourceReader(
  serverPath: (serverId: string) => string,
): McpRemovalSourceReader {
  return {
    source: async (serverId): Promise<McpRemovalLeaf> => {
      validateMcpRemovalId(serverId);
      const path = serverPath(serverId);
      try {
        if (!(await lstat(dirname(path))).isDirectory())
          throw new McpRemovalEvidenceError('unexpected_leaf');
      } catch (error) {
        if (error instanceof McpRemovalEvidenceError) throw error;
        if (!isAbsentError(error))
          throw new McpRemovalEvidenceError('leaf_unreadable');
        return { kind: 'absent' };
      }
      try {
        const stat = await lstat(path, { bigint: true });
        if (!stat.isFile() || stat.nlink !== BigInt(1))
          return { kind: 'unexpected' };
        return {
          kind: 'file',
          identity: {
            device: String(stat.dev),
            inode: String(stat.ino),
            birth: String(stat.birthtimeNs),
            modified: String(stat.mtimeNs),
            size: String(stat.size),
          },
        };
      } catch (error) {
        if (isAbsentError(error)) return { kind: 'absent' };
        throw new McpRemovalEvidenceError('leaf_unreadable');
      }
    },
  };
}
