declare const __CANOPY_SOURCE_BUILD__: boolean | undefined;

export const MAIN_MAY_HOST_CHATS: boolean =
  typeof __CANOPY_SOURCE_BUILD__ === 'undefined';
