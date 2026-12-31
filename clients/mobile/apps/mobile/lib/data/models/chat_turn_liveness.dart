library;

import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/turn_timer.dart';

bool isChatTurnRunning(Iterable<ChatMessage> messages) {
  var streaming = false;
  var runningTimer = false;
  int? userAt;
  int? completedAt;
  int? streamingAt;
  int? runningTimerStartedAt;

  for (final message in messages) {
    if (message.role == ChatRole.user && !message.continuesTurn) {
      streaming = false;
      runningTimer = false;
      userAt = message.positionAt?.millisecondsSinceEpoch;
      completedAt = null;
      streamingAt = null;
      runningTimerStartedAt = null;
    }
    var carriesTimer = false;
    for (final part in message.parts) {
      final timer = TurnTimer.fromPart(part);
      if (timer == null) continue;
      carriesTimer = true;
      final end = timer.completedAt;
      if (end != null) {
        final start = timer.startedAt;
        if (userAt != null &&
            (end < userAt ||
                (end == userAt && start != null && start < userAt))) {
          continue;
        }
        if (completedAt == null || end > completedAt) completedAt = end;
      } else {
        runningTimer = true;
        final start = timer.startedAt;
        if (start != null &&
            (runningTimerStartedAt == null || start > runningTimerStartedAt)) {
          runningTimerStartedAt = start;
        }
      }
    }
    if (message.isStreaming && !carriesTimer) {
      streaming = true;
      final at = message.positionAt?.millisecondsSinceEpoch;
      if (at != null && (streamingAt == null || at > streamingAt)) {
        streamingAt = at;
      }
    }
  }

  if (completedAt == null) return streaming || runningTimer;
  return (streamingAt != null && streamingAt > completedAt) ||
      (runningTimerStartedAt != null && runningTimerStartedAt > completedAt);
}
