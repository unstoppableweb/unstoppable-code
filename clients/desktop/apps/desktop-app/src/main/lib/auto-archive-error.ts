import { homedir } from 'node:os';
import { parse } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { toFeedbackReportError } from '@canopy/protocol/feedback-report';

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const TRAILING_SEPARATORS = /[/\\]+$/;
const TEXT_END = String.raw`$|[\s"'\`)\]},;:]`;
const HOME_END = String.raw`(?=${TEXT_END}|[/\\]|\.(?=${TEXT_END}))`;
const MAX_FAILURE_MESSAGE_LENGTH = 4000;
const APP_ERROR_MESSAGE_LENGTH = 4096;

function homeMasker(home: string): (text: string) => string {
  const { root } = parse(home);
  const trimmed =
    home.length > root.length ? home.replace(TRAILING_SEPARATORS, '') : home;
  if (trimmed.length < 2 || trimmed.length <= root.length)
    return (text) => text;
  const os = hostOperatingSystem();
  const pattern = new RegExp(
    trimmed.replace(REGEX_SPECIAL, '\\$&') + HOME_END,
    os === 'win32' || os === 'darwin' ? 'gi' : 'g',
  );
  return (text) => text.replace(pattern, '<user-home>');
}

function failureText(value: unknown): string {
  try {
    return value instanceof Error ? String(value.message) : String(value);
  } catch {
    return 'Unrecognized error value';
  }
}

export function autoArchiveFailureMessage(value: unknown): string {
  return failureText(value).slice(-MAX_FAILURE_MESSAGE_LENGTH);
}

export function autoArchiveAppError(
  value: unknown,
  home: string = homedir(),
): AppError | undefined {
  const error = toAppError(value);
  if (!error) return undefined;
  const mask = homeMasker(home);
  const { copy, detail } = error;
  const shown = failureText(value);
  const message =
    shown.slice(0, APP_ERROR_MESSAGE_LENGTH) === detail.message
      ? shown
      : detail.message;
  const redacted = toFeedbackReportError(
    {
      ...error,
      copy: {
        title: mask(copy.title),
        ...(copy.description === undefined
          ? {}
          : { description: mask(copy.description) }),
      },
      detail: {
        ...detail,
        message: mask(message),
        ...(detail.name === undefined ? {} : { name: mask(detail.name) }),
        ...(detail.stack === undefined ? {} : { stack: mask(detail.stack) }),
        ...(typeof detail.status === 'string'
          ? { status: mask(detail.status) }
          : {}),
      },
    },
    { keepMessageEnd: true },
  );
  const sent = { ...redacted.detail };
  delete sent.stack;
  return { ...error, copy: redacted.copy, detail: sent };
}
