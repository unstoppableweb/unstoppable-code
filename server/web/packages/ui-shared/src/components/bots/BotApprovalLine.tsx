import { memo, useState, type JSX, type ReactNode } from 'react';
import { Badge } from '../../primitives/Badge';
import { ChoiceField } from '../../primitives/Choice';
import { SettingsSelect } from '../../primitives/SettingsSelect';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { CodeBlock } from '../../primitives/CodeBlock';
import { Disclosure } from '../../primitives/Disclosure';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import { TranscriptEventRow } from '../chat/TranscriptEventRow';

export interface BotApprovalLineButton {
  readonly label: string;
  readonly disabled: boolean;
  readonly busy: boolean;
}

export interface BotApprovalLineActions {
  readonly approve: BotApprovalLineButton;
  readonly alwaysAllow: BotApprovalLineButton | null;
  readonly decline: BotApprovalLineButton;
}

export interface BotApprovalLineUploadForm {
  readonly title: string;
  readonly appliesLabel: string;
  readonly appliesValue: string;
  readonly covers: string;
  readonly folderLabel: string;
  readonly folderChoices: readonly string[];
  readonly anyFile: string;
  readonly footnote: string;
  readonly cancel: string;
  readonly save: string;
}

export interface BotApprovalLineUploadContent {
  readonly files: readonly { readonly path: string; readonly size: string }[];
  readonly visibleCount: number;
  readonly showAllLabel: string | null;
  readonly site: string;
  readonly frameNote: string | null;
  readonly form: BotApprovalLineUploadForm | null;
}

export interface BotApprovalLineContent {
  readonly waiting: boolean;
  readonly title: string;
  readonly badge: string | null;
  readonly status: string | null;
  readonly detail: string | null;
  readonly notes: readonly string[];
  readonly problem: string | null;
  readonly actions: BotApprovalLineActions | null;
  readonly detailsLabel: string;
  readonly details: string;
  readonly upload?: BotApprovalLineUploadContent | null;
}

export interface BotApprovalLineProps {
  readonly content: BotApprovalLineContent;
  readonly icon: ReactNode;
  readonly onApprove?: () => void;
  readonly onAlwaysAllow?: (uploadFolder?: string | null) => void;
  readonly onDecline?: () => void;
  readonly testId?: string;
}

function DetailsBlock({
  label,
  text,
  testId,
}: {
  readonly label: string;
  readonly text: string;
  readonly testId: string;
}): JSX.Element {
  return (
    <Disclosure
      label={label}
      dataTestId={`${testId}-details`}
      toggleTestId={`${testId}-details-toggle`}
    >
      <CodeBlock
        variant="approval-preview"
        size="2xs"
        wrap="all"
        overflow="auto"
        replay="block"
        className="max-h-60"
        data-testid={`${testId}-details-text`}
      >
        {text}
      </CodeBlock>
    </Disclosure>
  );
}

function Notes({
  notes,
  testId,
}: {
  readonly notes: readonly string[];
  readonly testId: string;
}): JSX.Element | null {
  if (notes.length === 0) return null;
  return (
    <span className="flex flex-col gap-0.5">
      {notes.map((note) => (
        <span key={note} data-testid={`${testId}-note`}>
          {note}
        </span>
      ))}
    </span>
  );
}

function Problem({
  problem,
  testId,
}: {
  readonly problem: string | null;
  readonly testId: string;
}): JSX.Element {
  return (
    <span
      role="status"
      className="empty:sr-only"
      data-testid={`${testId}-problem`}
    >
      {problem ?? ''}
    </span>
  );
}

function UploadFiles({
  upload,
  testId,
}: {
  readonly upload: BotApprovalLineUploadContent;
  readonly testId: string;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const shown =
    expanded || upload.showAllLabel === null
      ? upload.files
      : upload.files.slice(0, upload.visibleCount);
  return (
    <span className="flex flex-col gap-1" data-testid={`${testId}-upload`}>
      <span className={`flex flex-col gap-0.5 ${REPLAY_BLOCK_CLASS}`}>
        {shown.map((file) => (
          <span
            key={file.path}
            className="flex min-w-0 items-baseline justify-between gap-3"
            data-testid={`${testId}-upload-file`}
          >
            <span className="min-w-0 truncate fg-primary">{file.path}</span>
            <span className="shrink-0 tabular-nums">{file.size}</span>
          </span>
        ))}
      </span>
      {!expanded && upload.showAllLabel !== null ? (
        <span>
          <NoticeButton
            variant="secondary"
            onClick={(): void => setExpanded(true)}
            data-testid={`${testId}-upload-show-all`}
          >
            {upload.showAllLabel}
          </NoticeButton>
        </span>
      ) : null}
      <span
        className={REPLAY_BLOCK_CLASS}
        data-testid={`${testId}-upload-site`}
      >
        {upload.site}
      </span>
      {upload.frameNote !== null ? (
        <span
          className={REPLAY_BLOCK_CLASS}
          data-testid={`${testId}-upload-frame`}
        >
          {upload.frameNote}
        </span>
      ) : null}
    </span>
  );
}

function UploadAlwaysAllowForm({
  form,
  busy,
  disabled,
  onCancel,
  onSave,
  testId,
}: {
  readonly form: BotApprovalLineUploadForm;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onSave: (uploadFolder: string | null) => void;
  readonly testId: string;
}): JSX.Element {
  const narrowest = form.folderChoices[0] ?? null;
  const [limited, setLimited] = useState(narrowest !== null);
  const [folder, setFolder] = useState<string | null>(narrowest);
  return (
    <span
      className="flex flex-col gap-2 rounded-md border border-line-base p-2"
      role="group"
      aria-label={form.title}
      data-testid={`${testId}-always-allow-form`}
    >
      <span className="font-medium fg-primary">{form.title}</span>
      <span className="flex flex-col gap-0.5">
        <span>{form.appliesLabel}</span>
        <span
          className={`fg-primary ${REPLAY_BLOCK_CLASS}`}
          data-testid={`${testId}-applies`}
        >
          {form.appliesValue}
        </span>
        <span className={REPLAY_BLOCK_CLASS}>{form.covers}</span>
      </span>
      {narrowest !== null ? (
        <span className="flex flex-wrap items-center gap-2">
          <ChoiceField
            label={form.folderLabel}
            checked={limited}
            disabled={disabled}
            onChange={(event): void => setLimited(event.currentTarget.checked)}
            data-testid={`${testId}-folder-limit`}
          />
          <SettingsSelect
            options={form.folderChoices.map((choice) => ({
              value: choice,
              label: choice,
            }))}
            value={folder}
            onValueChange={(value): void => setFolder(value)}
            width="fit"
            disabled={disabled || !limited}
            aria-label={form.folderLabel}
            data-testid={`${testId}-folder`}
            replayPrivacy={{ blockClassName: REPLAY_BLOCK_CLASS }}
          />
        </span>
      ) : null}
      {narrowest === null || !limited ? (
        <span
          className="font-medium fg-primary"
          data-testid={`${testId}-any-file`}
        >
          {form.anyFile}
        </span>
      ) : null}
      <span>{form.footnote}</span>
      <span className="flex justify-end gap-2">
        <NoticeButton
          variant="secondary"
          disabled={busy}
          onClick={onCancel}
          data-testid={`${testId}-always-allow-cancel`}
        >
          {form.cancel}
        </NoticeButton>
        <NoticeButton
          variant="primary"
          disabled={disabled}
          busy={busy}
          onClick={(): void => onSave(limited ? folder : null)}
          data-testid={`${testId}-always-allow-save`}
        >
          {form.save}
        </NoticeButton>
      </span>
    </span>
  );
}

function BotApprovalLineComponent({
  content,
  icon,
  onApprove,
  onAlwaysAllow,
  onDecline,
  testId = 'bot-approval-line',
}: BotApprovalLineProps): JSX.Element {
  const [formOpen, setFormOpen] = useState(false);
  const upload = content.upload ?? null;
  const uploadBlock =
    upload === null ? null : <UploadFiles upload={upload} testId={testId} />;
  const details = (
    <DetailsBlock
      label={content.detailsLabel}
      text={content.details}
      testId={testId}
    />
  );
  if (!content.waiting || content.actions === null) {
    return (
      <div data-testid={testId} data-state="answered">
        <TranscriptEventRow
          icon={icon}
          label={
            upload === null ? (
              content.title
            ) : (
              <span className={REPLAY_BLOCK_CLASS}>{content.title}</span>
            )
          }
          {...(content.detail !== null ? { detail: content.detail } : {})}
          {...(content.status !== null
            ? {
                status: (
                  <span data-testid={`${testId}-status`}>{content.status}</span>
                ),
              }
            : {})}
        />
        <div
          className={`flex flex-col gap-1 pb-1 pl-10 ${CHAT_META_TEXT_CLASS}`}
        >
          {uploadBlock}
          <Notes notes={content.notes} testId={testId} />
          <Problem problem={content.problem} testId={testId} />
          {details}
        </div>
      </div>
    );
  }
  const { approve, alwaysAllow, decline } = content.actions;
  const form = upload?.form ?? null;
  const showForm = formOpen && form !== null && alwaysAllow !== null;
  return (
    <div className="px-2" data-testid={testId} data-state="waiting">
      <Notice
        intent="attention"
        icon={icon}
        role="none"
        title={
          <span className="inline-flex items-center gap-2">
            <span
              className={upload === null ? undefined : REPLAY_BLOCK_CLASS}
              data-testid={`${testId}-title`}
            >
              {content.title}
            </span>
            {content.badge !== null ? (
              <Badge tone="warning">{content.badge}</Badge>
            ) : null}
          </span>
        }
        titleLayout="stacked"
        actionsPlacement="below"
        actions={
          showForm ? null : (
            <>
              <NoticeButton
                variant="secondary"
                disabled={decline.disabled}
                busy={decline.busy}
                onClick={onDecline}
                data-testid={`${testId}-decline`}
              >
                {decline.label}
              </NoticeButton>
              {alwaysAllow !== null ? (
                <NoticeButton
                  variant="secondary"
                  disabled={alwaysAllow.disabled}
                  busy={alwaysAllow.busy}
                  onClick={(): void => {
                    if (form !== null) setFormOpen(true);
                    else onAlwaysAllow?.();
                  }}
                  data-testid={`${testId}-always-allow`}
                >
                  {alwaysAllow.label}
                </NoticeButton>
              ) : null}
              <NoticeButton
                variant="primary"
                disabled={approve.disabled}
                busy={approve.busy}
                onClick={onApprove}
                data-testid={`${testId}-approve`}
              >
                {approve.label}
              </NoticeButton>
            </>
          )
        }
      >
        <span className="flex flex-col gap-1">
          <span data-testid={`${testId}-detail`}>{content.detail ?? ''}</span>
          {uploadBlock}
          <Notes notes={content.notes} testId={testId} />
          {showForm ? (
            <UploadAlwaysAllowForm
              form={form}
              busy={alwaysAllow.busy}
              disabled={alwaysAllow.disabled}
              onCancel={(): void => setFormOpen(false)}
              onSave={(uploadFolder): void => onAlwaysAllow?.(uploadFolder)}
              testId={testId}
            />
          ) : null}
          <Problem problem={content.problem} testId={testId} />
          {details}
        </span>
      </Notice>
    </div>
  );
}

export const BotApprovalLine = memo(BotApprovalLineComponent);
