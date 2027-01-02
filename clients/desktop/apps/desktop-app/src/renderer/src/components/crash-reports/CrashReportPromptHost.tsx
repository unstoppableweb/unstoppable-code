import { useEffect, useState, type JSX } from 'react';
import type { PendingCrashReport } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { formatDate } from '@canopy/ui-shared/lib/format-date';
import { brandText } from '@/lib/brand';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import { useGitHubStore } from '@/stores/githubStore';
import { useReleaseHighlightsStore } from '@/stores/releaseHighlightsStore';

interface CrashReportPromptHostProps {
  readonly ready: boolean;
}

type Busy = 'send' | 'decline' | null;

function sentToast(sent: number, tooLarge: number, remaining: number): string {
  const total = sent + tooLarge + remaining;
  if (sent === total) return 'Crash report sent';
  const parts = [`Crash report sent with ${sent} of ${total} crashes.`];
  if (tooLarge > 0)
    parts.push(
      tooLarge === 1
        ? 'One was too large to send.'
        : `${tooLarge} were too large to send.`,
    );
  if (remaining > 0)
    parts.push(
      remaining === 1
        ? "You'll be asked about the other one next time."
        : `You'll be asked about the other ${remaining} next time.`,
    );
  return parts.join(' ');
}

function crashSummary(crashes: readonly PendingCrashReport[]): string {
  const latest = crashes[0];
  if (!latest) return '';
  const when = formatDate(latest.crashedAt);
  return crashes.length === 1
    ? `${brandText.appName} closed unexpectedly on ${when}.`
    : `${brandText.appName} closed unexpectedly ${crashes.length} times, most recently on ${when}.`;
}

export function CrashReportPromptHost({
  ready,
}: CrashReportPromptHostProps): JSX.Element | null {
  const enabled = useCloudAccountAvailable();
  const releaseHighlightsOpen = useReleaseHighlightsStore(
    (s) => s.presentation !== null,
  );
  const [crashes, setCrashes] = useState<readonly PendingCrashReport[] | null>(
    null,
  );
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || !ready || crashes !== null) return undefined;
    let cancelled = false;
    void window.api.crashReports
      .pending()
      .then((pending) => {
        if (!cancelled) setCrashes(pending.crashes);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setCrashes([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [enabled, ready, crashes]);

  if (
    !enabled ||
    !ready ||
    releaseHighlightsOpen ||
    crashes === null ||
    crashes.length === 0
  )
    return null;

  const decide = async (choice: 'send' | 'decline'): Promise<void> => {
    setBusy(choice);
    setError(null);
    const result = await window.api.crashReports
      .decide(
        crashes.map((crash) => crash.id),
        choice,
      )
      .catch((error: unknown) => {
        reportClientAppError(error);
        return null;
      });
    setBusy(null);
    if (result?.ok) {
      setCrashes([]);
      if (choice === 'send')
        useGitHubStore
          .getState()
          .addToast(
            sentToast(result.sent, result.tooLarge, result.remaining),
            result.tooLarge + result.remaining > 0 ? 'warning' : 'success',
          );
      return;
    }
    if (result && result.reason === 'not-found') {
      setCrashes([]);
      return;
    }
    if (result && result.reason === 'too-large') {
      setCrashes([]);
      useGitHubStore
        .getState()
        .addToast(
          "The crash report is too large to send, so it wasn't sent.",
          'warning',
        );
      return;
    }
    setError(
      choice === 'send'
        ? "Couldn't send the crash report. Check your connection and try again."
        : "Couldn't save your choice. Try again.",
    );
  };

  return (
    <ConfirmDialog
      dataTestId="crash-report-prompt"
      title="Send a crash report?"
      message={
        <>
          {crashSummary(crashes)} The report includes the crash dump, the memory
          log, and app and system details such as this computer's name. A crash
          dump can hold fragments of what was open, such as chat text. It's
          shared only with the {brandText.appName} team.
        </>
      }
      confirmLabel="Send report"
      busyLabel={busy === 'send' ? 'Sending…' : undefined}
      busy={busy !== null}
      confirmTestId="crash-report-prompt-send"
      cancelTestId="crash-report-prompt-cancel"
      onConfirm={(): void => {
        void decide('send');
      }}
      onCancel={(): void => {
        setCrashes([]);
      }}
      secondaryAction={{
        label: "Don't send",
        testId: 'crash-report-prompt-decline',
        onSelect: (): void => {
          void decide('decline');
        },
      }}
      errorMessage={error}
      errorSource="crash-report-prompt"
    />
  );
}
