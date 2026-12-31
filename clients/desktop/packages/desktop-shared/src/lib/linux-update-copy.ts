import type { DesktopBrandRuntime } from '@canopy/protocol/brand';

export const INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX =
  'linux-installed-update:';
/** CAN-8474: discard cached credentials, then run without refreshing them. */
export function protectedSudo(command: string): string {
  return `sudo -k && sudo -k ${command}`;
}

export const PACMAN_UPDATE_COMMAND = protectedSudo('pacman -Syu');

export function linuxUpdateCopy(
  brand: Pick<DesktopBrandRuntime, 'displayName'> &
    Partial<Pick<DesktopBrandRuntime, 'id' | 'cliName'>>,
  flavor?: string,
): {
  pacman: {
    command: string;
    introduction: string;
    packages: string;
    alternativesIntroduction: string;
    pamacTitle: string;
    pamacDescription: string;
    pamacAction: string;
    pamacUnavailable: string;
    pamacPassword: string;
    terminalTitle: string;
    terminalDescription: string;
    terminalPassword: string;
    channel: {
      repositoryIntroduction: (channel: string) => string;
      backToStableIntroduction: string;
      downgradeWarning: string;
      reason: { internal: string; rc: string };
      switchCommand: (channel: string) => string;
      downgradeCommand: string;
    } | null;
    keyring: { missing: string; command: string; trustHint: string };
    staleLock: { message: (since: string) => string; link: string };
  } | null;
  apt: {
    command: string;
    introduction: string;
    alternativesIntroduction: string;
    softwareUpdaterTitle: string;
    softwareUpdaterDescription: string;
    alternativeSeparator: string;
    terminalTitle: string;
    terminalDescription: string;
  } | null;
  downloadLabel: string;
  downloadTooltip: string;
  manual: string;
  unsupported: string;
  unavailable: string;
  authentication: string;
  verification: string;
  administratorAccess: string;
  packageManager: string;
  packageManagerVersion: string;
  relaunchBlockedByEdits: string;
  relaunchFirst: string;
  relaunchWaitForPackage: string;
  relaunchWaitForTerminal: string;
  softwareUpdater: string;
  openInTerminal: string;
  openInTerminalUnavailable: string;
  terminalTitle: string;
  installed: {
    notificationTitle: string;
    notificationBody: string;
    label: string;
    title: string;
    status: (version: string) => string;
    relaunchNow: string;
    relaunchWhenIdle: string;
    queued: string;
  };
} {
  // Keep this browser-safe policy aligned with the public APT build contract.
  // Missing brand identity/flavor retains the original manual-download API.
  const apt =
    brand.id === 'unstoppable-code' && flavor === 'stable' && brand.cliName
      ? {
          // CAN-8474: clear this terminal's sudo record and keep each call from saving one; paired computers can type here.
          command: `sudo -k && sudo -k apt update && sudo -k apt install --only-upgrade ${brand.cliName}-desktop`,
          introduction: `Update ${brand.displayName} with APT. Run in your terminal:`,
          alternativesIntroduction: `Update ${brand.displayName} in one of these ways:`,
          softwareUpdaterTitle: 'Software Updater',
          softwareUpdaterDescription:
            'Installs it with your other Ubuntu updates.',
          alternativeSeparator: 'or',
          terminalTitle: 'Terminal',
          terminalDescription: `Updates only ${brand.displayName}. Run:`,
        }
      : null;
  return {
    apt,
    pacman:
      brand.id === 'unstoppable-code' && brand.cliName
        ? {
            command: PACMAN_UPDATE_COMMAND,
            // Arch requires full-system upgrades; a package-only update is unsafe.
            introduction: `Update ${brand.displayName} with the rest of your system. Arch Linux doesn't support updating one package alone. Run in your terminal:`,
            packages: `This updates ${brand.cliName}-desktop and ${brand.cliName}-keyring with your other packages.`,
            alternativesIntroduction: `Update ${brand.displayName} in one of these ways:`,
            pamacTitle: 'Pamac',
            pamacDescription: 'Installs it with your other updates.',
            pamacAction: 'Open Pamac',
            pamacUnavailable:
              "Couldn't open Pamac. Use the terminal or copy the command.",
            pamacPassword:
              'Pamac may ask for your password; the app itself never does.',
            terminalTitle: 'Terminal',
            terminalDescription:
              "Updates the whole system. Arch Linux doesn't support updating one package alone. Run:",
            terminalPassword:
              "Press Enter, then enter your password at the sudo prompt if asked. The app doesn't ask for your password.",
            channel:
              flavor === 'internal' || flavor === 'rc'
                ? {
                    repositoryIntroduction: (channel: string): string =>
                      `This build is from the ${channel} repository:`,
                    backToStableIntroduction:
                      'To go back to stable, point the repository at stable, then update with -Syuu:',
                    downgradeWarning:
                      '-Syuu also downgrades any other package that is newer than its repository version. Read the list pacman shows before you confirm.',
                    reason: {
                      internal:
                        'Internal versions are numbered above every stable version.',
                      rc: 'You need -Syuu when this release candidate is newer than the latest stable release.',
                    },
                    switchCommand: (channel: string): string =>
                      protectedSudo(
                        `sed -i 's#/arch/${brand.cliName}/${channel}/#/arch/${brand.cliName}/stable/#' /etc/pacman.conf`,
                      ),
                    downgradeCommand: protectedSudo('pacman -Syuu'),
                  }
                : null,
            keyring: {
              missing: `The ${brand.cliName}-keyring package or its files are missing, so pacman can't check new signing keys. Run:`,
              command: protectedSudo(`pacman -Syu ${brand.cliName}-keyring`),
              trustHint:
                'If pacman reports an unknown or untrusted signature, trust the signing key again as described in Install on Arch Linux.',
            },
            staleLock: {
              message: (since: string): string =>
                `pacman's database has been locked since ${since}. If you aren't updating with pacman or Pamac, follow "Database lock left behind" in Install on Arch Linux before doing anything else.`,
              link: 'Install on Arch Linux',
            },
          }
        : null,
    downloadLabel: apt ? 'Reinstall Linux package' : 'Download Linux update',
    // Sidebar tooltip only; manual-download verification belongs in Settings.
    downloadTooltip: 'Opens the official release site',
    manual: apt
      ? `${apt.introduction} ${apt.command}.`
      : `Linux updates must be installed manually. Download ${brand.displayName} from the official site and verify its published checksum before installing with your package manager.`,
    unsupported: `Linux update checks need ${brand.displayName} installed from its official .deb package (x64 or arm64) or pacman package (x64). Other installs and architectures are not supported.`,
    unavailable: `${brand.displayName} Linux updates are unavailable. Check your connection and try again. A verified .deb release for this architecture may not be published for this channel yet.`,
    // GitHub is on the Git page in every layout.
    authentication: `Connect GitHub in Settings → Git to check internal or RC Linux releases of ${brand.displayName}.`,
    verification: apt
      ? 'For the reinstall fallback, download the official Linux .deb matching your installed architecture. Verify its published checksum before installing with your package manager. The app never installs updates or requests administrator access.'
      : 'Download the Linux .deb matching your installed architecture from the official site. Verify its published checksum before installing with your package manager. The app never installs updates or requests administrator access.',
    administratorAccess:
      'The app never installs updates or requests administrator access.',
    packageManager: 'Update with your package manager:',
    packageManagerVersion:
      'Your package manager installs the newest published version. Specific versions are not available here.',
    relaunchBlockedByEdits:
      'Save or discard your workflow edits, then relaunch.',
    relaunchFirst: 'Relaunch to finish the installed update first.',
    // Package settlement can lag terminal completion, including external updates.
    relaunchWaitForPackage:
      'Wait for the package update to finish, then relaunch.',
    relaunchWaitForTerminal:
      'Wait for the update in the terminal to finish, or close that terminal, then relaunch.',
    softwareUpdater: 'Open Software Updater',
    openInTerminal: 'Open in terminal',
    openInTerminalUnavailable:
      'Open a local project to use the built-in terminal, or copy the command.',
    terminalTitle: `Update ${brand.displayName}`,
    installed: {
      // Native notification titles omit the period; bodies use a complete sentence.
      notificationTitle: `${brand.displayName} was updated`,
      notificationBody: 'Relaunch to finish.',
      label: 'Relaunch to finish',
      title: 'Update installed, relaunch to finish.',
      status: (version: string): string =>
        `Version ${version} is installed. Relaunch to finish.`,
      relaunchNow: 'Relaunch now',
      relaunchWhenIdle: 'Relaunch when idle',
      queued: 'This update will relaunch when all agents are idle.',
    },
  };
}
