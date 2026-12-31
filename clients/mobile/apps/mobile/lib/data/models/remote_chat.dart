library;

import 'chat_tab_item.dart';

import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/chat_attachment.dart';

export 'package:mobile/data/models/chat_message.dart';

export 'package:mobile/data/models/chat_attachment.dart';

enum RemoteChatScope {
  worktree('worktree'),
  standalone('standalone');

  const RemoteChatScope(this.wire);

  final String wire;

  static RemoteChatScope? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

enum RemoteChatTurnPhase {
  idle('idle'),
  background('background'),
  foreground('foreground');

  const RemoteChatTurnPhase(this.wire);

  final String wire;

  static RemoteChatTurnPhase? fromWire(Object? wire) {
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

class RemoteChatMessage extends ChatMessage {
  const RemoteChatMessage({
    required super.messageId,
    required super.chatId,
    required super.role,
    required super.status,
    required super.text,
    this.scope,
    super.parts,
    super.occurredAt,
    super.attachments,
    super.delivery,
    super.deliveryNote,
    super.watcherFired,
    super.continuesTurn,
    this.updatedAt,
    this.orderingAt,
  });

  final RemoteChatScope? scope;

  final DateTime? updatedAt;

  final DateTime? orderingAt;
  @override
  DateTime? get positionAt => orderingAt ?? occurredAt;

  factory RemoteChatMessage.fromWireJson(Map<String, dynamic> json) {
    final updatedAtMs = json['updatedAtMs'];
    final parts = _parseParts(json['parts']);
    return RemoteChatMessage(
      messageId: _stringValue(json['messageId']),
      chatId: _stringValue(json['chatId']),
      scope: RemoteChatScope.fromWire(_stringOrNull(json['scope'])),
      role: ChatRole.fromWire(_stringOrNull(json['role'])),
      status: ChatMessageStatus.fromWire(_stringOrNull(json['status'])),
      text: _stringValue(json['text']),
      parts: parts,
      occurredAt: _dateTimeFromEpochMilliseconds(json['createdAtMs']),
      updatedAt: updatedAtMs is num && updatedAtMs > 0
          ? _dateTimeFromEpochMilliseconds(updatedAtMs)
          : null,
      attachments: ChatMessageAttachment.listFromJson(json['attachments']),
      watcherFired: ChatWatcherFiredInfo.read(json['watcherFired'], parts),
      continuesTurn: json['continuesTurn'] == true,
    );
  }

  factory RemoteChatMessage.fromViewJson(Map<String, dynamic> json) {
    final occurredAt = _stringOrNull(json['occurredAt']);
    final parts = _parseParts(json['parts']);
    return RemoteChatMessage(
      messageId: _stringValue(json['localMessageId']),
      chatId: _stringValue(json['localChatId']),
      scope: RemoteChatScope.fromWire(_stringOrNull(json['scope'])),
      role: ChatRole.fromWire(_stringOrNull(json['role'])),
      status: ChatMessageStatus.fromWire(_stringOrNull(json['status'])),
      text: _stringValue(json['content']),
      parts: parts,
      occurredAt: occurredAt == null ? null : DateTime.tryParse(occurredAt),
      attachments: ChatMessageAttachment.listFromJson(json['attachments']),
      watcherFired: ChatWatcherFiredInfo.read(json['watcherFired'], parts),
      continuesTurn: json['continuesTurn'] == true,
    );
  }

  static List<ChatPart> _parseParts(Object? value) {
    if (value is! List) return const [];
    return value
        .whereType<Map<String, dynamic>>()
        .map(ChatPart.fromJson)
        .toList(growable: false);
  }

  RemoteChatMessage withAttachments(List<ChatMessageAttachment> attachments) =>
      _copyWith(attachments: attachments);

  RemoteChatMessage withOrderingAt(DateTime? orderingAt) =>
      _copyWith(orderingAt: orderingAt);

  RemoteChatMessage withUpdatedAt(DateTime? updatedAt) => RemoteChatMessage(
    messageId: messageId,
    chatId: chatId,
    role: role,
    status: status,
    text: text,
    scope: scope,
    parts: parts,
    occurredAt: occurredAt,
    updatedAt: updatedAt,
    orderingAt: positionAt,
    attachments: attachments,
    delivery: delivery,
    deliveryNote: deliveryNote,
    watcherFired: watcherFired,
    continuesTurn: continuesTurn,
  );

  RemoteChatMessage _copyWith({
    List<ChatMessageAttachment>? attachments,
    DateTime? orderingAt,
  }) => RemoteChatMessage(
    messageId: messageId,
    chatId: chatId,
    role: role,
    status: status,
    text: text,
    scope: scope,
    parts: parts,
    occurredAt: occurredAt,
    updatedAt: updatedAt,
    orderingAt: orderingAt ?? positionAt,
    attachments: attachments ?? this.attachments,
    delivery: delivery,
    deliveryNote: deliveryNote,
    watcherFired: watcherFired,
    continuesTurn: continuesTurn,
  );
}

class RemoteQueuedMessage {
  const RemoteQueuedMessage({
    required this.id,
    required this.text,
    required this.origin,
    required this.enqueuedAtMs,
  });

  final String id;
  final String text;
  final String origin;
  final int enqueuedAtMs;

  factory RemoteQueuedMessage.fromJson(Map<String, dynamic> json) {
    final enqueuedAtMs = json['enqueuedAtMs'];
    return RemoteQueuedMessage(
      id: _stringValue(json['id']),
      text: _stringValue(json['text']),
      origin: _stringValue(json['origin']),
      enqueuedAtMs: enqueuedAtMs is num ? enqueuedAtMs.toInt() : 0,
    );
  }

  static List<RemoteQueuedMessage>? listOrNullFromJson(Object? value) {
    if (value is! List) return null;
    return [
      for (final item in value)
        if (item is Map<String, dynamic>) RemoteQueuedMessage.fromJson(item),
    ];
  }
}

class RemoteChatSummary implements ChatTabItem {
  final bool? hasUnread;
  const RemoteChatSummary({
    required this.chatId,
    required this.scope,
    required this.title,
    this.description,
    this.workspaceLocalId,
    this.worktreeLocalId,
    this.order,
    this.createdAt,
    this.lastMessageAt,
    this.modelLabel,
    this.providerType,
    this.active,
    this.model,
    this.planMode,
    this.thinkingLevel,
    this.fastMode,
    this.speed,
    this.providerAvailability,
    this.availableModels = const [],
    this.modelCatalogProjected = false,
    this.pendingQuestions,
    this.queuedMessages,
    this.hasUnread,
    this.turnActive,
    this.turnElapsedMs,
    this.turnPhase,
    this.backgroundTasks,
    this.backgroundDelegations,
    this.executionHarness,
    this.modelHarnessLocked,
    this.modelAuto = false,
    this.modelRoutingSupported = false,
    this.pluginSelectionsDetail,
  });

  final bool? turnActive;

  final int? turnElapsedMs;

  final RemoteChatTurnPhase? turnPhase;

  final int? backgroundTasks;

  final int? backgroundDelegations;

  @override
  final String chatId;
  final RemoteChatScope? scope;
  final String title;
  final String? description;

  @override
  String get displayTitle => description ?? title;

  final String? workspaceLocalId;

  final String? worktreeLocalId;

  final int? order;

  final String? createdAt;

  final String? lastMessageAt;
  final String? modelLabel;
  final String? providerType;

  final bool? active;

  final String? model;

  final bool? planMode;

  final String? thinkingLevel;

  final bool? fastMode;

  final String? speed;

  static const _speeds = {'standard', 'fast', 'ultrafast'};

  final ProviderAvailability? providerAvailability;

  final List<ModelOption> availableModels;

  final bool modelCatalogProjected;

  bool get hasProjectedModelCatalog =>
      modelCatalogProjected || availableModels.isNotEmpty;

  final List<AskUserQuestionState>? pendingQuestions;

  final List<RemoteQueuedMessage>? queuedMessages;

  final String? executionHarness;

  final bool? modelHarnessLocked;

  final bool modelAuto;

  final bool modelRoutingSupported;

  final Map<String, Object?>? pluginSelectionsDetail;

  factory RemoteChatSummary.fromJson(Map<String, dynamic> json) {
    final order = json['order'];
    final turnElapsedMs = json['turnElapsedMs'];
    return RemoteChatSummary(
      chatId: _stringValue(json['chatId']),
      scope: RemoteChatScope.fromWire(_stringOrNull(json['scope'])),
      title: _stringValue(json['title'], fallback: 'Untitled chat'),
      description: json['description'] is String
          ? json['description'] as String
          : null,
      workspaceLocalId: _stringOrNull(json['workspaceLocalId']),
      worktreeLocalId: _stringOrNull(json['worktreeLocalId']),
      order: order is num ? order.toInt() : null,
      createdAt: _stringOrNull(json['createdAt']),
      lastMessageAt: _stringOrNull(json['lastMessageAt']),
      modelLabel: _stringOrNull(json['modelLabel']),
      providerType: _stringOrNull(json['providerType']),
      active: _boolOrNull(json['active']),
      hasUnread: _boolOrNull(json['hasUnread']),
      turnActive: _boolOrNull(json['turnActive']),
      turnElapsedMs:
          turnElapsedMs is num && turnElapsedMs.isFinite && turnElapsedMs >= 0
          ? turnElapsedMs.toInt()
          : null,
      turnPhase: RemoteChatTurnPhase.fromWire(json['turnPhase']),
      backgroundTasks: _countOrNull(json['backgroundTasks']),
      backgroundDelegations: _countOrNull(json['backgroundDelegations']),
      model: _stringOrNull(json['model']),
      planMode: _boolOrNull(json['planMode']),
      thinkingLevel: _stringOrNull(json['thinkingLevel']),
      fastMode: _boolOrNull(json['fastMode']),
      speed: switch (json['speed']) {
        final String speed when _speeds.contains(speed) => speed,
        _ => null,
      },
      providerAvailability: ProviderAvailability.maybeFromJson(
        json['providerAvailability'],
      ),
      availableModels: ModelOption.listFromJson(json['availableModels']),
      modelCatalogProjected: json['availableModels'] is List,
      pendingQuestions: AskUserQuestionState.listOrNullFromJson(
        json['pendingQuestions'],
      ),
      queuedMessages: RemoteQueuedMessage.listOrNullFromJson(
        json['queuedMessages'],
      ),
      executionHarness: _stringOrNull(json['executionHarness']),
      modelHarnessLocked: _boolOrNull(json['modelHarnessLocked']),
      modelAuto: json['modelSelectionMode'] == 'auto',
      modelRoutingSupported: json['modelRoutingSupported'] == true,
      pluginSelectionsDetail: switch (json['pluginSelectionsDetail']) {
        final Map<String, dynamic> detail => Map.unmodifiable(detail),
        _ => null,
      },
    );
  }

  RemoteChatSummary withUnread(bool unread) => RemoteChatSummary(
    chatId: chatId,
    scope: scope,
    title: title,
    description: description,
    workspaceLocalId: workspaceLocalId,
    worktreeLocalId: worktreeLocalId,
    order: order,
    createdAt: createdAt,
    lastMessageAt: lastMessageAt,
    modelLabel: modelLabel,
    providerType: providerType,
    active: active,
    hasUnread: unread,
    turnActive: turnActive,
    turnElapsedMs: turnElapsedMs,
    turnPhase: turnPhase,
    backgroundTasks: backgroundTasks,
    backgroundDelegations: backgroundDelegations,
    model: model,
    planMode: planMode,
    thinkingLevel: thinkingLevel,
    fastMode: fastMode,
    speed: speed,
    providerAvailability: providerAvailability,
    availableModels: availableModels,
    modelCatalogProjected: modelCatalogProjected,
    pendingQuestions: pendingQuestions,
    queuedMessages: queuedMessages,
    executionHarness: executionHarness,
    modelHarnessLocked: modelHarnessLocked,
    modelAuto: modelAuto,
    modelRoutingSupported: modelRoutingSupported,
    pluginSelectionsDetail: pluginSelectionsDetail,
  );

  RemoteChatSummary inheritPendingQuestions(RemoteChatSummary? previous) {
    final inheritedQuestions = pendingQuestions ?? previous?.pendingQuestions;
    final inheritedQueue = queuedMessages ?? previous?.queuedMessages;
    if (identical(inheritedQuestions, pendingQuestions) &&
        identical(inheritedQueue, queuedMessages)) {
      return this;
    }
    return RemoteChatSummary(
      chatId: chatId,
      scope: scope,
      title: title,
      description: description,
      workspaceLocalId: workspaceLocalId,
      worktreeLocalId: worktreeLocalId,
      order: order,
      createdAt: createdAt,
      lastMessageAt: lastMessageAt,
      modelLabel: modelLabel,
      providerType: providerType,
      active: active,
      hasUnread: hasUnread,
      turnActive: turnActive,
      turnElapsedMs: turnElapsedMs,
      turnPhase: turnPhase,
      backgroundTasks: backgroundTasks,
      backgroundDelegations: backgroundDelegations,
      model: model,
      planMode: planMode,
      thinkingLevel: thinkingLevel,
      fastMode: fastMode,
      speed: speed,
      providerAvailability: providerAvailability,
      availableModels: availableModels,
      modelCatalogProjected: modelCatalogProjected,
      pendingQuestions: inheritedQuestions,
      queuedMessages: inheritedQueue,
      executionHarness: executionHarness,
      modelHarnessLocked: modelHarnessLocked,
      modelAuto: modelAuto,
      modelRoutingSupported: modelRoutingSupported,
      pluginSelectionsDetail: pluginSelectionsDetail,
    );
  }
}

sealed class RemoteChatTarget {
  const RemoteChatTarget();

  RemoteChatScope get scope;

  String? get chatId;
}

final class RemoteWorktreeChatTarget extends RemoteChatTarget {
  const RemoteWorktreeChatTarget({
    required this.workspaceLocalId,
    required this.worktreeLocalId,
    this.chatId,
  });

  final String workspaceLocalId;
  final String worktreeLocalId;
  @override
  final String? chatId;

  @override
  RemoteChatScope get scope => RemoteChatScope.worktree;
}

final class RemoteStandaloneChatTarget extends RemoteChatTarget {
  const RemoteStandaloneChatTarget({required this.chatId, this.projectLocalId});

  @override
  final String chatId;

  @override
  RemoteChatScope get scope => RemoteChatScope.standalone;

  final String? projectLocalId;
}

class RemoteChatSendOptions {
  const RemoteChatSendOptions({
    this.userMessageId,
    this.model,
    this.providerType,
    this.executionHarness,
    this.planMode,
    this.thinkingLevel,
    this.fastMode,
    this.inputMode,
    this.attachments,
  });

  final String? userMessageId;
  final String? model;
  final String? providerType;

  final String? executionHarness;
  final bool? planMode;
  final String? thinkingLevel;
  final bool? fastMode;

  final String? inputMode;

  final List<ChatAttachmentRef>? attachments;

  bool get isEmpty =>
      userMessageId == null &&
      model == null &&
      providerType == null &&
      executionHarness == null &&
      planMode == null &&
      thinkingLevel == null &&
      fastMode == null &&
      inputMode == null &&
      attachments == null;

  RemoteChatSendOptions copyWith({
    String? userMessageId,
    String? inputMode,
    List<ChatAttachmentRef>? attachments,
  }) => RemoteChatSendOptions(
    userMessageId: userMessageId ?? this.userMessageId,
    model: model,
    providerType: providerType,
    executionHarness: executionHarness,
    planMode: planMode,
    thinkingLevel: thinkingLevel,
    fastMode: fastMode,
    inputMode: inputMode ?? this.inputMode,
    attachments: attachments ?? this.attachments,
  );

  RemoteChatSendOptions withoutModelSelection() => RemoteChatSendOptions(
    userMessageId: userMessageId,
    planMode: planMode,
    thinkingLevel: thinkingLevel,
    fastMode: fastMode,
    inputMode: inputMode,
    attachments: attachments,
  );
}

class RemoteChatHistoryChunk {
  const RemoteChatHistoryChunk({required this.messages, this.nextCursor});

  final List<RemoteChatMessage> messages;
  final String? nextCursor;
}

class RemoteChatSendResult {
  const RemoteChatSendResult({
    required this.commandId,
    this.chatId,
    this.queuedWhileReconnecting = false,
  });

  final String commandId;

  final String? chatId;

  final bool queuedWhileReconnecting;

  factory RemoteChatSendResult.fromJson(Map<String, dynamic> json) =>
      RemoteChatSendResult(
        commandId: _stringValue(json['commandId']),
        chatId: _stringOrNull(json['chatId']),
        queuedWhileReconnecting:
            _boolOrNull(json['queuedWhileReconnecting']) ?? false,
      );
}

String? _stringOrNull(Object? value) => value is String ? value : null;

String _stringValue(Object? value, {String fallback = ''}) =>
    _stringOrNull(value) ?? fallback;

bool? _boolOrNull(Object? value) => value is bool ? value : null;

const int _maxDateTimeEpochMilliseconds = 8640000000000000;

DateTime? _dateTimeFromEpochMilliseconds(Object? value) {
  if (value is! num || !value.isFinite) return null;
  if (value < -_maxDateTimeEpochMilliseconds ||
      value > _maxDateTimeEpochMilliseconds) {
    return null;
  }
  return DateTime.fromMillisecondsSinceEpoch(value.toInt());
}

int? _countOrNull(Object? value) =>
    value is num && value.isFinite && value >= 0 ? value.toInt() : null;
