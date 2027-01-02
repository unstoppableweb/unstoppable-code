import { parseAiGatewayModelCatalogResponse } from '../index';

const model = {
  id: 'fixture',
  gatewayId: 'fixture/model',
  label: 'Fixture',
  family: 'fixture',
  familyLabel: 'Fixture',
  recommendedHarness: 'codex',
  contextWindow: 100000,
  supportsPromptCaching: false,
  requiresLocalHarnessSupport: false,
  showMoreOnly: false,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'flat',
};
it('preserves explicit v10 image capability and defaults older catalogs to unsupported', () => {
  expect(
    parseAiGatewayModelCatalogResponse({
      version: 10,
      models: [{ ...model, supportsImages: true }],
    }).models[0]?.supportsImages,
  ).toBe(true);
  for (const version of [6, 7, 8, 9])
    expect(
      parseAiGatewayModelCatalogResponse({ version, models: [model] }).models[0]
        ?.supportsImages ?? false,
    ).toBe(false);
  expect(() =>
    parseAiGatewayModelCatalogResponse({
      version: 9,
      models: [{ ...model, supportsImages: true }],
    }),
  ).toThrow();
  expect(() =>
    parseAiGatewayModelCatalogResponse({
      version: 10,
      models: [{ ...model, supportsImages: 'yes' }],
    }),
  ).toThrow();
});
