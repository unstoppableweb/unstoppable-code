// CAN-5727: a workflow step refused before it started because its AI Credits
// wallet was confirmed empty. The host throws it where it routes the step's
// model; a daemon owner request carries it as a `no_credits` failure, and the
// step runner records it on the step as `credits_refusal`, which a schedule's
// credits hold reads. Browser safe: no I/O.
import type { PipelineCreditsRefusal } from '../types/pipeline';

export class PipelineCreditsRefusalError extends Error {
  readonly creditsRefusal: PipelineCreditsRefusal;

  constructor(message: string, creditsRefusal: PipelineCreditsRefusal) {
    super(message);
    this.name = 'PipelineCreditsRefusalError';
    this.creditsRefusal = creditsRefusal;
  }
}
