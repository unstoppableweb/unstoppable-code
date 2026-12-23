// Host-only migration composition; never a remote-control or interface port.
export * from './migration-admission';
export * from './migration-evidence';
export * from './migration-platform';
export * from './migration-ports';
export * from './migration-protocol';
export * from './migration-sessions';
export * from './migration-module';
// The device key's copy-slot ports; its in-process reader stays internal.
export {
  createRemoteControlDeviceKeyPorts,
  deriveRemoteControlDeviceId,
} from './remote-control-device-key';
export * from './remote-control-device-id-record';
export {
  createRemoteControlDeviceKeyMirrorFamily,
  type RemoteControlDeviceKeyMirrorEpoch,
} from './remote-control-device-key-mirror';
export * from './workflow-vault-keys';
export * from './daemon-vault';
export * from './families';
export * from './paths';
export * from './vault-module';
export * from './github-credential-authority';
export * from './github-credential-fence-store';
export * from './legacy-pat-generation';
export * from './legacy-credential-deletion';
export * from './credential-module';
export * from './execution-read-module';
export * from './family-seed-module';
export * from './execution-secret-reader';
export * from './user-environment-document';
export * from './user-environment-copy';
export * from './mcp-server-secrets-document';
export * from './mcp-server-secrets-store';
export * from './model-gateway-document';
export * from './local-model-gateway-document';
export * from './model-gateway-custody';
export * from './model-gateway-family';

export * from './migration-windows-verifier';
export * from './migration-linux-verifier';
export * from './copilot-grant-contracts';
export * from './copilot-grant-authority';
export * from './copilot-legacy-source';

export * from './copilot-import';
export * from './copilot-sealed-import';
export * from './copilot-sealed-import-module';
export * from './copilot-handoff-bridge';
export * from './copilot-handoff-core';
export * from './copilot-selection-receipt';
export type {
  CopilotPilotInitialization,
  CopilotPilotState,
} from './repository/copilot-pilot-state';

export {
  createCopilotMigrationUse,
  type CopilotUseCompletion,
} from './copilot-use';
