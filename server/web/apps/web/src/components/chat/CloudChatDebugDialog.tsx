'use client';

import { useState, type JSX } from 'react';
import {
  Stack,
  Button,
  DialogModal,
  ErrorBanner,
  Surface,
} from '@canopy/ui-shared/components';
import { copyTextToClipboard } from '@canopy/ui-shared/primitives/CopyButton';
import {
  formatCloudChatDebugInfo,
  type CloudChatDebugInfo,
} from './cloud-chat-debug-info';
import { Fact, FactList } from '@canopy/ui-shared/primitives/FactList';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export interface CloudChatDebugDialogProps {
  readonly info: CloudChatDebugInfo | null;
  readonly onClose: () => void;
}

export function CloudChatDebugDialog({
  info,
  onClose,
}: CloudChatDebugDialogProps): JSX.Element | null {
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [copyPending, setCopyPending] = useState(false);

  const copy = async (value: string, label: string): Promise<void> => {
    setCopyStatus(null);
    setCopyError(null);
    setCopyPending(true);
    const copied = await copyTextToClipboard(value);
    setCopyPending(false);
    if (copied) {
      setCopyStatus(`${label} copied`);
    } else {
      setCopyError("Couldn't copy. Select the value and copy it manually.");
    }
  };

  if (info === null) return null;

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title="Debug info"
      titleId="cloud-chat-debug-dialog-title"
      subtitle="Chat identifiers and connection details for troubleshooting"
      maxWidth="2xl"
      trapFocus
      dataTestId="cloud-chat-debug-dialog"
      scrollableBody={false}
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4 grid grid-cols-1 content-start gap-5">
        <p className="text-xs fg-secondary">
          Captured at <time dateTime={info.capturedAt}>{info.capturedAt}</time>
        </p>
        {info.sections.map((section) => (
          <Stack
            as="section"
            gap="inline"
            key={section.key}
            aria-label={section.title}
          >
            <Heading level={3} variant="title">
              {section.title}
            </Heading>
            <Surface variant="subtle" padding="compact">
              <FactList layout="stacked" rowGap="3" labelTone="secondary">
                {section.fields.map((field) => {
                  const value =
                    field.availability === 'available' ? field.value : null;
                  return (
                    <Fact
                      key={field.key}
                      label={field.label}
                      fit="row"
                      mono
                      testId={`cloud-chat-debug-field-${section.key}-${field.key}`}
                    >
                      <span className="min-w-0 flex-1 select-text break-all">
                        {value ??
                          (field.availability === 'not-applicable'
                            ? 'Not applicable'
                            : 'Unavailable')}
                      </span>
                      {value !== null ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Copy ${field.label}`}
                          disabled={copyPending}
                          onClick={() => void copy(value, field.label)}
                        >
                          Copy
                        </Button>
                      ) : null}
                    </Fact>
                  );
                })}
              </FactList>
            </Surface>
          </Stack>
        ))}
      </div>
      <Surface
        variant="section"
        boundary="top"
        gap="item"
        direction="row"
        padding="dialog-footer"
        className="shrink-0 flex-wrap items-center justify-between"
      >
        <div className="min-w-0 flex-1 text-xs flex flex-col gap-1">
          <p role="status" className="fg-secondary">
            {copyStatus}
          </p>
          <ErrorBanner
            errorSource="cloud-chat-debug-dialog"
            error={copyError}
          />
        </div>
        <Button
          size="sm"
          disabled={copyPending}
          data-testid="cloud-chat-debug-copy-all"
          onClick={() =>
            void copy(formatCloudChatDebugInfo(info), 'Debug info')
          }
        >
          Copy all debug info
        </Button>
      </Surface>
    </DialogModal>
  );
}
