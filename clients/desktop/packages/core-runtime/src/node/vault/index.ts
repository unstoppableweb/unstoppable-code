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
  REMOTE_CONTROL_DEVICE_KEY_SLOT,
} from './remote-control-device-key';
export * from './remote-control-device-id-record';
export * from './daemon-vault';
export * from './paths';
export * from './vault-module';
export * from './github-credential-authority';
export * from './github-credential-fence-store';
export * from './legacy-pat-generation';
export * from './credential-module';

export * from './migration-windows-verifier';
export * from './migration-linux-verifier';
export * from './copilot-grant-contracts';
export * from './copilot-grant-authority';
export * from './copilot-legacy-source';

export * from './copilot-import';
export * from './copilot-handoff-bridge';
export * from './copilot-handoff-core';

export {
  createCopilotMigrationUse,
  type CopilotUseCompletion,
} from './copilot-use';
