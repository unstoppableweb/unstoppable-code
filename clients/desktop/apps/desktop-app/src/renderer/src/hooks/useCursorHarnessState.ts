import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { useCursorChatAvailable } from './useCursorChatAvailable';

/**
 * Whether Settings → Harnesses shows a Cursor column, and whether Cursor is
 * connected there. The one place harnesses get connected; Customize reads it
 * to point its Filter menu's harness row at the column that still needs it.
 */
export function useCursorHarnessState(enabled: boolean): {
  readonly cursorAvailable: boolean;
  readonly showCursor: boolean;
} {
  const modelGatewayEnforced = useModelCatalogStore(
    (state) => state.modelGatewayEnforced,
  );
  const cursorRuntimeAvailable = useCursorChatAvailable(enabled);
  const cursorAvailable = cursorRuntimeAvailable && !modelGatewayEnforced;
  return {
    cursorAvailable,
    showCursor: !modelGatewayEnforced,
  };
}
