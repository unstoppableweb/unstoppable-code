export type FileWatchUnavailableReason =
  | 'limit'
  | 'linux-limit'
  | 'permission'
  | 'refused';

export const FILE_WATCH_UNAVAILABLE_TITLE =
  'File watching is temporarily unavailable';

export const FILE_WATCH_LIMIT_TEXT =
  'The system has reached a file-watching or open-file limit. Close other applications that watch many files.';

export const FILE_WATCH_LINUX_LIMIT_TEXT =
  'On Linux, check fs.inotify.max_user_watches and fs.inotify.max_user_instances. To raise these limits, run sudo sysctl fs.inotify.max_user_watches=524288 and sudo sysctl fs.inotify.max_user_instances=1024. To persist them, add fs.inotify.max_user_watches=524288 and fs.inotify.max_user_instances=1024 to a .conf file in /etc/sysctl.d, then run sudo sysctl --system. Raising limits does not fix permission errors.';

const EXPLORER_STALE_TEXT =
  'The file explorer may not show file changes until file watching resumes.';
const EXPLORER_RESUMES_TEXT =
  'Watching resumes automatically, and the explorer then updates.';

export function fileExplorerWatchText(reason: FileWatchUnavailableReason): {
  readonly message: string;
  readonly detail?: string;
} {
  if (reason === 'refused')
    return {
      message: `${EXPLORER_STALE_TEXT} Refresh the list to see recent changes.`,
    };
  const automatic = `${EXPLORER_STALE_TEXT} ${EXPLORER_RESUMES_TEXT}`;
  if (reason === 'permission')
    return {
      message: `${automatic} Check that your account can access the project's folders.`,
    };
  return {
    message: `${automatic} ${FILE_WATCH_LIMIT_TEXT}`,
    ...(reason === 'linux-limit' && { detail: FILE_WATCH_LINUX_LIMIT_TEXT }),
  };
}
