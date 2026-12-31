import { ManagedRuntimeInstaller as SharedManagedRuntimeInstaller } from '@canopy/desktop-shared/node/managed-runtime/installer';
import { allowsAutomaticCall } from '../local-only/policy';

export type {
  ManagedRuntimeArtifact,
  ManagedRuntimeArchiveFormat,
  ManagedRuntimeSource,
} from '@canopy/desktop-shared/node/managed-runtime/installer';

type SharedOptions = ConstructorParameters<
  typeof SharedManagedRuntimeInstaller
>[0];

export class ManagedRuntimeInstaller extends SharedManagedRuntimeInstaller {
  constructor(options: Omit<SharedOptions, 'allowDownload'>) {
    super({
      ...options,
      allowDownload: (): boolean => allowsAutomaticCall('runtime.npm-download'),
    });
  }
}
