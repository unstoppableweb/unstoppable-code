import type { LinuxColdPathIdentity } from './linux-mounts';

export interface NativeColdProcess {
  readonly pid: number;
  readonly scope:
    | 'same-user'
    | 'foreign'
    | 'linux-user-manager'
    | 'linux-root-principal'
    | 'exited'
    | 'post-t';
  readonly parentPid: number | null;
  readonly startIdentity: string | null;
  readonly executable: string | null;
  readonly executableDirectoryEntries?: readonly string[];
  readonly linuxMountInfo?: string;
  readonly linuxMappingCandidates?: readonly LinuxColdPathIdentity[];
  readonly linuxPrivateMountUse?: {
    readonly roots: readonly string[];
    readonly affected: boolean;
  };
  readonly linuxExecutableRoot?: string;
  readonly comm?: string;
  readonly windowsUnlinkedFiles?: readonly {
    readonly volumeSerial: string;
    readonly fileId: string;
  }[];
  readonly windowsDeletedMappings?: readonly string[];
  readonly paths: readonly string[];
}
