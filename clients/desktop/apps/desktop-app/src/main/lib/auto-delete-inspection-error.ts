export class AutoDeleteInspectionError extends Error {
  constructor(readonly inspectionCause: unknown) {
    super(
      inspectionCause instanceof Error
        ? inspectionCause.message
        : String(inspectionCause),
    );
    this.name = 'AutoDeleteInspectionError';
  }
}
