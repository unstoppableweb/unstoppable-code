export type AppSetupStep =
  | 'chat_projects'
  | 'app_chat_folders'
  | 'app_home_folders'
  | 'unsplit_chats';

export interface AppSetupFailureDetail {
  readonly file?: string | undefined;
  readonly code?: string | undefined;
  readonly cause: unknown;
}

function unfinishedMoveText({ file, code }: AppSetupFailureDetail): string {
  const where = [file, code].filter((part) => part !== undefined).join(', ');
  return `The service couldn't finish moving an assistant's files into its home folder${where === '' ? '' : ` (${where})`}. No file was deleted. If the desktop app is open, quit it. Fix the error, then start the service again to go on from there. Opening the desktop app with this folder once also finishes the move.`;
}

export class AppSetupRequiredError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly step: AppSetupStep,
    failure?: AppSetupFailureDetail,
  ) {
    super(
      failure !== undefined
        ? unfinishedMoveText(failure)
        : `This data folder is from an older app version and still needs a step only the desktop app can do (${step}). The service moved nothing. Open the desktop app with this folder once, quit it, then start the service again.`,
    );
    this.name = 'AppSetupRequiredError';
    if (failure !== undefined)
      Object.defineProperty(this, 'cause', {
        value: failure.cause,
        configurable: true,
        writable: true,
      });
  }
}

export interface RecordsBackupFailureDetail {
  readonly file?: string | undefined;
  readonly code?: string | undefined;
  readonly advice?: string | undefined;
  readonly cause?: unknown;
}

export class RecordsBackupFailedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly reason: string,
    { file, code, advice, cause }: RecordsBackupFailureDetail = {},
  ) {
    const where = [file, code].filter((part) => part !== undefined).join(', ');
    super(
      [
        `Couldn't back up the workspace records before first use (${where === '' ? reason : `${reason}: ${where}`}).`,
        ...(advice === undefined ? [] : [advice]),
        "The service didn't start and the records weren't changed.",
      ].join(' '),
    );
    this.name = 'RecordsBackupFailedError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        configurable: true,
        writable: true,
      });
  }
}
