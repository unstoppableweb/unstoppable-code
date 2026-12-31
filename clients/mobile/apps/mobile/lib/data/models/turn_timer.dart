library;

import 'dart:math' as math;

import 'package:mobile/data/models/chat_message.dart';

class TurnTimer {
  const TurnTimer({
    this.startedAt,
    this.pausedAt,
    this.resumedAt,
    this.accumulatedPausedDurationMs,
    this.completedAt,
    this.endReason,
  });

  final int? startedAt;
  final int? pausedAt;
  final int? resumedAt;
  final int? accumulatedPausedDurationMs;
  final int? completedAt;

  final String? endReason;

  bool get isPaused =>
      completedAt == null && pausedAt != null && resumedAt == null;

  bool get isLive => completedAt == null && !isPaused;

  static TurnTimer? fromPart(ChatPart part) {
    if (part.kind != 'turn_timer') return null;
    final data = part.data;
    if (data == null) return null;
    int? epoch(String key) {
      final value = data[key];
      return value is num ? value.toInt() : null;
    }

    final endReason = data['endReason'];
    return TurnTimer(
      startedAt: epoch('startedAt'),
      pausedAt: epoch('pausedAt'),
      resumedAt: epoch('resumedAt'),
      accumulatedPausedDurationMs: epoch('accumulatedPausedDurationMs'),
      completedAt: epoch('completedAt'),
      endReason: endReason is String ? endReason : null,
    );
  }

  int elapsedMs(int nowMs) {
    final startedAt = this.startedAt;
    if (startedAt == null) return 0;
    final endAt = completedAt ?? nowMs;
    final accumulated = accumulatedPausedDurationMs;
    final pausedAt = this.pausedAt;
    final resumedAt = this.resumedAt;
    final int completedPauseMs = accumulated != null
        ? math.max(0, accumulated)
        : pausedAt != null && resumedAt != null
        ? math.max(0, resumedAt - math.max(startedAt, pausedAt))
        : 0;
    final int activePauseMs = pausedAt == null || resumedAt != null
        ? 0
        : math.max(0, endAt - math.max(startedAt, pausedAt));
    final elapsed = endAt - startedAt - completedPauseMs - activePauseMs;
    return elapsed < 0 ? 0 : elapsed;
  }
}

String formatWorkDuration(int seconds) {
  final hours = seconds ~/ 3600;
  final minutes = (seconds % 3600) ~/ 60;
  final remaining = seconds % 60;
  if (hours > 0) return minutes > 0 ? '${hours}h ${minutes}m' : '${hours}h';
  if (minutes > 0) {
    return remaining > 0 ? '${minutes}m ${remaining}s' : '${minutes}m';
  }
  return '${remaining}s';
}

String turnWorkLabel(TurnTimer? timer) {
  final completedAt = timer?.completedAt;
  final seconds = timer?.startedAt == null || completedAt == null
      ? null
      : timer!.elapsedMs(completedAt) ~/ 1000;
  final time = seconds == null ? null : formatWorkDuration(seconds);
  return switch (timer?.endReason) {
    'cancelled' => time == null ? 'Stopped' : 'Stopped after $time',
    'failed' => time == null ? 'Failed' : 'Failed after $time',
    _ => time == null ? 'Worked' : 'Worked for $time',
  };
}

TurnTimer? findNewestTurnTimer(List<ChatMessage> messages) {
  for (var i = messages.length - 1; i >= 0; i -= 1) {
    final message = messages[i];
    for (final part in message.parts) {
      final timer = TurnTimer.fromPart(part);
      if (timer != null) return timer;
    }
  }
  return null;
}
