import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/chat_visual.dart';
import 'package:mobile/data/models/turn_timer.dart';
import 'package:mobile/ui/core/chat/view_models/step_runs.dart';
import 'package:mobile/ui/core/chat/view_models/tool_call_display.dart';
import 'package:mobile/ui/core/chat/view_models/turn_grouping.dart';
import 'package:mobile/ui/core/chat/view_models/response_action_target.dart';

sealed class TranscriptRow {
  const TranscriptRow();

  String? get key;
}

final class TranscriptResponseActionsRow extends TranscriptRow {
  const TranscriptResponseActionsRow(this.message, this.target);

  final ChatMessage message;
  final ResponseActionTarget target;

  @override
  String get key => 'response-actions-${target.turnKey}';
}

final class TranscriptMessageRow extends TranscriptRow {
  const TranscriptMessageRow(
    this.message, {
    this.toolResults = const {},
    this.streamingSpinner = true,
    this.parts = true,
    this.words = true,
  });

  final ChatMessage message;

  final bool parts;

  final bool words;

  final Map<String, ToolCallResult> toolResults;

  final bool streamingSpinner;

  @override
  String get key => 'message-${message.messageId}';

  @override
  bool operator ==(Object other) =>
      other is TranscriptMessageRow &&
      identical(other.message, message) &&
      identical(other.toolResults, toolResults) &&
      other.streamingSpinner == streamingSpinner &&
      other.parts == parts &&
      other.words == words;

  @override
  int get hashCode => Object.hash(
    identityHashCode(message),
    identityHashCode(toolResults),
    streamingSpinner,
    parts,
    words,
  );
}

final class TranscriptVisualRow extends TranscriptRow {
  const TranscriptVisualRow(this.visual);

  final ChatVisual visual;

  @override
  String get key => 'visual-${visual.messageId}-${visual.toolUseId}';

  @override
  bool operator ==(Object other) =>
      other is TranscriptVisualRow && other.visual == visual;

  @override
  int get hashCode => visual.hashCode;
}

final class TranscriptRunRow extends TranscriptRow {
  const TranscriptRunRow(
    this.runKey,
    this.steps, {
    required this.shownFrom,
    required this.expanded,
    this.toolResults = const {},
    this.anchorMessageId,
  });

  final String runKey;

  final String? anchorMessageId;
  final List<RunStep> steps;
  final int shownFrom;
  final bool expanded;
  final Map<String, ToolCallResult> toolResults;

  @override
  String get key => runKey;

  @override
  bool operator ==(Object other) =>
      other is TranscriptRunRow &&
      other.runKey == runKey &&
      listEquals(other.steps, steps) &&
      other.shownFrom == shownFrom &&
      other.expanded == expanded &&
      other.anchorMessageId == anchorMessageId &&
      identical(other.toolResults, toolResults);

  @override
  int get hashCode => Object.hash(
    runKey,
    Object.hashAll(steps),
    shownFrom,
    expanded,
    anchorMessageId,
    identityHashCode(toolResults),
  );
}

final class TranscriptStepsRow extends TranscriptRow {
  const TranscriptStepsRow(
    this.turnKey,
    this.counts, {
    required this.expanded,
    this.timer,
  });

  final String turnKey;
  final List<TurnStepCount> counts;
  final bool expanded;

  final TurnTimer? timer;

  @override
  String? get key => turnKey.isEmpty ? null : 'turn-steps-row-$turnKey';

  @override
  bool operator ==(Object other) =>
      other is TranscriptStepsRow &&
      other.turnKey == turnKey &&
      identical(other.counts, counts) &&
      identical(other.timer, timer) &&
      other.expanded == expanded;

  @override
  int get hashCode => Object.hash(
    turnKey,
    identityHashCode(counts),
    identityHashCode(timer),
    expanded,
  );
}

final class TranscriptTimerRow extends TranscriptRow {
  const TranscriptTimerRow(this.timer, {this.turnKey});

  final TurnTimer? timer;
  final String? turnKey;

  @override
  String? get key => switch (turnKey) {
    null => 'turn-timer-bridge',
    '' => null,
    final turnKey => 'turn-timer-$turnKey',
  };

  @override
  bool operator ==(Object other) =>
      other is TranscriptTimerRow &&
      identical(other.timer, timer) &&
      other.turnKey == turnKey;

  @override
  int get hashCode => Object.hash(identityHashCode(timer), turnKey);
}

final class TranscriptTurnFooterRow extends TranscriptRow {
  const TranscriptTurnFooterRow(this.turnKey);

  final String turnKey;

  @override
  String get key => 'turn-footer-$turnKey';

  @override
  bool operator ==(Object other) =>
      other is TranscriptTurnFooterRow && other.turnKey == turnKey;

  @override
  int get hashCode => turnKey.hashCode;
}
