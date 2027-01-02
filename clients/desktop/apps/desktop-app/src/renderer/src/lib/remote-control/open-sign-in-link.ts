import { isRemoteSignInLink } from '@canopy/desktop-shared/lib/provider-sign-in-links';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

export function openSignInLink(url: string): boolean {
  if (readRemoteControlContext().mode === 'remote') {
    if (!isRemoteSignInLink(url)) return false;
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }
  void window.api.browser.openExternal({ url });
  return true;
}

export function isRemoteSignIn(): boolean {
  return readRemoteControlContext().mode === 'remote';
}
