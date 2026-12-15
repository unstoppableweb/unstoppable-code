import { useCallback, type JSX } from 'react';
import {
  useReadAloudNotices,
  type ReadAloudNoticeToast,
} from '@canopy/ui-app/voice';
import { addToast } from '../../stores/toastStore';

/**
 * Read aloud's notices (CAN-9879), such as its switch from the paid voice to
 * the Standard voice, as toasts. Renders nothing itself.
 */
export function DesktopReadAloudNotices(): JSX.Element | null {
  const show = useCallback((toast: ReadAloudNoticeToast): void => {
    addToast(toast.message, 'warning');
  }, []);
  useReadAloudNotices(show);
  return null;
}
