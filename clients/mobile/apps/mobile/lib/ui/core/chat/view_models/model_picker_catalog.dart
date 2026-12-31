library;

import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/model_routing_availability.dart';

enum ModelPickerTab {
  all('All models'),
  claude('Claude'),
  codex('Codex'),
  cursor('Cursor'),
  ollama('Ollama'),
  other('Other models');

  const ModelPickerTab(this.label);

  final String label;

  static ModelPickerTab forHarness(String? harness) => switch (harness) {
    'claude' => claude,
    'codex' => codex,
    'cursor' => cursor,
    'ollama' => ollama,
    _ => other,
  };

  static ModelPickerTab? fromName(String? name) =>
      values.where((tab) => tab.name == name).firstOrNull;
}

class ModelPickerSection {
  const ModelPickerSection({
    required this.key,
    required this.title,
    required this.rows,
    this.legacy = const [],
  });

  final String key;
  final String title;
  final List<ModelOption> rows;
  final List<ModelOption> legacy;
}

const _vendorLabels = {
  'anthropic': 'Claude',
  'claude': 'Claude',
  'openai': 'OpenAI',
  'codex': 'OpenAI',
  'ollama': 'Ollama',
  'deepseek': 'DeepSeek',
  'moonshotai': 'Moonshot AI',
  'zai': 'Z.ai',
  'minimax': 'MiniMax',
  'google': 'Google',
  'meta': 'Meta',
  'mistral': 'Mistral',
  'xai': 'xAI',
  'qwen': 'Qwen',
};

String modelVendorLabel(String vendor) {
  final normalized = vendor.trim().toLowerCase();
  if (normalized.isEmpty) return 'Other';
  return _vendorLabels[normalized] ??
      '${normalized[0].toUpperCase()}${normalized.substring(1)}';
}

String modelProviderLabel(String provider) => switch (provider) {
  'claude' => 'Claude',
  'codex' => 'Codex',
  'ollama' => 'Ollama',
  'cursor' => 'Cursor',
  'opencode' => 'OpenCode',
  'copilot' => 'GitHub Copilot',
  _ => 'Model',
};

String? formatModelContextWindow(int? tokens) {
  if (tokens == null || tokens <= 0) return null;
  String compact(double value, String suffix) {
    final rounded = (value * 10).round() / 10;
    return rounded == rounded.roundToDouble()
        ? '${rounded.toInt()}$suffix'
        : '$rounded$suffix';
  }

  if (tokens >= 1000000) return compact(tokens / 1000000, 'M');
  if (tokens >= 1000) return compact(tokens / 1000, 'K');
  return '$tokens';
}

bool modelUsesAiCredits(ModelOption row) => row.source == 'ai-gateway';

String modelRowHarness(ModelOption row) {
  final source = row.source;
  return row.harness ??
      (source != null && source != 'ai-gateway' ? source : row.provider);
}

String? modelCandidateHarness(ModelOption row, String? lockedHarness) =>
    lockedHarness != null &&
        (modelRowHarness(row) == lockedHarness ||
            row.harnessProviders.containsKey(lockedHarness))
    ? lockedHarness
    : null;

String modelRowTabHarness(ModelOption row) => switch (row.source) {
  'ai-gateway' => modelRowHarness(row),
  final String source => source,
  null => row.provider,
};

ModelPickerTab modelRowTab(ModelOption row) =>
    ModelPickerTab.forHarness(modelRowTabHarness(row));

bool modelHarnessConnected(
  ModelPickerTab tab,
  ProviderAvailability? availability,
) => switch (tab) {
  ModelPickerTab.claude => availability?.claude ?? true,
  ModelPickerTab.codex => availability?.codex ?? true,
  ModelPickerTab.ollama => availability?.ollama ?? true,
  ModelPickerTab.cursor => availability?.cursor ?? false,
  ModelPickerTab.all || ModelPickerTab.other => true,
};

String modelHarnessConnectHint(ModelPickerTab tab) =>
    'Connect ${tab.label} in the desktop app to use it here.';

List<ModelPickerTab> modelPickerTabs(
  List<ModelOption> rows,
  ProviderAvailability? availability,
) {
  final populated = {for (final row in rows) modelRowTab(row)};
  final candidates = [
    for (final tab in ModelPickerTab.values.skip(1))
      if (populated.contains(tab) || _reportedDisconnected(tab, availability))
        tab,
  ];
  return [
    ModelPickerTab.all,
    ...candidates.where((tab) => modelHarnessConnected(tab, availability)),
    ...candidates.where((tab) => !modelHarnessConnected(tab, availability)),
  ];
}

bool _reportedDisconnected(
  ModelPickerTab tab,
  ProviderAvailability? availability,
) => switch (tab) {
  ModelPickerTab.claude => availability?.claude == false,
  ModelPickerTab.codex => availability?.codex == false,
  ModelPickerTab.ollama => availability?.ollama == false,
  ModelPickerTab.cursor => availability?.cursor == false,
  ModelPickerTab.all || ModelPickerTab.other => false,
};

String? modelRowDisabledReason(
  ModelOption row, {
  required ProviderAvailability? availability,
  required String? lockedHarness,
}) {
  final tab = modelRowTab(row);
  if (tab == ModelPickerTab.cursor &&
      !modelHarnessConnected(tab, availability)) {
    return modelHarnessConnectHint(tab);
  }
  if ([row.provider, row.harness, row.source].contains('copilot') &&
      !(availability?.isAvailable('copilot') ?? false)) {
    return 'Connect Copilot in the desktop app to use it here.';
  }
  if (row.kind == 'agent' && !row.available) {
    return 'This agent is unavailable — its base model is not registered on '
        'the desktop app.';
  }
  final harness = modelRowHarness(row);
  if (lockedHarness != null && harness != lockedHarness) {
    return 'This chat is running on ${modelProviderLabel(lockedHarness)}. '
        'Start a new chat to use ${modelProviderLabel(harness)} models.';
  }
  final signedIn = switch (row.provider) {
    'claude' => availability?.claude,
    'codex' => availability?.codex,
    'ollama' => availability?.ollama,
    _ => null,
  };
  if (row.source != 'ai-gateway' && signedIn == false) {
    return '${modelProviderLabel(row.provider)} is not signed in on the '
        'desktop app.';
  }
  if (modelLibraryUnlockHint(row.unavailableReason) case final hint?) {
    return hint;
  }
  if (!row.available) return 'This model is unavailable.';
  return null;
}

String? modelLibrarySignInLock(String? access) => switch (access) {
  'needs_sign_in' || 'needs_sign_in_then_purchase' => access,
  _ => null,
};

String? modelLibraryUnlockLabel(String? lock) =>
    modelLibraryUnlockHint(lock) == null ? null : 'Sign in';

String? modelLibraryUnlockHint(String? lock) => switch (lock) {
  'needs_sign_in' => 'Unlock with sign-in',
  'needs_sign_in_then_purchase' => 'Unlock with sign-in and a credits purchase',
  _ => null,
};

typedef ModelAutoRow = ({bool selected, String? reason});

ModelAutoRow? modelAutoRow({
  required bool selected,
  required ModelRoutingAvailability availability,
  required List<ModelOption> rows,
  required ProviderAvailability? providerAvailability,
  required String? lockedHarness,
}) {
  if (availability == ModelRoutingAvailability.hidden) {
    return selected ? (selected: true, reason: null) : null;
  }
  final candidates = rows.where(
    (row) =>
        row.kind != 'agent' &&
        modelRowDisabledReason(
              row,
              availability: providerAvailability,
              lockedHarness: lockedHarness,
            ) ==
            null,
  );
  return (
    selected: selected,
    reason: switch (availability) {
      ModelRoutingAvailability.loading => 'Checking credits…',
      ModelRoutingAvailability.noCredits => 'Runs on credits',
      _ when candidates.length < 2 => 'Needs two or more models',
      _ => null,
    },
  );
}

List<ModelPickerSection> modelPickerSections(
  List<ModelOption> rows,
  ModelPickerTab tab,
) {
  final shown = tab == ModelPickerTab.all
      ? rows
      : rows.where((row) => modelRowTab(row) == tab).toList();
  final agents = shown.where((row) => row.kind == 'agent').toList();
  final models = shown.where((row) => row.kind != 'agent').toList();
  final sections = <ModelPickerSection>[
    if (agents.isNotEmpty)
      ModelPickerSection(key: 'agents', title: 'Agents', rows: _sorted(agents)),
  ];
  if (tab == ModelPickerTab.all) return sections..addAll(_byVendor(models));
  final native = tab == ModelPickerTab.other
      ? models
      : models
            .where((row) => (row.source ?? row.provider) == tab.name)
            .toList();
  final borrowed = models.where((row) => !native.contains(row)).toList();
  sections.addAll(_byVendor(native));
  if (borrowed.isNotEmpty) {
    sections.add(
      _section('other-supported', 'Other supported models', borrowed),
    );
  }
  return sections;
}

List<ModelPickerSection> modelPickerSearch(
  List<ModelOption> rows,
  String query,
) {
  final scored =
      <(ModelOption, double)>[
        for (final row in rows)
          if (fuzzyModelScore(row, query) case final score when score.isFinite)
            (row, score),
      ]..sort((a, b) {
        final byScore = a.$2.compareTo(b.$2);
        return byScore != 0 ? byScore : a.$1.label.compareTo(b.$1.label);
      });
  return [
    for (final tab in ModelPickerTab.values.skip(1))
      if (scored.where((entry) => modelRowTab(entry.$1) == tab).toList()
          case final matches when matches.isNotEmpty)
        ModelPickerSection(
          key: 'search-${tab.name}',
          title: tab.label,
          rows: [for (final entry in matches) entry.$1],
        ),
  ];
}

double fuzzyModelScore(ModelOption row, String query) {
  final needle = query.trim().toLowerCase();
  if (needle.isEmpty) return 0;
  final haystack = '${row.label} ${row.id} ${row.vendor ?? ''}'.toLowerCase();
  final contiguous = haystack.indexOf(needle);
  if (contiguous >= 0) return contiguous.toDouble();
  var cursor = 0;
  var gaps = 0;
  for (final char in needle.split('')) {
    final found = haystack.indexOf(char, cursor);
    if (found < 0) return double.infinity;
    gaps += found - cursor;
    cursor = found + 1;
  }
  return 100.0 + gaps;
}

(String, String) _sectionOf(ModelOption row) {
  if (row.provider == 'cursor' &&
      (row.source == null || row.source == 'cursor')) {
    return ('provider:cursor', 'Cursor');
  }
  final vendor = row.vendor?.trim().toLowerCase() ?? '';
  if (vendor.isNotEmpty) return ('vendor:$vendor', modelVendorLabel(vendor));
  if (row.provider == 'ollama') return ('provider:ollama', 'Ollama');
  return ('vendor:unclaimed', 'Other models');
}

List<ModelPickerSection> _byVendor(List<ModelOption> rows) {
  final grouped = <(String, String), List<ModelOption>>{};
  for (final row in rows) {
    grouped.putIfAbsent(_sectionOf(row), () => []).add(row);
  }
  final sections = [
    for (final MapEntry(key: (key, title), value: members) in grouped.entries)
      _section(key, title, members),
  ];
  sections.sort((a, b) {
    final byOrder = _minOrder(a).compareTo(_minOrder(b));
    return byOrder != 0 ? byOrder : a.title.compareTo(b.title);
  });
  return sections;
}

ModelPickerSection _section(String key, String title, List<ModelOption> rows) {
  final sorted = _sorted(rows);
  return ModelPickerSection(
    key: key,
    title: title,
    rows: sorted.where((row) => !row.showMoreOnly).toList(growable: false),
    legacy: sorted.where((row) => row.showMoreOnly).toList(growable: false),
  );
}

double _order(ModelOption row) => row.sortOrder ?? double.maxFinite;

double _minOrder(ModelPickerSection section) => [
  ...section.rows,
  ...section.legacy,
].map(_order).fold(double.maxFinite, (a, b) => a < b ? a : b);

List<ModelOption> _sorted(List<ModelOption> rows) => [...rows]
  ..sort((a, b) {
    final byOrder = _order(a).compareTo(_order(b));
    return byOrder != 0 ? byOrder : a.label.compareTo(b.label);
  });
