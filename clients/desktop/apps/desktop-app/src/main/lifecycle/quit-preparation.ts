export class QuitPreparation {
  private readonly recorded: unknown[] = [];

  constructor(private readonly report: (error: unknown) => void) {}

  public get failures(): readonly unknown[] {
    return this.recorded;
  }

  public step(...operations: readonly (() => unknown)[]): void {
    for (const operation of operations) {
      try {
        operation();
      } catch (error) {
        this.record(error);
      }
    }
  }

  public settle(stage: Promise<unknown>): Promise<void> {
    return stage.then(
      () => undefined,
      (error: unknown): void => this.record(error),
    );
  }

  private record(error: unknown): void {
    this.recorded.push(error);
    try {
      this.report(error);
    } catch {}
  }
}
