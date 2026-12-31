import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/feed_sharing_status.dart';
import 'package:mobile/data/protocol/generated/feed.dart';
import 'package:mobile/data/repositories/feed_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';
import 'package:mobile/ui/features/feed/view_models/feed_sharing_guidance.dart';

final class FeedViewModel extends ChangeNotifier with DisposeSafeNotifier {
  FeedViewModel({required this.repository});

  final FeedRepository repository;

  Set<FeedItemType> _types = const {};
  String _query = '';
  String? _actorId;
  String? _actorLabel;
  int _loadGeneration = 0;
  Future<void>? _firstPage;
  bool _isLoading = false;
  bool _hasLoaded = false;
  bool _isLoadingMore = false;
  List<FeedItem> _items = const [];
  String? _nextCursor;
  Object? _error;
  Object? _loadMoreError;
  FeedSharingStatus? _sharingStatus;

  bool get isLoading => _isLoading;

  bool get hasLoaded => _hasLoaded;

  bool get isLoadingMore => _isLoadingMore;

  List<FeedItem> get items => List.unmodifiable(_items);

  bool get hasMore => _nextCursor != null;

  Object? get error => _error;

  Object? get loadMoreError => _loadMoreError;

  String? get errorMessage => presentableErrorMessage(_error);

  FeedSharingGuidance get sharingGuidance {
    final status = _sharingStatus;
    if (status == null || !_hasLoaded || _error != null || hasActiveFilters) {
      return FeedSharingGuidance.none;
    }
    return resolveFeedSharingGuidance(status);
  }

  Set<FeedItemType> get activeTypes => Set.unmodifiable(_types);

  String get query => _query;

  String? get actorId => _actorId;

  String? get actorLabel => _actorLabel;

  bool get hasActiveFilters =>
      _types.isNotEmpty || _query.isNotEmpty || _actorId != null;

  Future<void> loadFeed() => _firstPage ??= _loadFirstPage();

  Future<void> _loadFirstPage() async {
    final generation = ++_loadGeneration;
    _isLoading = true;
    _isLoadingMore = false;
    _error = null;
    _loadMoreError = null;
    notifyListenersSafe();

    var pageLoaded = false;
    var sharingLanded = false;
    FeedSharingStatus? sharingStatus;
    unawaited(
      _readSharingStatus().then((status) {
        sharingLanded = true;
        sharingStatus = status;
        if (!pageLoaded || generation != _loadGeneration) return;
        _sharingStatus = status;
        notifyListenersSafe();
      }),
    );

    try {
      final first = await _fetchPage(null);
      if (generation != _loadGeneration) return;
      final rows = [...first.items];
      final ids = {for (final item in rows) item.id};
      var next = first.nextCursor;
      if (items.lastOrNull case final last?) {
        final depth = DateTime.parse(last.occurredAt);
        bool reachesLast(FeedItem row) =>
            (row.id == last.id && row.occurredAt == last.occurredAt) ||
            DateTime.parse(row.occurredAt).isBefore(depth);
        var page = first;
        while (next != null && !page.items.any(reachesLast)) {
          final cursor = next;
          page = await _fetchPage(cursor);
          if (generation != _loadGeneration) return;
          rows.addAll(page.items.where((item) => ids.add(item.id)));
          next = page.nextCursor == cursor ? null : page.nextCursor;
        }
      }
      _items = rows;
      _nextCursor = next;
      if (sharingLanded) _sharingStatus = sharingStatus;
      _hasLoaded = true;
      pageLoaded = true;
    } catch (e) {
      if (generation != _loadGeneration) return;
      _error = e;
    } finally {
      if (generation == _loadGeneration) {
        _isLoading = false;
        _firstPage = null;
        notifyListenersSafe();
      }
    }
  }

  Future<FeedPageResponse> _fetchPage(String? cursor) => repository.fetchFeed(
    cursor: cursor,
    types: _types.isEmpty ? null : _types.toList(),
    query: _query.isEmpty ? null : _query,
    actorId: _actorId,
  );

  Future<FeedSharingStatus?> _readSharingStatus() async {
    try {
      return await repository.fetchSharingStatus();
    } catch (_) {
      return null;
    }
  }

  Future<void> loadMore() async {
    final cursor = _nextCursor;
    if (cursor == null || _isLoading || _isLoadingMore) return;
    final generation = _loadGeneration;
    _isLoadingMore = true;
    _loadMoreError = null;
    notifyListenersSafe();

    try {
      final page = await _fetchPage(cursor);
      if (generation != _loadGeneration) return;
      final seen = {for (final item in _items) item.id};
      _items = [..._items, ...page.items.where((item) => seen.add(item.id))];
      final next = page.nextCursor;
      _nextCursor = next == cursor ? null : next;
    } catch (e) {
      if (generation != _loadGeneration) return;
      _loadMoreError = e;
    } finally {
      if (generation == _loadGeneration) {
        _isLoadingMore = false;
        notifyListenersSafe();
      }
    }
  }

  Future<void> setFilters({
    required Set<FeedItemType> types,
    required String query,
    String? actorId,
    String? actorLabel,
  }) {
    _types = {...types};
    _query = query.trim();
    final trimmedActorId = actorId?.trim();
    _actorId = (trimmedActorId == null || trimmedActorId.isEmpty)
        ? null
        : trimmedActorId;
    _actorLabel = _actorId == null ? null : actorLabel;
    _items = const [];
    _nextCursor = null;
    _hasLoaded = false;
    return _firstPage = _loadFirstPage();
  }

  Future<void> clearFilters() => setFilters(types: const {}, query: '');
}
