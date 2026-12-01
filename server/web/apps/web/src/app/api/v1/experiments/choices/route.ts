import {
  EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS,
  LABS_EXPERIMENTS_VERSION_HEADER,
} from '@canopy/protocol/experiments';
import { v1Route } from '@/lib/observability/api-route';
import { listExperimentChoices } from '@/lib/experiments/choices-service';
import {
  experimentPrincipal,
  experimentResponse,
} from '@/lib/experiments/http';

export const GET = v1Route(
  'experiments/choices',
  async (request: Request): Promise<Response> => {
    const userId = await experimentPrincipal(request);
    if (userId instanceof Response) return userId;
    return experimentResponse(async () => {
      const includeExtracted =
        request.headers.get(LABS_EXPERIMENTS_VERSION_HEADER) === '2';
      const result = await listExperimentChoices(userId, includeExtracted);
      if (includeExtracted) return result;
      // Older desktops cap the complete wire map at 100, even though they do
      // not consume the newly extracted ids. Keep their response compatible.
      return {
        choices: Object.fromEntries(
          Object.entries(result.choices).filter(
            ([id]) => !EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS.includes(id),
          ),
        ),
      };
    });
  },
);
