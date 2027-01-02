import { useCallback, type JSX } from 'react';
import {
  useReadAloudNotices,
  type ReadAloudNoticeToast,
} from '@canopy/ui-app/voice';
import { addToast } from '../../stores/toastStore';

export function DesktopReadAloudNotices(): JSX.Element | null {
  const show = useCallback((toast: ReadAloudNoticeToast): void => {
    addToast(toast.message, 'warning');
  }, []);
  useReadAloudNotices(show);
  return null;
}
