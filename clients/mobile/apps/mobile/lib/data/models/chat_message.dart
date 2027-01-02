library;

import 'dart:convert';
import 'agent_catalog_selection.dart';

enum ChatRole {
  user('user'),
  assistant('assistant'),
  system('system');

  const ChatRole(this.wire);

  final String wire;

  static ChatRole? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

enum ChatMessageStatus {
  streaming('streaming'),
  complete('complete'),
  failed('failed'),
  cancelled('cancelled');

  const ChatMessageStatus(this.wire);

  final String wire;

  static ChatMessageStatus? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

enum ChatDelivery { notSent, uncertain }

typedef ChatOutputRef = ({
  String toolUseId,
  String messageId,
  int byteLength,
  String sha256,
  String encoding,
});

class ChatPart {
  const ChatPart({
    required this.kind,
    this.toolFamily,
    this.data,
    this.fullOutput,
  });

  final String kind;

  final String? toolFamily;

  final Map<String, dynamic>? data;

  final ChatOutputRef? fullOutput;

  factory ChatPart.fromJson(Map<String, dynamic> json) {
    final rawData = json['data'];
    return ChatPart(
      kind: _stringValue(json['kind'], fallback: 'unknown'),
      toolFamily: _stringOrNull(json['toolFamily']),
      data: rawData is Map<String, dynamic> ? rawData : null,
    );
  }

  String? get toolName {
    final name =
        _stringOrNull(data?['toolName']) ?? _stringOrNull(data?['name']);
    return name != null && name.isNotEmpty ? name : null;
  }

  String? get thinkingText {
    final text =
        _stringOrNull(data?['text']) ?? _stringOrNull(data?['thinking']);
    return text != null && text.trim().isNotEmpty ? text : null;
  }

  String? get toolUseId => _stringOrNull(data?['toolUseId']);

  String? get toolInput {
    final input = data?['input'];
    if (input is String) return input.isEmpty ? null : input;
    if (input == null) return null;
    try {
      return jsonEncode(input);
    } on Object {
      return input.toString();
    }
  }

  String? get toolOutput {
    final output = _stringOrNull(data?['output']);
    return output != null && output.trim().isNotEmpty ? output : null;
  }

  bool get isToolError => data?['isError'] == true;

  String get displayLabel {
    final name = toolName;
    if (name != null) return name;
    final family = toolFamily;
    if (family != null && family.isNotEmpty && family != 'unknown') {
      return family;
    }
    return kind == 'tool_use' || kind == 'tool_result' ? 'Tool' : kind;
  }
}

class AskUserQuestion {
  const AskUserQuestion({
    this.id,
    this.header,
    required this.question,
    this.options = const [],
    this.multiSelect = false,
    this.optionDescriptions = const [],
    this.allowOther = true,
    this.secret = false,
  });

  final String? id;

  final String? header;
  final String question;

  final List<String> options;
  final bool multiSelect;

  final List<String> optionDescriptions;

  final bool allowOther;

  final bool secret;

  factory AskUserQuestion.fromJson(Map<String, dynamic> json) =>
      AskUserQuestion(
        id: _stringOrNull(json['id']),
        header: _stringOrNull(json['header']),
        question: _stringValue(json['question']),
        options: _stringList(json['options']),
        multiSelect: _boolOrNull(json['multiSelect']) ?? false,
        optionDescriptions: _stringList(json['optionDescriptions']),
        allowOther: _boolOrNull(json['allowOther']) ?? true,
        secret: _boolOrNull(json['secret']) ?? false,
      );
}

class AskUserQuestionAnswer {
  const AskUserQuestionAnswer({
    this.questionId,
    required this.question,
    this.selectedOptions = const [],
    this.freeformText,
  });

  final String? questionId;
  final String question;
  final List<String> selectedOptions;
  final String? freeformText;

  factory AskUserQuestionAnswer.fromJson(Map<String, dynamic> json) =>
      AskUserQuestionAnswer(
        questionId: _stringOrNull(json['questionId']),
        question: _stringValue(json['question']),
        selectedOptions: _stringList(json['selectedOptions']),
        freeformText: _stringOrNull(json['freeformText']),
      );

  Map<String, dynamic> toJson() => {
    'questionId': ?questionId,
    'question': question,
    'selectedOptions': selectedOptions,
    'freeformText': ?freeformText,
  };
}

class AskUserQuestionState {
  const AskUserQuestionState({
    required this.requestId,
    this.toolUseId,
    this.questions = const [],
    this.answered = false,
    this.answers = const [],
  });

  final String requestId;

  final String? toolUseId;
  final List<AskUserQuestion> questions;
  final bool answered;

  final List<AskUserQuestionAnswer> answers;

  factory AskUserQuestionState.fromJson(Map<String, dynamic> json) {
    final questions = json['questions'];
    final answers = json['answers'];
    return AskUserQuestionState(
      requestId: _stringValue(json['requestId']),
      toolUseId: _stringOrNull(json['toolUseId']),
      questions: questions is List
          ? questions
                .whereType<Map<String, dynamic>>()
                .map(AskUserQuestion.fromJson)
                .toList(growable: false)
          : const [],
      answered: _boolOrNull(json['answered']) ?? false,
      answers: answers is List
          ? answers
                .whereType<Map<String, dynamic>>()
                .map(AskUserQuestionAnswer.fromJson)
                .toList(growable: false)
          : const [],
    );
  }

  static List<AskUserQuestionState>? listOrNullFromJson(Object? value) =>
      value is List
      ? value
            .whereType<Map<String, dynamic>>()
            .map(AskUserQuestionState.fromJson)
            .toList(growable: false)
      : null;
}

class ChatMessageAttachment {
  const ChatMessageAttachment({
    required this.attachmentId,
    required this.filename,
    required this.mediaType,
    this.size,
  });

  final String attachmentId;
  final String filename;
  final String mediaType;
  final int? size;

  static ChatMessageAttachment? fromJsonOrNull(Object? value) {
    if (value is! Map<String, dynamic>) return null;
    final attachmentId = _stringOrNull(value['attachmentId']);
    final filename = _stringOrNull(value['filename']);
    final mediaType = _stringOrNull(value['mediaType']);
    if (attachmentId == null || attachmentId.isEmpty) return null;
    if (filename == null || filename.isEmpty) return null;
    if (mediaType == null || mediaType.isEmpty) return null;
    final size = value['size'];
    return ChatMessageAttachment(
      attachmentId: attachmentId,
      filename: filename,
      mediaType: mediaType,
      size: size is num ? size.toInt() : null,
    );
  }

  static List<ChatMessageAttachment> listFromJson(Object? value) {
    if (value is! List) return const [];
    final seen = <String>{};
    return [
      for (final entry in value)
        if (fromJsonOrNull(entry) case final attachment?)
          if (seen.add(attachment.attachmentId)) attachment,
    ];
  }
}

class ChatWatcherFiredInfo {
  const ChatWatcherFiredInfo({required this.kind, this.combinedWatchers});

  final String kind;

  final List<ChatWatcherFiredEntry>? combinedWatchers;

  bool get isMerged => combinedWatchers?.isNotEmpty ?? false;

  static ChatWatcherFiredInfo? fromJsonOrNull(Object? value) {
    if (value is! Map<String, dynamic>) return null;
    final kind = value['kind'];
    if (kind is! String) return null;
    if (!value.containsKey('combinedWatchers')) {
      return ChatWatcherFiredInfo(kind: kind);
    }
    final combined = value['combinedWatchers'];
    if (combined is! List) return null;
    final entries = <ChatWatcherFiredEntry>[];
    for (final entry in combined) {
      if (entry is! Map<String, dynamic>) return null;
      final (entryKind, text) = (entry['kind'], entry['text']);
      if (entryKind is! String || text is! String) return null;
      entries.add(ChatWatcherFiredEntry(kind: entryKind, text: text));
    }
    return ChatWatcherFiredInfo(
      kind: kind,
      combinedWatchers: List.unmodifiable(entries),
    );
  }

  static ChatWatcherFiredInfo? read(Object? topLevel, List<ChatPart> parts) {
    if (fromJsonOrNull(topLevel) case final marker?) return marker;
    for (final part in parts) {
      if (part.kind != 'prompt_source') continue;
      if (fromJsonOrNull(part.data?['watcherFired']) case final marker?) {
        return marker;
      }
    }
    return null;
  }

  Map<String, Object?> toJson() => {
    'kind': kind,
    'combinedWatchers': ?combinedWatchers
        ?.map((entry) => {'kind': entry.kind, 'text': entry.text})
        .toList(),
  };
}

class ChatWatcherFiredEntry {
  const ChatWatcherFiredEntry({required this.kind, required this.text});

  final String kind;
  final String text;
}

class ChatMessage {
  const ChatMessage({
    required this.messageId,
    required this.chatId,
    required this.role,
    required this.status,
    required this.text,
    this.parts = const [],
    this.occurredAt,
    this.attachments = const [],
    this.delivery,
    this.deliveryNote,
    this.watcherFired,
    this.continuesTurn = false,
  });

  final String messageId;
  final String chatId;
  final ChatRole? role;
  final ChatMessageStatus? status;

  final String text;
  final List<ChatPart> parts;

  final DateTime? occurredAt;

  DateTime? get positionAt => occurredAt;

  final List<ChatMessageAttachment> attachments;

  final ChatDelivery? delivery;

  final String? deliveryNote;

  final ChatWatcherFiredInfo? watcherFired;

  final bool continuesTurn;

  bool get isStreaming => status == ChatMessageStatus.streaming;
}

class ModelOption {
  const ModelOption({
    required this.id,
    required this.label,
    required this.provider,
    required this.kind,
    required this.available,
    this.description,
    this.agentSelection,
    this.vendor,
    this.extraChargeOnly = false,
    this.extraChargeMessage,
    this.supportedThinkingLevels,
    this.thinkingLevels,
    this.harnessThinkingLevels = const {},
    this.harnessProviders = const {},
    this.harnessFastModes = const {},
    this.harnessContextWindows = const {},
    this.isDefault = false,
    this.supportsFastMode,
    this.showMoreOnly = false,
    this.source,
    this.harness,
    this.family,
    this.familyLabel,
    this.contextWindow,
    this.sortOrder,
    this.unavailableReason,
  });

  final bool isDefault;

  final List<String>? supportedThinkingLevels;

  final List<String>? thinkingLevels;

  final Map<String, List<String>> harnessThinkingLevels;
  final Map<String, String> harnessProviders;
  final Map<String, bool> harnessFastModes;
  final Map<String, int> harnessContextWindows;

  ModelOption forExecution({
    required String selection,
    String? executionHarness,
  }) => ModelOption(
    id: selection,
    label: label,
    provider: provider == 'ollama'
        ? provider
        : harnessProviders[executionHarness] ?? executionHarness ?? provider,
    kind: selection.startsWith('agent_model_') ? 'agent' : 'model',
    available: available,
    agentSelection: agentSelection,
    description: description,
    vendor: vendor,
    extraChargeOnly: extraChargeOnly,
    extraChargeMessage: extraChargeMessage,
    supportedThinkingLevels:
        harnessThinkingLevels[executionHarness] ??
        (executionHarness == null || executionHarness == (harness ?? provider)
            ? supportedThinkingLevels
            : null),
    thinkingLevels:
        executionHarness == null || executionHarness == (harness ?? provider)
        ? thinkingLevels
        : null,
    harnessThinkingLevels: harnessThinkingLevels,
    harnessProviders: harnessProviders,
    harnessFastModes: harnessFastModes,
    harnessContextWindows: harnessContextWindows,
    isDefault: isDefault,
    supportsFastMode:
        harnessFastModes[executionHarness] ??
        (executionHarness == null || executionHarness == (harness ?? provider)
            ? supportsFastMode
            : null),
    showMoreOnly: showMoreOnly,
    source: source,
    harness: executionHarness ?? harness,
    family: family,
    familyLabel: familyLabel,
    contextWindow:
        harnessContextWindows[executionHarness] ??
        (executionHarness == null || executionHarness == (harness ?? provider)
            ? contextWindow
            : null),
    sortOrder: sortOrder,
    unavailableReason: unavailableReason,
  );

  static const Set<String> _knownThinkingLevels = {
    'off',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
  };

  final String id;
  final String label;
  final AgentCatalogSelection? agentSelection;

  final String? description;

  final String provider;

  final String? vendor;

  final String kind;

  final bool available;

  final bool extraChargeOnly;
  final String? extraChargeMessage;

  final bool? supportsFastMode;

  final bool showMoreOnly;

  final String? source;

  final String? harness;
  final String? family;
  final String? familyLabel;

  final int? contextWindow;

  final double? sortOrder;

  final String? unavailableReason;

  factory ModelOption.fromJson(Map<String, dynamic> json) => ModelOption(
    id: _stringValue(json['id']),
    label: _stringValue(json['label'], fallback: _stringValue(json['id'])),
    provider: _stringValue(json['provider']),
    kind: _stringValue(json['kind'], fallback: 'model'),
    available: _boolOrNull(json['available']) ?? json['kind'] != 'agent',
    agentSelection: json.containsKey('agentSelection')
        ? AgentCatalogSelection.read(json['agentSelection'])
        : null,
    description: _stringOrNull(json['description']),
    vendor: _stringOrNull(json['vendor']),
    extraChargeOnly: _boolOrNull(json['extraChargeOnly']) ?? false,
    extraChargeMessage: _stringOrNull(json['extraChargeMessage']),
    supportedThinkingLevels: _thinkingLevelsFromJson(
      json['supportedThinkingLevels'],
    ),
    thinkingLevels: _thinkingLevelsFromJson(json['thinkingLevels']),
    harnessThinkingLevels: _harnessThinkingLevelsFromJson(
      json['harnessChoices'],
    ),
    harnessProviders: {
      for (final choice
          in (json['harnessChoices'] is List
                  ? json['harnessChoices'] as List
                  : const [])
              .whereType<Map>())
        if ((choice['harness'], choice['provider']) case (
          final String harness,
          final String provider,
        ))
          harness: provider,
    },
    harnessFastModes: {
      for (final choice
          in (json['harnessChoices'] is List
                  ? json['harnessChoices'] as List
                  : const [])
              .whereType<Map>())
        if ((choice['harness'], choice['supportsFastMode']) case (
          final String harness,
          final bool fast,
        ))
          harness: fast,
    },
    harnessContextWindows: {
      for (final choice
          in (json['harnessChoices'] is List
                  ? json['harnessChoices'] as List
                  : const [])
              .whereType<Map>())
        if ((choice['harness'], choice['contextWindow']) case (
          final String harness,
          final int window,
        ))
          harness: window,
    },
    isDefault: _boolOrNull(json['isDefault']) ?? false,
    supportsFastMode: _boolOrNull(json['supportsFastMode']),
    showMoreOnly: _boolOrNull(json['showMoreOnly']) ?? false,
    source: _stringOrNull(json['source']),
    harness: _stringOrNull(json['harness']),
    family: _stringOrNull(json['family']),
    familyLabel: _stringOrNull(json['familyLabel']),
    contextWindow: switch (json['contextWindow']) {
      final num value when value.isFinite && value > 0 => value.toInt(),
      _ => null,
    },
    sortOrder: switch (json['sortOrder']) {
      final num value when value.isFinite => value.toDouble(),
      _ => null,
    },
    unavailableReason: _stringOrNull(json['unavailableReason']),
  );

  static List<String>? _thinkingLevelsFromJson(Object? value) {
    if (value is! List) return null;
    return List.unmodifiable([
      for (final entry in value)
        if (entry is String && _knownThinkingLevels.contains(entry)) entry,
    ]);
  }

  static Map<String, List<String>> _harnessThinkingLevelsFromJson(
    Object? value,
  ) {
    if (value is! List) return const {};
    return Map.unmodifiable({
      for (final choice in value.whereType<Map<String, dynamic>>())
        if ((
              _stringOrNull(choice['harness']),
              _thinkingLevelsFromJson(choice['supportedThinkingLevels']),
            )
            case (final String harness, final List<String> levels))
          harness: levels,
    });
  }

  static List<ModelOption> listFromJson(Object? value) => value is List
      ? value
            .whereType<Map<String, dynamic>>()
            .map(ModelOption.fromJson)
            .toList(growable: false)
      : const [];
}

class ProviderAvailability {
  const ProviderAvailability({
    this.claude,
    this.codex,
    this.ollama,
    this.cursor,
    this.copilot,
  });

  final bool? claude;
  final bool? codex;
  final bool? ollama;
  final bool? cursor;
  final bool? copilot;

  bool isAvailable(String provider) => switch (provider) {
    'claude' => claude ?? true,
    'codex' => codex ?? true,
    'ollama' => ollama ?? true,
    'cursor' => cursor ?? false,
    'copilot' => copilot ?? false,
    _ => true,
  };

  factory ProviderAvailability.fromJson(Map<String, dynamic> json) =>
      ProviderAvailability(
        claude: _boolOrNull(json['claude']),
        codex: _boolOrNull(json['codex']),
        ollama: _boolOrNull(json['ollama']),
        cursor: _boolOrNull(json['cursor']),
        copilot: _boolOrNull(json['copilot']),
      );

  static ProviderAvailability? maybeFromJson(Object? value) =>
      value is Map<String, dynamic>
      ? ProviderAvailability.fromJson(value)
      : null;
}

String? _stringOrNull(Object? value) => value is String ? value : null;

String _stringValue(Object? value, {String fallback = ''}) =>
    _stringOrNull(value) ?? fallback;

bool? _boolOrNull(Object? value) => value is bool ? value : null;

List<String> _stringList(Object? value) => value is List
    ? value.whereType<String>().toList(growable: false)
    : const [];
