/**
 * How much of a session's history a send may read to settle a command Core
 * refused as fenced (CAN-6880): its pages, and a deadline. Spending it all
 * answers "try again", never a refusal.
 */
export class HistoryReadBudget {
  private pages: number;
  constructor(
    maxPages: number,
    private readonly deadline: number,
  ) {
    this.pages = maxPages;
  }

  /**
   * Reads one page within the budget: it throws {@link HistoryReadExhaustedError}
   * once the pages or the time ran out, aborts a request still running at the
   * deadline, and never returns a page that came back after it.
   */
  async readPage<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.pages <= 0 || Date.now() >= this.deadline)
      throw new HistoryReadExhaustedError();
    this.pages -= 1;
    const signal = AbortSignal.timeout(this.deadline - Date.now());
    let page: T;
    try {
      page = await request(signal);
    } catch (error) {
      if (signal.aborted) throw new HistoryReadExhaustedError();
      throw error;
    }
    if (Date.now() >= this.deadline) throw new HistoryReadExhaustedError();
    return page;
  }
}

/** A bounded history read ran out before it found the command or its end. */
export class HistoryReadExhaustedError extends Error {
  constructor() {
    super('The chat history was too long to check in time.');
    this.name = 'HistoryReadExhaustedError';
  }
}
