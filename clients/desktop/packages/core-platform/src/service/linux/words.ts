import { join } from 'node:path';
import type {
  ServiceRef,
  ServiceState,
  ServiceStartup,
  ServiceWords,
} from '@canopy/core-runtime/node/service/backend';
import { SERVICE_RESTART_SEC } from './unit-file';

export type ServiceLingerState = 'on' | 'off' | 'unknown';

function lingerHint(user: string): string {
  return `Run sudo loginctl enable-linger ${user} once to start it at boot, before anyone logs in.`;
}

function installLingerLines(state: ServiceLingerState, user: string): string[] {
  if (state === 'on') return ['Starts at boot: yes (linger is on)'];
  return state === 'off'
    ? ['Starts at boot: no (linger is off)', lingerHint(user)]
    : ["Starts at boot: unknown (couldn't read linger)", lingerHint(user)];
}

function statusLingerLines(
  service: ServiceState | null,
  state: ServiceLingerState,
  user: string,
): string[] {
  const linger = `Linger: ${state === 'unknown' ? "unknown (couldn't read it)" : state}`;
  if (service?.enabled !== true) return [linger];
  if (state === 'on') return [linger, 'Starts at boot: yes'];
  return [
    linger,
    `Starts at boot: ${state === 'off' ? 'no' : 'unknown'}`,
    lingerHint(user),
  ];
}

export function lingerStartup(
  linger: ServiceLingerState,
  user: string,
): ServiceStartup {
  return {
    installLines: installLingerLines(linger, user),
    statusLines: (service) => statusLingerLines(service, linger, user),
    native: { linger },
  };
}

function unitFile(ref: ServiceRef): string {
  return ref.folder === null ? ref.name : join(ref.folder, ref.name);
}

export const LINUX_SERVICE_WORDS: ServiceWords = {
  archive: 'Linux CLI archive',
  definition: 'unit',
  log: 'service journal',
  retrySeconds: SERVICE_RESTART_SEC,
  credentials: {
    defaultStore: 'Secret Service (the default)',
    chosenStore: 'Secret Service (chosen)',
    setUpWithoutKeyFile:
      "Couldn't keep credentials in a key file: this data folder already has stored credentials that were set up without one, and a key file can't open them, so the choice wasn't saved. The background service is installed and running, but it can't use those credentials. They work only from a daemon in a login session that can reach a Secret Service.",
    storeOutOfReach:
      "These stored credentials were set up without a key file. The service can't reach a Secret Service, so only a daemon in a login session that can reach one can use them.",
    noStore: (cliName) =>
      `No Secret Service is reachable, so stored credentials can't be used. Run ${cliName} service install --vault-key-file to keep them in a key file in the data folder.`,
    otherChoice: (file) =>
      `Couldn't keep credentials in a key file: ${file} already chooses a Secret Service, and a saved choice is never replaced, so nothing was changed. The service can't reach a Secret Service, so only a daemon outside it can use those credentials.`,
  },
  logCommand: ({ name }) => `journalctl --user -u ${name}`,
  restartCommand: ({ name }) => `systemctl --user restart ${name}`,
  unreachable: (detail) =>
    `Couldn't reach your user service manager${detail ? ` (${detail})` : ''}. Log in as this user, over SSH for example, then try again.`,
  unowned: (ref) =>
    `${unitFile(ref)} exists but service install didn't write it, so it was left alone. Move it away, then try again.`,
  droppedSettings: (ref, settings) =>
    `The service's unit file has settings the update would drop: ${settings.join(', ')}. Move them out of ${unitFile(ref)} into a drop-in (systemctl --user edit ${ref.name}), which updates keep, then try again.`,
  stopped: ({ label }) => `Stopped ${label}; it no longer starts at boot`,
};
