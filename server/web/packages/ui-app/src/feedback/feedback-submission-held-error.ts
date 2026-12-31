export class FeedbackSubmissionHeldError extends Error {
  constructor() {
    super('The report was not sent.');
    this.name = 'FeedbackSubmissionHeldError';
  }
}
