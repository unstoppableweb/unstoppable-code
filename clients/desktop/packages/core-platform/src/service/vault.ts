import {
  SERVICE_KEY_FILE_BACKEND,
  type ServiceVaultSelection,
  type ServiceVaultSelectionReader,
  type ServiceVaultSelector,
} from '@canopy/core-runtime/node/service/vault';
import { createPlatformEndpointServices } from '../endpoints';
import {
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '../platform-services';
import {
  readSecretProtectionSelection,
  writeSecretProtectionSelection,
} from '../secret-protection/selection';
import { serverSecretProtectionFactory } from '../secret-protection/server';

function secureFiles(): ReturnType<typeof hostPlatformServices>['secureFiles'] {
  return hostPlatformServices(
    createPlatformEndpointServices(hostPlatformOperatingSystem()),
  ).secureFiles;
}

export function createServiceVaultSelectionReader(): ServiceVaultSelectionReader {
  return ({ os, secureDataRoot }) =>
    readSecretProtectionSelection({
      os,
      secureDataRoot,
      secureFiles: secureFiles(),
    }).catch((): ServiceVaultSelection => ({ kind: 'unread' }));
}

export function createServiceVaultSelector(): ServiceVaultSelector {
  return {
    supportsKeyFile: (os) =>
      serverSecretProtectionFactory(os, SERVICE_KEY_FILE_BACKEND) !== undefined,
    selectKeyFile: ({ os, secureDataRoot }) =>
      writeSecretProtectionSelection({
        os,
        secureDataRoot,
        secureFiles: secureFiles(),
        choice: SERVICE_KEY_FILE_BACKEND,
      }),
  };
}
