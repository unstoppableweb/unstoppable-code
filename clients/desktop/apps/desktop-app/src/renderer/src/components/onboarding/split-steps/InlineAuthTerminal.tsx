import { openSignInLink } from '@/lib/remote-control/open-sign-in-link';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, type JSX } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { AuthTerminalProvider } from '@canopy/desktop-shared/types';
import {
  AuthLoginTerminalFrame,
  useAgentRowClosing,
} from '@canopy/ui-shared/components';
import { changeAuthTerminalLive } from './authTerminalLive';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  installTerminalLinks,
  TERMINAL_BG_COLOR,
  TERMINAL_THEME,
} from '@canopy/ui-app/terminal';

/** How tall the terminal is under its row: a few lines of a sign-in. */
const TERMINAL_HEIGHT_PX = 168;

/**
 * A provider's sign-in command running under its row, as the sign-in window
 * runs it (`AuthLoginModal`): the same session API, the same terminal. It
 * starts on mount and stops on unmount. `hidden` keeps it running out of
 * sight, for a sign-in that finishes in the browser and only needs the
 * terminal if the person has to paste a code.
 */
export function InlineAuthTerminal({
  provider,
  hidden = false,
  onExit,
  onStartFailed,
}: {
  readonly provider: AuthTerminalProvider;
  readonly hidden?: boolean;
  /** The command ended, with its exit code and what it printed. */
  readonly onExit: (exitCode: number | null, output: string) => void;
  readonly onStartFailed: (error: unknown) => void;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const exitRef = useRef(onExit);
  exitRef.current = onExit;
  const failRef = useRef(onStartFailed);
  failRef.current = onStartFailed;
  // Stops the session at once, for a row that was cancelled and is on its
  // way out: nothing it prints or finishes counts after Cancel.
  const haltRef = useRef<() => void>(() => undefined);
  const closing = useAgentRowClosing();
  useEffect(() => {
    if (closing) haltRef.current();
  }, [closing]);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const term = new Terminal({
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      fontSize: 12,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 2000,
      theme: { ...TERMINAL_THEME },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    // As the sign-in window's terminal: in a window that shows another
    // computer, only a provider's sign-in page opens, in this computer's
    // browser (`openSignInLink`).
    const disposeLinks = installTerminalLinks(term, (url) => {
      openSignInLink(url);
    });
    let cols = 80;
    let rows = 8;
    if (host.offsetParent !== null) {
      try {
        fit.fit();
        if (term.cols > 0 && term.rows > 0) {
          cols = term.cols;
          rows = term.rows;
        }
      } catch (error: unknown) {
        reportClientAppError(error);
      }
    }
    let sessionId: string | null = null;
    let disposed = false;
    let output = '';
    // Main can send a session's first output, and even its exit, before
    // the start call answers with the session's id. Those are kept, in
    // order, and played once the id is known.
    let early: (
      | { readonly kind: 'output'; readonly sessionId: string; data: string }
      | {
          readonly kind: 'exit';
          readonly sessionId: string;
          readonly exitCode: number | null;
        }
    )[] = [];
    const write = (data: string): void => {
      term.write(data);
      output = `${output}${data}`.slice(-32_768);
    };
    const exited = (exitCode: number | null): void => {
      sessionId = null;
      exitRef.current(exitCode, output);
    };
    const offOutput = window.api.authTerminal.onOutput((event) => {
      if (starting) {
        early.push({
          kind: 'output',
          sessionId: event.sessionId,
          data: event.data,
        });
        return;
      }
      if (event.sessionId !== sessionId) return;
      write(event.data);
    });
    const offExit = window.api.authTerminal.onExit((event) => {
      if (starting) {
        early.push({
          kind: 'exit',
          sessionId: event.sessionId,
          exitCode: event.exitCode ?? null,
        });
        return;
      }
      if (event.sessionId !== sessionId) return;
      exited(event.exitCode ?? null);
    });
    const input = term.onData((data) => {
      if (!sessionId) return;
      void window.api.authTerminal
        .write({ sessionId, data })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    });
    const sizes = new ResizeObserver(() => {
      if (host.offsetParent === null) return;
      try {
        fit.fit();
      } catch (error: unknown) {
        reportClientAppError(error);
        return;
      }
      if (!sessionId || term.cols <= 0 || term.rows <= 0) return;
      void window.api.authTerminal
        .resize({ sessionId, cols: term.cols, rows: term.rows })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    });
    sizes.observe(host);
    changeAuthTerminalLive(provider, 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      changeAuthTerminalLive(provider, -1);
    };
    const stop = (id: string): void => {
      void window.api.authTerminal
        .stop({ sessionId: id })
        .catch((error: unknown) => {
          reportClientAppError(error);
        })
        .finally(release);
    };
    let starting = true;
    haltRef.current = (): void => {
      if (disposed) return;
      disposed = true;
      offOutput();
      offExit();
      if (sessionId) {
        const id = sessionId;
        sessionId = null;
        stop(id);
      } else if (!starting) release();
    };
    void window.api.authTerminal
      .start({ provider, cols, rows })
      .then((response) => {
        starting = false;
        const kept = early;
        early = [];
        if (disposed) {
          stop(response.sessionId);
          return;
        }
        sessionId = response.sessionId;
        for (const event of kept) {
          if (event.sessionId !== response.sessionId) continue;
          if (event.kind === 'output') write(event.data);
          else {
            exited(event.exitCode);
            break;
          }
        }
      })
      .catch((error: unknown) => {
        starting = false;
        early = [];
        reportClientAppError(error);
        if (disposed) release();
        else failRef.current(error);
      });
    return (): void => {
      disposed = true;
      sizes.disconnect();
      offOutput();
      offExit();
      input.dispose();
      disposeLinks();
      // A start still on its way stops its session when it lands.
      if (sessionId) stop(sessionId);
      else if (!starting) release();
      term.dispose();
    };
  }, [provider]);
  return (
    <AuthLoginTerminalFrame
      hidden={hidden}
      style={{ height: TERMINAL_HEIGHT_PX, backgroundColor: TERMINAL_BG_COLOR }}
    >
      {/* Sign-in output can show an account or a code. */}
      <div
        ref={hostRef}
        data-testid={`onboarding-terminal-${provider}`}
        className={`${POSTHOG_REPLAY_BLOCK_CLASS} absolute inset-0 p-2`}
      />
    </AuthLoginTerminalFrame>
  );
}
