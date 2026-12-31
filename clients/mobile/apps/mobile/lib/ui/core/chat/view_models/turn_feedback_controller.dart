import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/turn_feedback.dart';
import 'package:mobile/data/repositories/turn_feedback_repository.dart';
import 'package:mobile/data/services/feedback_outbox_store.dart';

final class TurnFeedbackController extends ChangeNotifier {
  TurnFeedbackController({required this.repository});

  final TurnFeedbackRepository repository;

  final Map<String, Map<String, TurnFeedbackEntry>> _byChat = {};

  final Map<String, int> _attached = {};

  final Set<String> _hydrated = {};
  final Set<String> _hydrating = {};

  final Map<String, Set<_SeedKey>> _seedsBeforeRead = {};

  final Map<String, Set<_SeedKey>> _contradictedSeeds = {};

  int _generation = 0;

  int _clock = 0;
  final Map<(String, String), ({int stamp, int generation})> _writes = {};
  static const int writeCapacity = 500;

  bool _disposed = false;

  TurnFeedbackEntry? entryFor(String chatId, String clientUserMessageId) =>
      _byChat[chatId]?[clientUserMessageId];

  TurnFeedbackEntry? resolve(
    String chatId,
    String clientUserMessageId,
    Map<String, TurnFeedbackEntry> seed,
  ) {
    final own = entryFor(chatId, clientUserMessageId);
    if (own != null) return own;
    if (_writes[(chatId, clientUserMessageId)]?.generation == _generation) {
      return null;
    }
    final seeded = seed[clientUserMessageId];
    if (seeded == null) return null;
    if (seeded.syncState != TurnFeedbackSyncState.synced) return seeded;
    final key = (
      turn: clientUserMessageId,
      feedbackId: seeded.feedbackId,
      rating: seeded.rating,
    );
    final contradicted = _contradictedSeeds[chatId]?.contains(key) ?? false;
    if (!_hydrated.contains(chatId)) {
      _seedsBeforeRead.putIfAbsent(chatId, () => {}).add(key);
    }
    return contradicted ? null : seeded;
  }

  void attach(String chatId) {
    final count = _attached[chatId] ?? 0;
    _attached[chatId] = count + 1;
    if (count == 0) _hydrated.remove(chatId);
    unawaited(_hydrate(chatId));
  }

  void detach(String chatId) {
    final count = (_attached[chatId] ?? 0) - 1;
    if (count <= 0) {
      _attached.remove(chatId);
    } else {
      _attached[chatId] = count;
    }
  }

  void resetHydration() {
    _generation++;
    _byChat.clear();
    _hydrated.clear();
    _hydrating.clear();
    _seedsBeforeRead.clear();
    _contradictedSeeds.clear();
    _notify();
    for (final chatId in _attached.keys.toList()) {
      unawaited(_hydrate(chatId));
    }
  }

  bool _writtenSince(String chatId, String turn, int stamp) {
    final write = _writes[(chatId, turn)];
    return write != null &&
        write.generation == _generation &&
        write.stamp > stamp;
  }

  Future<void> _hydrate(String chatId) async {
    if (_hydrated.contains(chatId) || _hydrating.contains(chatId)) return;
    _hydrating.add(chatId);
    final generation = _generation;
    final sentAt = _clock;
    List<TurnFeedbackSummary>? server;
    try {
      server = await repository.listForChat(chatId);
    } on Object catch (_) {
      server = null;
    }
    List<FeedbackOutboxEntry> pending;
    try {
      pending = await repository.pendingForChat(chatId);
    } on Object catch (_) {
      pending = const [];
    }
    if (_disposed || generation != _generation) return;
    _hydrating.remove(chatId);
    if (!_attached.containsKey(chatId)) return;

    final chat = _byChat.putIfAbsent(chatId, () => {});
    if (server != null) {
      _hydrated.add(chatId);
      final onServer = {for (final row in server) row.clientUserMessageId};
      _contradictedSeeds[chatId] = {
        for (final key in _seedsBeforeRead.remove(chatId) ?? <_SeedKey>{})
          if (!onServer.contains(key.turn)) key,
      };
      chat.removeWhere(
        (turn, entry) =>
            !onServer.contains(turn) &&
            entry.syncState == TurnFeedbackSyncState.synced &&
            !_writtenSince(chatId, turn, sentAt),
      );
      for (final row in server) {
        if (_writtenSince(chatId, row.clientUserMessageId, sentAt)) continue;
        chat[row.clientUserMessageId] = TurnFeedbackEntry.fromSummary(row);
      }
    }
    for (final entry in pending) {
      final turn = entry.clientUserMessageId;
      if (_writtenSince(chatId, turn, sentAt)) continue;
      final current = chat[turn];
      switch (entry.kind) {
        case FeedbackOutboxKind.rate:
          final rating = entry.rating;
          if (rating == null) continue;
          chat[turn] = TurnFeedbackEntry(
            rating: rating,
            syncState: TurnFeedbackSyncState.failed,
            feedbackId: current?.feedbackId,
            reason: entry.reason,
          );
        case FeedbackOutboxKind.clear:
          chat.remove(turn);
          _stamp(chatId, turn);
        case FeedbackOutboxKind.detail:
          if (current != null && entry.reason != null) {
            chat[turn] = current.copyWith(reason: entry.reason);
          }
      }
    }
    _notify();
  }

  int _stamp(String chatId, String turn) {
    final stamp = ++_clock;
    final key = (chatId, turn);
    _writes.remove(key);
    _writes[key] = (stamp: stamp, generation: _generation);
    while (_writes.length > writeCapacity) {
      _writes.remove(_writes.keys.first);
    }
    return stamp;
  }

  bool _isLatest(String chatId, String turn, int stamp) =>
      _writes[(chatId, turn)]?.stamp == stamp;

  Future<bool> setRating({
    required String chatId,
    required String clientUserMessageId,
    required TurnFeedbackRating? rating,
    TurnFeedbackContext context = const TurnFeedbackContext(),
    TurnFeedbackEntry? fallback,
  }) async {
    final chat = _byChat.putIfAbsent(chatId, () => {});
    final existing = chat[clientUserMessageId] ?? fallback;
    final generation = _generation;
    final stamp = _stamp(chatId, clientUserMessageId);

    if (rating == null) {
      chat.remove(clientUserMessageId);
      _notify();
      final result = await repository.clear(
        clientUserMessageId: clientUserMessageId,
        clientChatId: chatId,
        feedbackId: existing?.feedbackId,
      );
      if (generation != _generation ||
          !_isLatest(chatId, clientUserMessageId, stamp)) {
        return false;
      }
      if (!result.synced && result.dropped) {
        if (existing != null) {
          _byChat.putIfAbsent(chatId, () => {})[clientUserMessageId] = existing;
          _notify();
        }
        return false;
      }
      return true;
    }

    chat[clientUserMessageId] = TurnFeedbackEntry(
      rating: rating,
      syncState: TurnFeedbackSyncState.pending,
      feedbackId: existing?.feedbackId,
    );
    _notify();

    final result = await repository.rate(
      clientUserMessageId: clientUserMessageId,
      clientChatId: chatId,
      rating: rating,
      context: context,
    );
    if (generation != _generation ||
        !_isLatest(chatId, clientUserMessageId, stamp)) {
      return false;
    }
    final current = _byChat[chatId];
    if (current == null) return false;
    if (!result.synced && result.dropped) {
      if (existing == null) {
        current.remove(clientUserMessageId);
      } else {
        current[clientUserMessageId] = existing;
      }
      _notify();
      return false;
    }
    final optimistic = current[clientUserMessageId];
    if (optimistic == null) return false;
    current[clientUserMessageId] = optimistic.copyWith(
      syncState: result.synced
          ? TurnFeedbackSyncState.synced
          : TurnFeedbackSyncState.failed,
      feedbackId: result.feedbackId,
    );
    _notify();
    return true;
  }

  Future<bool> submitDetail({
    required String chatId,
    required String clientUserMessageId,
    TurnFeedbackReason? reason,
    String? comment,
  }) async {
    final chat = _byChat[chatId];
    final existing = chat?[clientUserMessageId];
    TurnFeedbackEntry? optimistic;
    if (chat != null && existing != null && reason != null) {
      optimistic = existing.copyWith(reason: reason);
      chat[clientUserMessageId] = optimistic;
      _notify();
    }
    final result = await repository.attachDetail(
      clientUserMessageId: clientUserMessageId,
      clientChatId: chatId,
      feedbackId: existing?.feedbackId,
      reason: reason,
      comment: comment,
    );
    if (result.synced || !result.dropped) return true;
    if (chat == null || existing == null || optimistic == null) return false;
    if (!identical(chat[clientUserMessageId], optimistic)) return false;
    chat[clientUserMessageId] = existing;
    _notify();
    return false;
  }

  Future<void> flushOutbox() async {
    final generation = _generation;
    final List<TurnFeedbackReplayedRating> replayed;
    try {
      replayed = await repository.flushOutbox();
    } on Object catch (_) {
      return;
    }
    if (replayed.isEmpty || generation != _generation) return;
    var applied = false;
    for (final rating in replayed) {
      final chat = _byChat[rating.clientChatId];
      final existing = chat?[rating.clientUserMessageId];
      if (chat == null || existing == null) continue;
      if (existing.feedbackId == rating.feedbackId) continue;
      chat[rating.clientUserMessageId] = existing.copyWith(
        feedbackId: rating.feedbackId,
        syncState: existing.syncState == TurnFeedbackSyncState.failed
            ? TurnFeedbackSyncState.synced
            : null,
      );
      applied = true;
    }
    if (applied) _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

typedef _SeedKey = ({
  String turn,
  String? feedbackId,
  TurnFeedbackRating rating,
});
