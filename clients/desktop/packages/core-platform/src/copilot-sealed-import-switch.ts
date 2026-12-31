export const COPILOT_SEALED_IMPORT_SWITCH: Readonly<
  Partial<Record<NodeJS.Platform, boolean>>
> = Object.freeze({ darwin: true, win32: true, linux: false });
