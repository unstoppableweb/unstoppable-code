import { EventEmitter } from 'node:events';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';

export class FakeSender extends EventEmitter {
  private destroyed = false;
  public constructor(public readonly id: number) {
    super();
  }
  public isDestroyed(): boolean {
    return this.destroyed;
  }
  public destroy(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

const caller = (
  principalId: string,
  clientInstanceId: string,
): CanopyCallerDescriptor => ({
  principalId,
  clientInstanceId,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['worker.filesystem.read', 'core.workspace.read'],
});
export const localCaller = ({ id }: { id: number }): CanopyCallerDescriptor =>
  caller('local-desktop-user', `electron-web-contents:${id}`);
export const bridgeCaller = (
  { id }: { id: number },
  deviceId: string,
): CanopyCallerDescriptor =>
  caller(`remote-device:${deviceId}`, `remote-bridge:${id}`);
