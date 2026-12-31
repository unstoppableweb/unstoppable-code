export class HistoryReadBudget {
  private pages: number;
  constructor(
    maxPages: number,
    private readonly deadline: number,
  ) {
    this.pages = maxPages;
  }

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

export class HistoryReadExhaustedError extends Error {
  constructor() {
    super('The chat history was too long to check in time.');
    this.name = 'HistoryReadExhaustedError';
  }
}
