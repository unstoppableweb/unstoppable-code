library;

import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/selection_metadata.dart';
export 'package:mobile/data/models/selection_metadata.dart'
    show kThinkingLevelOrder, providerFallbackThinkingLevels;

List<String> resolveThinkingLevels(
  List<ModelOption> catalog,
  String? modelId,
  String? providerHint,
) {
  return resolveModelSelectionMetadata(
    catalog: catalog,
    selection: modelId == '' ? null : modelId,
    executionHarness: providerHint,
  ).thinkingLevels;
}

ModelOption? catalogRow(List<ModelOption> catalog, String? modelId) =>
    resolveModelSelectionMetadata(
      catalog: catalog,
      selection: modelId == '' ? null : modelId,
    ).metadataRow;

String clampThinkingLevelTo(String level, List<String> supported) {
  if (supported.contains(level)) return level;
  final ceiling = kThinkingLevelOrder.indexOf(level);
  for (var i = ceiling - 1; i >= 0; i--) {
    final candidate = kThinkingLevelOrder[i];
    if (supported.contains(candidate)) return candidate;
  }
  for (final candidate in kThinkingLevelOrder) {
    if (supported.contains(candidate)) return candidate;
  }
  return 'off';
}
