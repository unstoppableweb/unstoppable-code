library;

import 'dart:convert';

import 'package:mobile/data/models/turn_feedback.dart';
import 'package:shared_preferences/shared_preferences.dart';

enum FeedbackOutboxKind { rate, clear, detail }

const int feedbackOutboxVersion = 3;
const int feedbackOutboxMaxEntries = 100;
const Duration feedbackOutboxMaxAge = Duration(days: 14);

final class FeedbackOutboxEntry {
  const FeedbackOutboxEntry({
    required this.kind,
    required this.clientUserMessageId,
    required this.clientChatId,
    required this.queuedAtMs,
    required this.seq,
    this.accountId,
    this.rating,
    this.reason,
    this.comment,
    this.feedbackId,
    this.provider,
    this.model,
    this.chatMode,
    this.appVersion,
    this.eventType,
  });

  final FeedbackOutboxKind kind;
  final String clientUserMessageId;
  final String clientChatId;

  final String? accountId;
  final TurnFeedbackRating? rating;
  final TurnFeedbackReason? reason;
  final String? comment;
  final String? feedbackId;

  final String? provider;
  final String? model;
  final String? chatMode;
  final String? appVersion;
  final String? eventType;

  final int queuedAtMs;

  final int seq;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'kind': switch (kind) {
      FeedbackOutboxKind.rate => 'rate',
      FeedbackOutboxKind.clear => 'clear',
      FeedbackOutboxKind.detail => 'detail',
    },
    'clientUserMessageId': clientUserMessageId,
    'clientChatId': clientChatId,
    'queuedAtMs': queuedAtMs,
    'seq': seq,
    'accountId': ?accountId,
    if (rating != null) 'rating': turnFeedbackRatingWire(rating!),
    if (reason != null) 'reason': turnFeedbackReasonWire(reason!),
    if (comment != null) 'comment': comment,
    if (feedbackId != null) 'feedbackId': feedbackId,
    'provider': ?provider,
    'model': ?model,
    'chatMode': ?chatMode,
    'appVersion': ?appVersion,
    'eventType': ?eventType,
  };

  static FeedbackOutboxEntry? fromJson(Object? value) {
    if (value is! Map) return null;
    final messageId = value['clientUserMessageId'];
    final chatId = value['clientChatId'];
    final queuedAt = value['queuedAtMs'];
    if (messageId is! String || chatId is! String || queuedAt is! int) {
      return null;
    }
    final kind = switch (value['kind']) {
      'rate' => FeedbackOutboxKind.rate,
      'clear' => FeedbackOutboxKind.clear,
      'detail' => FeedbackOutboxKind.detail,
      _ => null,
    };
    if (kind == null) return null;
    final accountId = value['accountId'];
    final seq = value['seq'];
    final comment = value['comment'];
    final feedbackId = value['feedbackId'];
    final provider = value['provider'];
    final model = value['model'];
    final chatMode = value['chatMode'];
    final appVersion = value['appVersion'];
    final eventType = value['eventType'];
    return FeedbackOutboxEntry(
      kind: kind,
      clientUserMessageId: messageId,
      clientChatId: chatId,
      queuedAtMs: queuedAt,
      seq: seq is int ? seq : 0,
      accountId: accountId is String ? accountId : null,
      rating: turnFeedbackRatingFromWire(value['rating']),
      reason: turnFeedbackReasonFromWire(value['reason']),
      comment: comment is String ? comment : null,
      feedbackId: feedbackId is String ? feedbackId : null,
      provider: provider is String ? provider : null,
      model: model is String ? model : null,
      chatMode: chatMode is String ? chatMode : null,
      appVersion: appVersion is String ? appVersion : null,
      eventType: eventType is String ? eventType : null,
    );
  }
}

List<FeedbackOutboxEntry> upsertFeedbackOutbox(
  List<FeedbackOutboxEntry> entries,
  FeedbackOutboxEntry next,
) => <FeedbackOutboxEntry>[
  ...entries.where(
    (entry) =>
        entry.clientUserMessageId != next.clientUserMessageId ||
        entry.accountId != next.accountId,
  ),
  next,
];

List<FeedbackOutboxEntry> pruneFeedbackOutbox(
  List<FeedbackOutboxEntry> entries, {
  required int nowMs,
}) {
  final cutoff = nowMs - feedbackOutboxMaxAge.inMilliseconds;
  final fresh = entries.where((entry) => entry.queuedAtMs >= cutoff).toList()
    ..sort((a, b) {
      final bySeq = b.seq.compareTo(a.seq);
      return bySeq != 0 ? bySeq : b.queuedAtMs.compareTo(a.queuedAtMs);
    });
  if (fresh.length <= feedbackOutboxMaxEntries) return fresh;
  return fresh.sublist(0, feedbackOutboxMaxEntries);
}

abstract interface class FeedbackOutboxStore {
  Future<List<FeedbackOutboxEntry>> read();

  Future<void> write(List<FeedbackOutboxEntry> entries);
}

final class SharedPrefsFeedbackOutboxStore implements FeedbackOutboxStore {
  static const String _key = 'canopy.feedback_outbox';

  @override
  Future<List<FeedbackOutboxEntry>> read() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null) return const <FeedbackOutboxEntry>[];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return const <FeedbackOutboxEntry>[];
      if (decoded['version'] != feedbackOutboxVersion) {
        return const <FeedbackOutboxEntry>[];
      }
      final entries = decoded['entries'];
      if (entries is! List) return const <FeedbackOutboxEntry>[];
      return entries
          .map(FeedbackOutboxEntry.fromJson)
          .whereType<FeedbackOutboxEntry>()
          .toList(growable: false);
    } on FormatException {
      return const <FeedbackOutboxEntry>[];
    }
  }

  @override
  Future<void> write(List<FeedbackOutboxEntry> entries) async {
    final prefs = await SharedPreferences.getInstance();
    final stored = await prefs.setString(
      _key,
      jsonEncode(<String, dynamic>{
        'version': feedbackOutboxVersion,
        'entries': entries.map((entry) => entry.toJson()).toList(),
      }),
    );
    if (!stored) throw const FeedbackOutboxWriteFailure();
  }
}

final class FeedbackOutboxWriteFailure implements Exception {
  const FeedbackOutboxWriteFailure();

  @override
  String toString() =>
      'FeedbackOutboxWriteFailure: the feedback outbox was not persisted';
}

final class InMemoryFeedbackOutboxStore implements FeedbackOutboxStore {
  List<FeedbackOutboxEntry> _entries = const <FeedbackOutboxEntry>[];

  @override
  Future<List<FeedbackOutboxEntry>> read() async => _entries;

  @override
  Future<void> write(List<FeedbackOutboxEntry> entries) async {
    _entries = List<FeedbackOutboxEntry>.unmodifiable(entries);
  }
}
