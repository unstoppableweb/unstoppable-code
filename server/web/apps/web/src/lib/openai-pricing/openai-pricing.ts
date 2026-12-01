import {
  parseOpenAiPricingResponse,
  type OpenAiPricingResponseV1,
} from '@canopy/protocol/openai-pricing';

export async function getOpenAiPricingPayload(): Promise<OpenAiPricingResponseV1> {
  const payload = await import('./openai-pricing.generated.json');
  return parseOpenAiPricingResponse(payload.default);
}
