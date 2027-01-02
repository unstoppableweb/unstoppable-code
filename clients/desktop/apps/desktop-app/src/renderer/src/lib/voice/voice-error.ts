import { brandText } from '@/lib/brand';
import { localPlatform } from '@/lib/local-platform';
import type { VoiceMicrophoneFailureReason } from './voice-types';

export type VoiceErrorKind =
  | 'microphone-permission-denied'
  | 'microphone-permission-not-determined'
  | 'microphone-restricted'
  | 'no-input-device'
  | 'device-unavailable'
  | 'unsupported'
  | 'generic';

export interface VoiceErrorGuidance {
  kind: VoiceErrorKind;
  title: string;
  steps: string[];
  settingsUrl?: string;
  settingsLabel?: string;
}

export const MICROPHONE_PRIVACY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';

function microphoneDeniedGuidance(): VoiceErrorGuidance {
  return {
    kind: 'microphone-permission-denied',
    title: `Allow microphone access for ${brandText.appName}`,
    steps: [
      'macOS blocked microphone access and will not ask again.',
      'Open System Settings → Privacy & Security → Microphone.',
      `Turn ${brandText.appName} on, then click the microphone again.`,
    ],
    settingsUrl: MICROPHONE_PRIVACY_SETTINGS_URL,
    settingsLabel: 'Open Microphone Privacy',
  };
}

export function guidanceForMicrophoneFailure(
  reason: VoiceMicrophoneFailureReason,
  platform: NodeJS.Platform = localPlatform(),
): VoiceErrorGuidance {
  if (platform === 'linux') {
    return linuxMicrophoneFailureGuidance(reason);
  }
  switch (reason) {
    case 'denied':
      return microphoneDeniedGuidance();
    case 'restricted':
      return {
        kind: 'microphone-restricted',
        title: 'Microphone blocked by a device policy',
        steps: [
          `A device policy is blocking microphone access for ${brandText.appName}, so this can't be changed here.`,
          'Ask whoever manages this Mac to allow microphone access.',
        ],
      };
    case 'not-determined':
      return {
        kind: 'microphone-permission-not-determined',
        title: 'Allow microphone access when macOS asks',
        steps: [
          `macOS hasn't decided on microphone access for ${brandText.appName} yet — the prompt was closed without an answer.`,
          'Click the microphone again and choose Allow.',
        ],
      };
    case 'no-input-device':
      return {
        kind: 'no-input-device',
        title: 'Connect a microphone',
        steps: [
          `macOS didn't offer ${brandText.appName} an audio input device to record from.`,
          'Connect a microphone, or choose one under System Settings → Sound → Input, then click the microphone again.',
        ],
      };
    case 'device-unavailable':
      return {
        kind: 'device-unavailable',
        title: 'Free up the microphone',
        steps: [
          `Microphone access is allowed, but macOS couldn't start recording — another app may be using it.`,
          'Quit any app that might be using the microphone, then click the microphone again.',
        ],
      };
    case 'unavailable':
      return {
        kind: 'generic',
        title: "Couldn't check microphone access",
        steps: [
          `macOS didn't report a microphone status for ${brandText.appName}.`,
          `Restart ${brandText.appName}, or check System Settings → Privacy & Security → Microphone.`,
        ],
        settingsUrl: MICROPHONE_PRIVACY_SETTINGS_URL,
        settingsLabel: 'Open Microphone Privacy',
      };
  }
}

export function unknownMicrophoneFailureGuidance(
  message: string | null,
  platform: NodeJS.Platform = localPlatform(),
): VoiceErrorGuidance {
  if (platform === 'linux') {
    return {
      kind: 'generic',
      title: "Couldn't start the microphone",
      steps: [
        `${brandText.appName} couldn't start the microphone. The reported cause was:`,
        message?.trim() || 'Unknown error.',
        "Try again. If it keeps failing, check the input device in your system's sound settings.",
      ],
    };
  }
  return {
    kind: 'generic',
    title: "Couldn't start the microphone",
    steps: [
      `${brandText.appName} couldn't start the microphone. The reported cause was:`,
      message?.trim() || 'Unknown error.',
      'Try again. If it keeps failing, check System Settings → Privacy & Security → Microphone.',
    ],
  };
}

export function classifyVoiceError(
  message: string | null,
  platform: NodeJS.Platform = localPlatform(),
): VoiceErrorGuidance {
  const raw = (message ?? '').toLowerCase();
  if (platform !== 'linux') {
    const namesMicrophone = raw.includes('microphone');
    const signalsDenial =
      raw.includes('denied') ||
      raw.includes('refused') ||
      raw.includes('not allowed') ||
      raw.includes('blocked');
    if (
      (namesMicrophone && signalsDenial) ||
      raw.includes('permission denied') ||
      raw.includes('not allowed')
    ) {
      return microphoneDeniedGuidance();
    }
  }
  if (raw.includes('it needs avx')) {
    return {
      kind: 'unsupported',
      title: 'Dictation is unavailable on this computer',
      steps: [
        "This computer's processor doesn't support the instructions (AVX) dictation needs.",
      ],
    };
  }
  if (raw.includes("isn't included in this build")) {
    return {
      kind: 'unsupported',
      title: 'Dictation is unavailable in this build',
      steps: [`This build of ${brandText.appName} doesn't include dictation.`],
    };
  }
  return {
    kind: 'generic',
    title: "Couldn't start voice dictation",
    steps: [
      'Dictation reported the following error while starting:',
      message?.trim() || 'Unknown error.',
      `Try again. If it keeps failing, restart ${brandText.appName}.`,
    ],
  };
}

function linuxMicrophoneFailureGuidance(
  reason: VoiceMicrophoneFailureReason,
): VoiceErrorGuidance {
  switch (reason) {
    case 'no-input-device':
      return {
        kind: 'no-input-device',
        title: 'Connect a microphone',
        steps: [
          `Your system didn't offer ${brandText.appName} an audio input device to record from.`,
          "Connect a microphone, or choose one as the input in your system's sound settings, then click the microphone again.",
        ],
      };
    case 'device-unavailable':
      return {
        kind: 'device-unavailable',
        title: 'Free up the microphone',
        steps: [
          `${brandText.appName} couldn't start recording. Another app may be using the microphone.`,
          'Quit any app that might be using the microphone, then click the microphone again.',
        ],
      };
    case 'denied':
    case 'restricted':
    case 'not-determined':
    case 'unavailable':
      return {
        kind: 'microphone-permission-denied',
        title: `${brandText.appName} couldn't use the microphone`,
        steps: [
          'Something on this computer blocked microphone access, such as a privacy switch or a sandbox.',
          'Allow microphone access for the app, then click the microphone again.',
        ],
      };
  }
}

export function speechModelMissingGuidance(): VoiceErrorGuidance {
  return {
    kind: 'unsupported',
    title: 'Download the speech model',
    steps: [
      'Dictation recognizes speech on this computer with a speech model you download once.',
      'Open Settings → Shortcuts and choose Download under Dictation, then click the microphone again.',
    ],
  };
}

export function speechModelDownloadFailedGuidance(): VoiceErrorGuidance {
  return {
    kind: 'generic',
    title: "Couldn't download the speech model",
    steps: [
      'Settings → Shortcuts shows what went wrong, under Dictation.',
      'Choose the microphone to try again. The download picks up where it stopped.',
    ],
  };
}

export function speechModelCheckFailedGuidance(): VoiceErrorGuidance {
  return {
    kind: 'generic',
    title: "Couldn't check the speech model download",
    steps: [
      "Settings → Shortcuts shows the download's progress, under Dictation.",
      'Choose the microphone to try again.',
    ],
  };
}

export function speechModelLoadFailedGuidance(): VoiceErrorGuidance {
  return {
    kind: 'generic',
    title: "Couldn't load the speech model",
    steps: [
      "The speech model is downloaded, but dictation couldn't load it.",
      'Remove it in Settings → Shortcuts under Dictation, then choose the microphone to download it again.',
    ],
  };
}
