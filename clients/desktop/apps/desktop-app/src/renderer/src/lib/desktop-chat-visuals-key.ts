export function desktopChatVisualsKey(scope: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): string {
  return `${scope.projectId}/${scope.worktreeId}/${scope.chatId}`;
}
