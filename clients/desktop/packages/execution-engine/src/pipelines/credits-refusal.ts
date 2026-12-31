import type { PipelineCreditsRefusal } from '../types/pipeline';

export class PipelineCreditsRefusalError extends Error {
  readonly creditsRefusal: PipelineCreditsRefusal;

  constructor(message: string, creditsRefusal: PipelineCreditsRefusal) {
    super(message);
    this.name = 'PipelineCreditsRefusalError';
    this.creditsRefusal = creditsRefusal;
  }
}
