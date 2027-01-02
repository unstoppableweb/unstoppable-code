export const APP_ADVISOR_CHATS_WAIT_MS = 2_000;

export async function mayRemakeAppAdvisorWindow(
  wouldRemake: () => boolean,
  chatsWork: () => Promise<boolean>,
): Promise<boolean> {
  return wouldRemake() && !(await chatsWork()) && wouldRemake();
}
