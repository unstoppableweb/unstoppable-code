export function stripOpaqueAgentCitationMarkers(text: string): string {
  return text.replace(/\uE200[^\uE201]*(?:\uE201|$)/gu, '');
}
