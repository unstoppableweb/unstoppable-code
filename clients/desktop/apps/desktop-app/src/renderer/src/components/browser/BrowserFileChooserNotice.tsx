import { type JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared';
import { useBrowserStore } from '@/stores/browserStore';
import { Surface } from '@canopy/ui-shared/components';
import { BrowserServerOrigin } from './BrowserServerOrigin';

interface BrowserFileChooserNoticeProps {
  browserId: string;
  maskServer?: boolean;
}

function originHost(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

export function BrowserFileChooserNotice({
  browserId,
  maskServer = false,
}: BrowserFileChooserNoticeProps): JSX.Element {
  const chooser = useBrowserStore((s) => s.fileChoosers[browserId]);
  if (!chooser) return <></>;
  const answer = (choice: 'choose' | 'dismiss'): void => {
    void window.api.browser
      .answerFileChooser({ browserId, chooserId: chooser.id, answer: choice })
      .catch(() => undefined);
  };
  const host = originHost(chooser.frameOrigin);
  return (
    <Surface variant="section" boundary="bottom">
      <div className="flex flex-col gap-2 px-2 py-2">
        <Notice
          data-testid="browser-pending-surface-file-chooser"
          intent="attention"
          actions={
            <>
              <NoticeButton
                data-testid="browser-file-chooser-dismiss"
                onClick={(): void => answer('dismiss')}
              >
                Dismiss
              </NoticeButton>
              <NoticeButton
                data-testid="browser-file-chooser-choose"
                variant="primary"
                onClick={(): void => answer('choose')}
              >
                {chooser.multiple ? 'Choose files…' : 'Choose file…'}
              </NoticeButton>
            </>
          }
        >
          <BrowserServerOrigin
            className="block truncate"
            title={chooser.frameOrigin}
            masked={maskServer}
          >
            {chooser.multiple
              ? `${host} is asking for files`
              : `${host} is asking for a file`}
          </BrowserServerOrigin>
        </Notice>
      </div>
    </Surface>
  );
}
