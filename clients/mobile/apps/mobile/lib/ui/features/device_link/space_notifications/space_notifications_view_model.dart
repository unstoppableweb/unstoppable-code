import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/space_notification_policy.dart';
import 'package:mobile/data/repositories/space_notifications_repository.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

import 'space_notification_menu.dart';

final class SpaceNotificationsViewModel extends ChangeNotifier
    with DisposeSafeNotifier {
  SpaceNotificationsViewModel({required this.repository});

  final SpaceNotificationsRepository repository;

  final Map<String, _Entry> _entries = {};

  final Map<String, Object> _operations = {};

  SpaceNotificationMenuState menuStateFor(String spaceId) {
    final entry = _entries[spaceId];
    final snapshot = entry?.snapshot;
    if (entry == null || snapshot == null) {
      final unavailable = entry?.unavailable ?? false;
      final failed = entry?.status == SpaceNotificationMenuStatus.failed;
      return SpaceNotificationMenuState(
        status: unavailable
            ? SpaceNotificationMenuStatus.ready
            : failed
            ? SpaceNotificationMenuStatus.failed
            : SpaceNotificationMenuStatus.loading,
        override: null,
        selectionKnown: false,
        failure: entry?.failure,
        disabledReason: unavailable
            ? SpaceNotificationCopy.writesClosed
            : failed
            ? SpaceNotificationCopy.loadFailed
            : null,
      );
    }
    return SpaceNotificationMenuState(
      status: entry.status,
      override: snapshot.override,
      selectionKnown: true,
      pendingOverride: entry.pendingOverride,
      failure: entry.failure,
      disabledReason: snapshot.writesEnabled
          ? null
          : SpaceNotificationCopy.writesClosed,
    );
  }

  Future<void> refresh(String spaceId) async {
    if (isDisposed) return;
    final current = _entries[spaceId];
    if (current != null && current.isBusy) return;
    final operation = Object();
    _operations[spaceId] = operation;
    final known = current?.snapshot;
    _put(
      spaceId,
      current == null || known == null
          ? const _Entry(status: SpaceNotificationMenuStatus.loading)
          : _Entry(
              snapshot: known,
              status: current.status,
              failure: current.failure,
            ),
    );
    final SpaceNotificationPolicy policy;
    try {
      policy = await repository.load(spaceId);
    } catch (error) {
      if (!_isCurrent(spaceId, operation)) return;
      _put(spaceId, _readRefusal(spaceId, error, known));
      return;
    }
    if (!_isCurrent(spaceId, operation)) return;
    if (policy.spaceId != spaceId) {
      _put(spaceId, _readFailure(known));
      return;
    }
    final stale = known != null && policy.revision == known.revision;
    _put(
      spaceId,
      _Entry(
        snapshot: _newest(known, policy),
        status: stale && current?.status == SpaceNotificationMenuStatus.failed
            ? SpaceNotificationMenuStatus.failed
            : SpaceNotificationMenuStatus.ready,
        failure: stale ? current?.failure : null,
      ),
    );
  }

  Future<void> select(String spaceId, SpaceNotificationLevel? choice) async {
    if (isDisposed) return;
    final current = _entries[spaceId];
    final known = current?.snapshot;
    if (current == null || known == null || current.isBusy) return;
    if (!known.writesEnabled || known.override == choice) return;
    final operation = Object();
    _operations[spaceId] = operation;
    _put(
      spaceId,
      _Entry(
        snapshot: known,
        status: SpaceNotificationMenuStatus.saving,
        pendingOverride: choice,
      ),
    );
    final SpaceNotificationPolicy saved;
    try {
      saved = await repository.save(
        known.spaceId,
        expectedRevision: known.revision,
        override: choice,
      );
    } catch (error) {
      await _settleRefusal(spaceId, error, known, choice, operation);
      return;
    }
    if (!_isCurrent(spaceId, operation)) return;
    if (saved.spaceId != known.spaceId ||
        saved.revision <= known.revision ||
        saved.override != choice) {
      await _reconcile(spaceId, known, choice, operation);
      return;
    }
    _put(
      spaceId,
      _Entry(snapshot: saved, status: SpaceNotificationMenuStatus.ready),
    );
  }

  Future<void> _settleRefusal(
    String spaceId,
    Object error,
    SpaceNotificationPolicy known,
    SpaceNotificationLevel? choice,
    Object operation,
  ) async {
    if (!_isCurrent(spaceId, operation)) return;
    final failure = error is SpaceNotificationsException
        ? error.failure
        : SpaceNotificationsFailure.ambiguous;
    if (failure == SpaceNotificationsFailure.notFound) {
      _put(spaceId, const _Entry.unavailable());
      return;
    }
    final authoritative = error is SpaceNotificationsException
        ? error.policy
        : null;
    if (failure == SpaceNotificationsFailure.staleRevision) {
      await _refetchAfterConflict(spaceId, known, authoritative, operation);
      return;
    }
    final refusal = switch (failure) {
      SpaceNotificationsFailure.deliveryInProgress =>
        SpaceNotificationCopy.deliveryInProgress,
      SpaceNotificationsFailure.writesDisabled =>
        SpaceNotificationCopy.writesClosed,
      _ => null,
    };
    if (refusal != null &&
        authoritative != null &&
        authoritative.spaceId == known.spaceId &&
        authoritative.revision >= known.revision) {
      _put(
        spaceId,
        _Entry(
          snapshot: authoritative,
          status: SpaceNotificationMenuStatus.failed,
          failure: refusal,
        ),
      );
      return;
    }
    if (failure == SpaceNotificationsFailure.ambiguous ||
        failure == SpaceNotificationsFailure.writesDisabled) {
      await _reconcile(spaceId, known, choice, operation);
      return;
    }
    _put(
      spaceId,
      _Entry(
        snapshot: known,
        status: SpaceNotificationMenuStatus.failed,
        failure: SpaceNotificationCopy.saveFailed,
      ),
    );
  }

  Future<void> _refetchAfterConflict(
    String spaceId,
    SpaceNotificationPolicy sentAgainst,
    SpaceNotificationPolicy? refusalPolicy,
    Object operation,
  ) async {
    final latest =
        await _readAtLeast(sentAgainst) ?? _atLeast(sentAgainst, refusalPolicy);
    if (!_isCurrent(spaceId, operation)) return;
    _put(
      spaceId,
      _Entry(
        snapshot: latest ?? sentAgainst,
        status: SpaceNotificationMenuStatus.failed,
        failure: latest == null
            ? SpaceNotificationCopy.unconfirmed
            : SpaceNotificationCopy.changedElsewhere,
      ),
    );
  }

  Future<void> _reconcile(
    String spaceId,
    SpaceNotificationPolicy sentAgainst,
    SpaceNotificationLevel? choice,
    Object operation,
  ) async {
    if (!_isCurrent(spaceId, operation)) return;
    final latest = await _readAtLeast(sentAgainst);
    if (!_isCurrent(spaceId, operation)) return;
    if (latest == null) {
      _put(
        spaceId,
        _Entry(
          snapshot: sentAgainst,
          status: SpaceNotificationMenuStatus.failed,
          failure: SpaceNotificationCopy.unconfirmed,
        ),
      );
      return;
    }
    final advanced = latest.revision > sentAgainst.revision;
    _put(
      spaceId,
      advanced && latest.override == choice
          ? _Entry(snapshot: latest, status: SpaceNotificationMenuStatus.ready)
          : _Entry(
              snapshot: latest,
              status: SpaceNotificationMenuStatus.failed,
              failure: advanced
                  ? SpaceNotificationCopy.changedElsewhere
                  : SpaceNotificationCopy.saveFailed,
            ),
    );
  }

  Future<SpaceNotificationPolicy?> _readAtLeast(
    SpaceNotificationPolicy sentAgainst,
  ) async {
    try {
      return _atLeast(sentAgainst, await repository.load(sentAgainst.spaceId));
    } catch (_) {
      return null;
    }
  }

  static SpaceNotificationPolicy? _atLeast(
    SpaceNotificationPolicy sentAgainst,
    SpaceNotificationPolicy? policy,
  ) =>
      policy != null &&
          policy.spaceId == sentAgainst.spaceId &&
          policy.revision >= sentAgainst.revision
      ? policy
      : null;

  static _Entry _readRefusal(
    String spaceId,
    Object error,
    SpaceNotificationPolicy? known,
  ) {
    if (error is! SpaceNotificationsException) return _readFailure(known);
    if (error.failure == SpaceNotificationsFailure.notFound) {
      return const _Entry.unavailable();
    }
    final policy = error.policy;
    if (error.failure == SpaceNotificationsFailure.writesDisabled &&
        policy != null &&
        policy.spaceId == spaceId) {
      return _Entry(
        snapshot: SpaceNotificationPolicy(
          spaceId: policy.spaceId,
          revision: policy.revision,
          override: policy.override,
          writesEnabled: false,
        ),
        status: SpaceNotificationMenuStatus.ready,
      );
    }
    return _readFailure(known);
  }

  static _Entry _readFailure(SpaceNotificationPolicy? known) => known == null
      ? const _Entry(
          status: SpaceNotificationMenuStatus.failed,
          failure: SpaceNotificationCopy.loadFailed,
        )
      : _Entry(snapshot: known, status: SpaceNotificationMenuStatus.ready);

  static SpaceNotificationPolicy _newest(
    SpaceNotificationPolicy? known,
    SpaceNotificationPolicy incoming,
  ) => known != null && known.revision > incoming.revision ? known : incoming;

  bool _isCurrent(String spaceId, Object operation) =>
      !isDisposed && identical(_operations[spaceId], operation);

  void _put(String spaceId, _Entry entry) {
    _entries[spaceId] = entry;
    notifyListenersSafe();
  }
}

class _Entry {
  const _Entry({
    required this.status,
    this.snapshot,
    this.failure,
    this.pendingOverride,
  }) : unavailable = false;

  const _Entry.unavailable()
    : status = SpaceNotificationMenuStatus.ready,
      snapshot = null,
      failure = null,
      pendingOverride = null,
      unavailable = true;

  final SpaceNotificationLevel? pendingOverride;

  final SpaceNotificationPolicy? snapshot;
  final SpaceNotificationMenuStatus status;
  final String? failure;
  final bool unavailable;

  bool get isBusy =>
      status == SpaceNotificationMenuStatus.loading ||
      status == SpaceNotificationMenuStatus.saving;
}
