export const MODEL_GATEWAY_REFUSED_CODE = 'model_gateway_refused';

export type ModelGatewayRefusalStage = 'before-save' | 'session';

export class ModelGatewayRefusedError extends Error {
  public readonly code = MODEL_GATEWAY_REFUSED_CODE;
  public readonly stage: ModelGatewayRefusalStage;

  public constructor(message: string, stage: ModelGatewayRefusalStage) {
    super(message);
    this.name = 'ModelGatewayRefusedError';
    this.stage = stage;
  }
}

export function isModelGatewayRefusal(
  error: unknown,
): error is ModelGatewayRefusedError {
  return (
    error instanceof ModelGatewayRefusedError && error.stage === 'before-save'
  );
}
