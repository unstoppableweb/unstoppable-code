import type { AppAdvisorAction } from '@canopy/desktop-shared/types';

type CursorSettingsAction = Extract<
  AppAdvisorAction,
  { type: 'cursor.connection' | 'cursor.approval_check' }
>;
type Handler = (operation: string) => boolean;
const handlers = new Map<CursorSettingsAction['type'], Handler>();

export function registerCursorSettingsAction(
  type: CursorSettingsAction['type'],
  handler: Handler,
): () => void {
  handlers.set(type, handler);
  return () => {
    if (handlers.get(type) === handler) handlers.delete(type);
  };
}

export async function dispatchCursorSettingsAction(
  action: CursorSettingsAction,
): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const handler = handlers.get(action.type);
    if (handler) return handler(action.operation);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 20));
  }
  return false;
}
