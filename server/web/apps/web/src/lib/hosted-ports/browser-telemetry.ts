export type BrowserTelemetry = {
  addAction: (name: string, context?: object) => void;
  addProductAction: (name: string, context?: object) => void;
  addError: (error: unknown, context?: object) => void;
  getSessionId: () => string | undefined;
};
