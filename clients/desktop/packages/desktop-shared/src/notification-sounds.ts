import {
  OS_NOTIFICATION_MACOS_SOUNDS,
  OS_NOTIFICATION_WINDOWS_SOUNDS,
  type OsNotificationCategorySound,
  type OsNotificationNamedSound,
  type OsNotificationTopLevelSound,
} from './types';

const WINDOWS_TOAST_SOUND_EVENTS: Record<
  (typeof OS_NOTIFICATION_WINDOWS_SOUNDS)[number],
  string
> = {
  Mail: 'Notification.Mail',
  Message: 'Notification.IM',
  Reminder: 'Notification.Reminder',
  SMS: 'Notification.SMS',
};

function isWindowsSound(
  sound: string,
): sound is (typeof OS_NOTIFICATION_WINDOWS_SOUNDS)[number] {
  return OS_NOTIFICATION_WINDOWS_SOUNDS.some((name) => name === sound);
}

function platformNamedSounds(
  platform: NodeJS.Platform | undefined,
): readonly OsNotificationNamedSound[] {
  return platform === 'win32'
    ? OS_NOTIFICATION_WINDOWS_SOUNDS
    : OS_NOTIFICATION_MACOS_SOUNDS;
}

export function osNotificationSoundsForPlatform(
  platform: NodeJS.Platform | undefined,
): readonly OsNotificationTopLevelSound[] {
  return ['System', 'None', ...platformNamedSounds(platform)];
}

export function resolveOsNotificationSoundForPlatform<
  T extends OsNotificationCategorySound,
>(sound: T, platform: NodeJS.Platform | undefined): T | 'System' {
  if (sound === 'System' || sound === 'None' || sound === 'Default') {
    return sound;
  }
  return platformNamedSounds(platform).some((name) => name === sound)
    ? sound
    : 'System';
}

export function windowsToastSoundEvent(sound: string): string | null {
  return isWindowsSound(sound) ? WINDOWS_TOAST_SOUND_EVENTS[sound] : null;
}
