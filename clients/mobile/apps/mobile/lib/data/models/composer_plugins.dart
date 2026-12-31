library;

enum ComposerPluginKind {
  collection('collectionIds'),
  plugin('pluginRefs'),
  skill('skillRefs'),
  mcpServer('mcpServerRefs');

  const ComposerPluginKind(this.selectionKey);

  final String selectionKey;
}

enum ComposerPluginProvider { claude, codex }

ComposerPluginProvider? composerPluginProviderOf(String? providerType) =>
    switch (providerType) {
      'claude' || 'ollama' => ComposerPluginProvider.claude,
      'codex' => ComposerPluginProvider.codex,
      _ => null,
    };

final class ComposerPluginItem {
  const ComposerPluginItem({
    required this.kind,
    required this.ref,
    required this.name,
    this.description = '',
    this.claudeSupported,
    this.codexSupported,
  });

  final ComposerPluginKind kind;

  final Map<String, String> ref;
  final String name;
  final String description;

  final bool? claudeSupported;
  final bool? codexSupported;

  String get key => '${kind.name}:${ref.values.join('/')}';

  bool supports(ComposerPluginProvider? provider) => switch (provider) {
    ComposerPluginProvider.claude => claudeSupported ?? true,
    ComposerPluginProvider.codex => codexSupported ?? true,
    null => true,
  };
}

final class ComposerPluginCatalog {
  const ComposerPluginCatalog({required this.items});

  final List<ComposerPluginItem> items;

  List<ComposerPluginItem> itemsOf(ComposerPluginKind kind) => [
    for (final item in items)
      if (item.kind == kind) item,
  ];

  factory ComposerPluginCatalog.fromJson(Object? json) {
    if (json is! Map<String, dynamic>) {
      throw const FormatException('Missing plugin catalog');
    }
    List<Map<String, dynamic>> rows(String key) {
      final value = json[key];
      if (value == null) return const [];
      if (value is! List) throw FormatException('Invalid plugin catalog $key');
      return [
        for (final row in value)
          if (row is Map<String, dynamic>) row,
      ];
    }

    String? text(Map<String, dynamic> row, String key) => switch (row[key]) {
      final String value when value.isNotEmpty => value,
      _ => null,
    };

    bool? flag(Map<String, dynamic> row, String key) => switch (row[key]) {
      final bool value => value,
      _ => null,
    };

    ComposerPluginItem? item(
      ComposerPluginKind kind,
      Map<String, dynamic> row,
      List<String> refKeys,
      List<String> nameKeys,
    ) {
      final ref = <String, String>{};
      for (final key in refKeys) {
        final value = text(row, key);
        if (value == null) return null;
        ref[key] = value;
      }
      return ComposerPluginItem(
        kind: kind,
        ref: ref,
        name:
            nameKeys.map((key) => text(row, key)).nonNulls.firstOrNull ??
            ref.values.last,
        description: text(row, 'description') ?? '',
        claudeSupported: flag(row, 'claudeSupported'),
        codexSupported: flag(row, 'codexSupported'),
      );
    }

    return ComposerPluginCatalog(
      items: [
        for (final row in rows('collections'))
          ?item(
            ComposerPluginKind.collection,
            row,
            const ['id'],
            const ['name'],
          ),
        for (final row in rows('plugins'))
          ?item(
            ComposerPluginKind.plugin,
            row,
            const ['marketplaceId', 'pluginName'],
            const ['name'],
          ),
        for (final row in rows('skills'))
          ?item(
            ComposerPluginKind.skill,
            row,
            const ['sourceId', 'skillName'],
            const ['name'],
          ),
        for (final row in rows('mcpServers'))
          ?item(
            ComposerPluginKind.mcpServer,
            row,
            const ['serverId', 'configId'],
            const ['serverName', 'configName'],
          ),
      ],
    );
  }
}

Map<String, Object?> normalizePluginSelections(
  Map<String, Object?>? selections,
) {
  final next = <String, Object?>{...?selections};
  List<Object?> list(String key) {
    final value = next[key];
    if (value == null) return [];
    if (value is! List) throw FormatException('Invalid $key');
    return List.of(value);
  }

  next['collectionIds'] = {
    ...list('collectionIds'),
    ...list('bundleIds'),
  }.toList();
  next.remove('bundleIds');
  next['skillRefs'] = list('skillRefs');
  next['pluginRefs'] = list('pluginRefs');
  if (next.containsKey('mcpServerRefs')) {
    next['mcpServerRefs'] = list('mcpServerRefs');
  }
  return next;
}

bool selectionRefsName(List<Object?> refs, Map<String, String> ref) => refs.any(
  (entry) =>
      entry is Map &&
      ref.entries.every((field) => entry[field.key] == field.value),
);

bool _holds(List<Object?> list, ComposerPluginItem item) =>
    item.kind == ComposerPluginKind.collection
    ? list.contains(item.ref['id'])
    : selectionRefsName(list, item.ref);

bool pluginSelectionsContain(
  Map<String, Object?>? selections,
  ComposerPluginItem item,
) => _holds(
  normalizePluginSelections(selections)[item.kind.selectionKey]
          as List<Object?>? ??
      const [],
  item,
);

Map<String, Object?> withPluginSelection(
  Map<String, Object?>? selections,
  ComposerPluginItem item, {
  required bool on,
}) {
  final next = normalizePluginSelections(selections);
  final key = item.kind.selectionKey;
  final list = next[key] as List<Object?>? ?? [];
  final value = item.kind == ComposerPluginKind.collection
      ? item.ref['id']
      : item.ref;
  if (on) {
    next[key] = _holds(list, item) ? list : [...list, value];
  } else {
    next[key] = [
      for (final entry in list)
        if (!_holds([entry], item)) entry,
    ];
  }
  return next;
}
