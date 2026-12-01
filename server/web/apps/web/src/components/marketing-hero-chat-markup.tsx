import { ControlButton } from '@canopy/ui-shared/headless';
import type {
  JSX,
  Ref,
  FormEventHandler,
  KeyboardEventHandler,
  ChangeEventHandler,
} from 'react';
import Link from 'next/link';
import {
  ClaudeIcon,
  CodexIcon,
  PlusMediumIcon,
  ArrowUp,
  MicIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import styles from './unstoppable-home-app-window.module.css';
const DOWNLOAD_PAGE_HREF = '/download';
const CHAT_TABS: readonly { label: string; agent: 'claude' | 'codex' }[] = [
  { label: 'Fix theme flash', agent: 'claude' },
];

export function HeroChatMarkup({
  columnRef,
  draft = '',
  sent = null,
  messagesRef,
  onSubmit,
  onKeyDown,
  onChange,
}: {
  draft?: string;
  sent?: string | null;
  columnRef?: Ref<HTMLDivElement>;
  messagesRef?: Ref<HTMLDivElement>;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  onChange?: ChangeEventHandler<HTMLTextAreaElement>;
}): JSX.Element {
  return (
    <div className={styles.chatColumn} ref={columnRef}>
      <div aria-hidden="true" className={styles.tabbar}>
        <div className={styles.tabs}>
          {/* Open chats in this worktree; the icon is the agent each one
              runs on (Claude or Codex, on the visitor's own subscription). */}
          {CHAT_TABS.map(({ label, agent }, index) => (
            <div
              key={label}
              className={`${styles.tab} ${index === 0 ? styles.tabActive : ''}`}
            >
              <span className={styles.tabIcon}>
                {agent === 'claude' ? (
                  <ClaudeIcon size="sm" />
                ) : (
                  <CodexIcon size="sm" />
                )}
              </span>
              <span>{label}</span>
            </div>
          ))}
        </div>
        <span className={styles.squareButton}>
          <PlusMediumIcon size="sm" />
        </span>
      </div>

      <div className={styles.messages} ref={messagesRef}>
        <div aria-hidden="true" className={styles.transcript}>
          <div className={styles.userBubble}>
            <p className={styles.userText}>
              The page flashes light before dark mode kicks in. Can you fix it?
            </p>
          </div>

          <div className={styles.assistant}>
            <p className={styles.workedFor}>Worked for 4m 12s</p>
            <div className={styles.answer}>
              <p>
                <strong>Fixed.</strong> The theme was read after the first
                paint, so the page drew light and then switched.
              </p>
              <p>{'\u200b'}</p>
              <p>
                I moved the check into a blocking script in the document head.
                The saved choice wins, and with nothing saved the page follows
                the system setting. The tests pass.
              </p>
            </div>
            <div className={styles.fileCard}>
              <p className={styles.fileCardName}>
                theme.ts <span className={styles.chatDiffAdded}>+24</span>
              </p>
              <span className={styles.fileCardUndo}>Undo</span>
              <span className={`${styles.openIn} ${styles.openInLabel}`}>
                View changes
              </span>
            </div>
          </div>
        </div>
        {sent !== null && (
          <div
            aria-live="polite"
            className={styles.transcript}
            data-testid="home-hero-app-window-reply"
          >
            <div className={styles.userBubble}>
              <p className={styles.userText}>{sent}</p>
            </div>
            <div className={styles.assistant}>
              <div className={styles.answer}>
                <p>
                  Want to try?{' '}
                  <Link
                    className={styles.answerLink}
                    data-dd-action-name="Open download page"
                    href={DOWNLOAD_PAGE_HREF}
                  >
                    Download the app
                  </Link>
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className={styles.composerWrap}>
        <form
          className={`${styles.composer} ${styles.composerRow}`}
          data-testid="home-hero-app-window-composer"
          onSubmit={onSubmit}
        >
          <span className={`${styles.roundButton} ${styles.roundButtonRaised}`}>
            <PlusMediumIcon size={12} />
          </span>
          <div className={styles.placeholder}>
            <textarea
              aria-label="Ask anything"
              className={styles.composerInput}
              onChange={onChange}
              onKeyDown={onKeyDown}
              placeholder="@ to mention, / skills and commands"
              readOnly={!onChange}
              rows={1}
              value={draft}
            />
          </div>
          {/* The mic gives way to Send once the visitor has typed something. */}
          {draft.trim() ? (
            <ControlButton
              presentation="marketing-hero-send"
              aria-label="Send"
              type="submit"
            >
              <ArrowUp size={13} />
            </ControlButton>
          ) : (
            <span className={`${styles.roundButton} ${styles.micButton}`}>
              <MicIcon size={12} />
            </span>
          )}
        </form>
        <div aria-hidden="true" className={styles.statusRow}>
          <span className={styles.tabIcon}>
            <ClaudeIcon size={12} />
          </span>
          <span>Opus 5.5</span>
          <span>High</span>
          <span className={styles.statusRowEnd}>Full access</span>
        </div>
      </div>
    </div>
  );
}
