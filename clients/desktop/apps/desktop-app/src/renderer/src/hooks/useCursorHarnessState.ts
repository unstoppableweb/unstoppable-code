import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { useCursorChatAvailable } from './useCursorChatAvailable';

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
