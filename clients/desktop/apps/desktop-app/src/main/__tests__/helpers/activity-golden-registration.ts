import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { registerActivityPanelHandlers } from '../../ipc/activity-panel';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import type { DaemonGitRoute } from '../../canopy-runtime/daemon-git-route';

const desktopCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [
    'worker.filesystem.read',
    'core.workspace.read',
    'core.chat.read',
    'core.chat.write',
    'core.worktree.read',
  ],
};
const remoteCaller: CanopyCallerDescriptor = {
  ...desktopCaller,
  principalId: 'remote-device:device-01',
};

export function registerActivityGoldenHandlers(
  daemonGitRoute?: DaemonGitRoute,
): {
  shutdown(this: void): Promise<void>;
  runtime: ReturnType<typeof createDesktopRuntime>;
} {
  const runtime = createDesktopRuntime();
  registerActivityPanelHandlers(() => null, {
    dispatcher: runtime,
    resolveCaller: (event): CanopyCallerDescriptor => {
      if (Reflect.get(event, 'remoteDeviceId') === undefined)
        return desktopCaller;
      const sender: unknown = Reflect.get(event, 'sender');
      const named: unknown = Reflect.get(event, 'remoteBridgeId');
      const id: unknown =
        typeof named === 'number'
          ? named
          : sender !== null && typeof sender === 'object'
            ? Reflect.get(sender, 'id')
            : undefined;
      return Reflect.get(event, 'remoteBridge') === true &&
        typeof id === 'number'
        ? { ...remoteCaller, clientInstanceId: `remote-bridge:${String(id)}` }
        : remoteCaller;
    },
    ...(daemonGitRoute && {
      daemonGitRoute: (): DaemonGitRoute => daemonGitRoute,
    }),
  });
  return { shutdown: () => runtime.shutdown(), runtime };
}
