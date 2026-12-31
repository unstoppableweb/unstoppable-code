import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

import 'decision_rules.dart';
import 'decisions_source.dart';

const decisionUndoWindow = Duration(seconds: 5);
const _sentNoticeFor = Duration(seconds: 4);

enum DecisionsStatus { loading, ready, failed, offline, off, outdated }

enum DecisionSendPhase {
  undoable,
  sending,
  checking,
  sent,
  notSent,
  unconfirmed,
  changed,
  refused,
  gone,
}

@immutable
final class DecisionSend {
  const DecisionSend({
    required this.decision,
    required this.request,
    required this.phase,
    required this.sendsAt,
    this.uncertain = false,
  });

  final DecisionView decision;
  final DecisionAnswerRequest request;
  final DecisionSendPhase phase;
  final DateTime sendsAt;
  final bool uncertain;

  String get decisionId => request.decisionId;

  bool get inFlight => switch (phase) {
    DecisionSendPhase.undoable ||
    DecisionSendPhase.sending ||
    DecisionSendPhase.checking => true,
    _ => false,
  };

  DecisionSend to(DecisionSendPhase phase, {bool? uncertain}) => DecisionSend(
    decision: decision,
    request: request,
    phase: phase,
    sendsAt: sendsAt,
    uncertain: uncertain ?? this.uncertain,
  );
}

typedef DecisionDraft = ({Map<String, String> picks, String note});

class DecisionsInbox extends ChangeNotifier {
  DecisionsInbox({required this.source, this.now = DateTime.now})
    : _session = source.session,
      _changes = source.changes {
    source.addListener(_sourceChanged);
  }

  final DecisionsSource source;
  final DateTime Function() now;

  int? _session;
  int _changes;
  bool _active = false;
  bool _disposed = false;

  Map<String, DecisionView>? _open;
  final _closed = <String, DecisionView>{};
  bool _closedRead = false;
  bool _closedFailed = false;
  bool _answeredShown = false;
  int _unreadableOpen = 0;
  int _unreadableClosed = 0;
  bool _failed = false;
  bool _off = false;
  bool _outdated = false;

  final _focus = <Object, String>{};
  ({String id, bool complete})? _lookup;
  DecisionView? _lingering;

  Future<void>? _reading;
  bool _readAgain = false;

  final _drafts = <String, DecisionDraft>{};
  final _sends = <String, DecisionSend>{};
  final _timers = <String, Timer>{};
  Timer? _clock;

  bool get online => source.session != null;
  String get computerName => source.computerName;

  DecisionsStatus get status {
    if (_outdated || source.support == DecisionsSupport.outdated) {
      return DecisionsStatus.outdated;
    }
    if (_off) return DecisionsStatus.off;
    if (_open != null) return DecisionsStatus.ready;
    if (!online) return DecisionsStatus.offline;
    return _failed ? DecisionsStatus.failed : DecisionsStatus.loading;
  }

  bool get available => switch (status) {
    DecisionsStatus.ready => true,
    DecisionsStatus.off || DecisionsStatus.outdated => false,
    _ => source.support == DecisionsSupport.on_,
  };

  bool get stale => _open != null && _failed;

  DecisionGroups get groups => groupOpenDecisions([
    for (final decision in (_open ?? const {}).values) _projected(decision),
  ], now());

  int get waitingCount => groups.waiting.length;

  List<DecisionView>? get answered => !_closedRead
      ? null
      : answeredDecisions([
          ..._closed.values,
          for (final send in _sends.values)
            if (send.inFlight && _open?[send.decisionId] != null)
              _projected(_open![send.decisionId]!),
        ]);

  bool get answeredFailed => _closedFailed;

  bool get someOpenUnreadable => _unreadableOpen > 0;

  bool get someAnsweredUnreadable => _unreadableClosed > 0;

  bool? lookedUp(String id) => _lookup?.id == id ? _lookup!.complete : null;

  bool get _wantsClosed =>
      _answeredShown || (_focused != null && _open?[_focused] == null);

  String? get _focused => _focus.values.lastOrNull;

  List<DecisionSend> get sends => _sends.values.toList().reversed.toList();

  DecisionView? decision(String id) {
    final known =
        _open?[id] ??
        _closed[id] ??
        (_lingering?.decisionId == id ? _lingering : null);
    return known == null ? null : _projected(known);
  }

  DecisionSend? sendOf(String id) => _sends[id];

  DecisionDraft draft(String id) =>
      _drafts[id] ?? (picks: const <String, String>{}, note: '');

  String? nextWaiting({required String after}) => groups.waiting
      .map((decision) => decision.decisionId)
      .where((id) => id != after)
      .firstOrNull;

  DecisionView _projected(DecisionView decision) {
    final send = _sends[decision.decisionId];
    return send == null || !send.inFlight
        ? decision
        : projectAnswer(decision, send.request.answer, now());
  }

  void setActive(bool active) {
    if (_active == active) return;
    _active = active;
    if (active) {
      unawaited(refresh());
    } else {
      sendPending();
      _clock?.cancel();
    }
  }

  void focus(Object screen, String id) => _refocus(() => _focus[screen] = id);

  void unfocus(Object screen) => _refocus(() => _focus.remove(screen));

  void _refocus(void Function() change) {
    final before = _focused;
    change();
    if (_focused == before) return;
    _lookup = null;
    if (_focused != null && _wantsClosed) unawaited(refresh());
  }

  void showAnswered(bool shown) {
    if (_answeredShown == shown) return;
    _answeredShown = shown;
    if (shown) unawaited(refresh());
  }

  void _sourceChanged() {
    final session = source.session;
    final changes = source.changes;
    final reconnected = session != null && session != _session;
    final changed = changes != _changes;
    _session = session;
    _changes = changes;
    if (reconnected) _outdated = false;
    if (session != null && _active && (reconnected || changed)) {
      unawaited(refresh());
    }
    _changed();
  }

  void _changed() {
    if (_disposed) return;
    _tickAtNextChange();
    notifyListeners();
  }

  void _tickAtNextChange() {
    _clock?.cancel();
    final open = _open;
    if (!_active || open == null || open.isEmpty) return;
    final at = now();
    const minute = Duration(minutes: 1);
    final snoozeEnds = nextSnoozeEnd(open.values, at)?.difference(at);
    _clock = Timer(
      snoozeEnds != null && snoozeEnds < minute ? snoozeEnds : minute,
      _changed,
    );
  }

  Future<void> refresh() {
    if (_reading case final reading?) {
      _readAgain = true;
      return reading;
    }
    return _reading = _read().whenComplete(() => _reading = null);
  }

  Future<void> _read() async {
    do {
      _readAgain = false;
      if (_disposed || !online) return;
      final focused = _focused;
      final readOpen = await _readOpen();
      if (_wantsClosed) {
        final readClosed = await _readClosed();
        if (focused != null && focused == _focused) {
          _lookup = (id: focused, complete: readOpen && readClosed);
          _changed();
        }
      }
      if (readOpen) _settleUnconfirmed();
    } while (_readAgain);
  }

  void _settleUnconfirmed() {
    for (final send in _sends.values.toList()) {
      if (send.phase == DecisionSendPhase.unconfirmed) {
        unawaited(_settle(send));
      }
    }
  }

  Future<List<DecisionView>?> _list({required bool closed}) async {
    final DecisionsOutcome outcome;
    try {
      outcome = await source.list(closed: closed);
    } catch (error, stack) {
      FlutterError.reportError(
        FlutterErrorDetails(exception: error, stack: stack),
      );
      return null;
    }
    if (_disposed) return null;
    switch (outcome) {
      case DecisionsOutcome_Listed(:final decisions, :final unreadable):
        _off = false;
        _outdated = false;
        if (closed) {
          _unreadableClosed = unreadable;
        } else {
          _unreadableOpen = unreadable;
        }
        return decisions;
      case DecisionsOutcome_Problem(:final problem):
        if (problem == DecisionsProblem.off) _off = true;
        if (problem == DecisionsProblem.outdated) _outdated = true;
        return null;
    }
  }

  Future<bool> _readOpen() async {
    final decisions = await _list(closed: false);
    if (_disposed) return false;
    _failed = decisions == null;
    if (decisions != null) _applyOpen(decisions);
    _changed();
    return decisions != null;
  }

  Future<bool> _readClosed() async {
    final before = _closed.keys.toSet();
    final decisions = await _list(closed: true);
    if (_disposed) return false;
    _closedFailed = decisions == null;
    if (decisions != null) {
      _closedRead = true;
      if (!someAnsweredUnreadable) {
        final listed = {for (final decision in decisions) decision.decisionId};
        final inUse = {..._focus.values, ..._sends.keys};
        before.difference(listed).difference(inUse).forEach(_closed.remove);
      }
      for (final decision in decisions) {
        _store(decision);
      }
      _lingering = null;
    }
    _changed();
    return decisions != null;
  }

  void _applyOpen(List<DecisionView> decisions) {
    final before = _open ?? const {};
    final focused = _focused;
    _open = {
      for (final decision in decisions)
        decision.decisionId: ?before[decision.decisionId],
    };
    for (final decision in decisions) {
      _store(decision);
    }
    if (focused != null &&
        _open![focused] == null &&
        _closed[focused] == null) {
      _lingering = before[focused] ?? _lingering;
    }
    for (final send in _sends.values.toList()) {
      if (send.phase == DecisionSendPhase.notSent &&
          _open![send.decisionId]?.revision != send.request.revision) {
        if (send.uncertain) {
          unawaited(_settle(send));
        } else {
          _sends[send.decisionId] = send.to(DecisionSendPhase.changed);
        }
      }
    }
  }

  void _store(DecisionView decision) {
    final id = decision.decisionId;
    final known = _open?[id] ?? _closed[id];
    final latest = known != null && known.revision > decision.revision
        ? known
        : decision;
    _open?.remove(id);
    _closed.remove(id);
    if (decisionIsAnswerable(latest)) {
      (_open ??= {})[id] = latest;
    } else {
      _closed[id] = latest;
    }
  }

  void pick(DecisionView decision, String questionId, String optionId) {
    final id = decision.decisionId;
    final draft = this.draft(id);
    if (pickedOptions(decision, draft.picks)[questionId] != optionId) {
      _dropUnsent(id);
    }
    _drafts[id] = (
      picks: {...draft.picks, questionId: optionId},
      note: draft.note,
    );
    _changed();
  }

  void writeNote(String decisionId, String note) {
    final draft = this.draft(decisionId);
    if (noteOrNull(draft.note) != noteOrNull(note)) _dropUnsent(decisionId);
    _drafts[decisionId] = (picks: draft.picks, note: note);
    _changed();
  }

  void _dropUnsent(String id) {
    if (_sends[id]?.phase == DecisionSendPhase.notSent) _sends.remove(id);
  }

  void answer(DecisionView decision, DecisionAnswerView answer) {
    final id = decision.decisionId;
    final current = _sends[id];
    if (current != null &&
        (current.inFlight || current.phase == DecisionSendPhase.unconfirmed)) {
      return;
    }
    _timers.remove(id)?.cancel();
    _sends.remove(id);
    final send = DecisionSend(
      decision: decision,
      request: DecisionAnswerRequest(
        botId: decision.botId,
        decisionId: id,
        revision: decision.revision,
        requestKey: source.requestKey(),
        answer: answer,
      ),
      phase: online ? DecisionSendPhase.undoable : DecisionSendPhase.notSent,
      sendsAt: now().add(decisionUndoWindow),
    );
    if (online) _after(decisionUndoWindow, id, () => sendNow(id));
    _put(send);
  }

  void undo(String id) {
    if (_sends[id]?.phase != DecisionSendPhase.undoable) return;
    _forget(id);
  }

  void sendNow(String id) {
    final send = _sends[id];
    if (send?.phase == DecisionSendPhase.undoable) unawaited(_send(send!));
  }

  void sendPending() {
    for (final id in _sends.keys.toList()) {
      sendNow(id);
    }
  }

  void retry(String id) {
    final send = _sends[id];
    if (send == null) return;
    if (!online) {
      unawaited(source.reconnect());
      return;
    }
    if (send.phase == DecisionSendPhase.notSent) unawaited(_send(send));
    if (send.phase == DecisionSendPhase.unconfirmed) unawaited(_settle(send));
  }

  void dismiss(String id) {
    final send = _sends[id];
    if (send == null ||
        send.inFlight ||
        (send.phase == DecisionSendPhase.unconfirmed && decision(id) != null)) {
      return;
    }
    _forget(id);
  }

  void _forget(String id) {
    _timers.remove(id)?.cancel();
    _sends.remove(id);
    _changed();
  }

  void _after(Duration delay, String id, void Function() run) {
    _timers.remove(id)?.cancel();
    if (!_disposed) _timers[id] = Timer(delay, run);
  }

  void _put(DecisionSend send) {
    if (_disposed) return;
    _sends[send.decisionId] = send;
    _changed();
  }

  Future<void> _send(DecisionSend send) async {
    final id = send.decisionId;
    _timers.remove(id)?.cancel();
    _put(send.to(DecisionSendPhase.sending));
    final DecisionAnswerOutcome outcome;
    try {
      outcome = await source.answer(send.request);
    } catch (error, stack) {
      FlutterError.reportError(
        FlutterErrorDetails(exception: error, stack: stack),
      );
      return _settle(send.to(send.phase, uncertain: true));
    }
    if (_disposed) return;
    switch (outcome) {
      case DecisionAnswerOutcome_Answered(:final decision):
        _landed(send, decision);
      case DecisionAnswerOutcome_Refused(:final reason, :final decision):
        if (decision != null && answerLanded(decision, send.request)) {
          return _landed(send, decision);
        }
        if (decision != null) _store(decision);
        if (reason == DecisionRefusal.notFound) {
          _open?.remove(id);
          _drafts.remove(id);
        }
        _put(
          send.to(switch (reason) {
            DecisionRefusal.notFound => DecisionSendPhase.gone,
            DecisionRefusal.invalidAnswer => DecisionSendPhase.refused,
            DecisionRefusal.changed ||
            DecisionRefusal.notOpen ||
            DecisionRefusal.keyReused => DecisionSendPhase.changed,
          }),
        );
      case DecisionAnswerOutcome_Off() ||
          DecisionAnswerOutcome_Outdated() ||
          DecisionAnswerOutcome_NotSent():
        _put(
          send.to(
            send.uncertain
                ? DecisionSendPhase.unconfirmed
                : DecisionSendPhase.notSent,
          ),
        );
      case DecisionAnswerOutcome_Unknown():
        return _settle(send.to(send.phase, uncertain: true));
    }
    unawaited(refresh());
  }

  void _landed(DecisionSend send, DecisionView decision) {
    final id = send.decisionId;
    _store(decision);
    _drafts.remove(id);
    _after(_sentNoticeFor, id, () => _forget(id));
    _put(send.to(DecisionSendPhase.sent));
    unawaited(refresh());
  }

  Future<void> _settle(DecisionSend send) async {
    final id = send.decisionId;
    _put(send.to(DecisionSendPhase.checking));
    final readOpen = await _readOpen();
    if (_disposed) return;
    final open = _open?[id];
    if (readOpen && open?.revision == send.request.revision) {
      return _put(send.to(DecisionSendPhase.notSent));
    }
    final read = readOpen && (open != null || await _readClosed());
    if (_disposed) return;
    if (!read) return _put(send.to(DecisionSendPhase.unconfirmed));
    final decision = _open?[id] ?? _closed[id];
    if (decision == null) {
      return _put(
        send.to(
          someOpenUnreadable || someAnsweredUnreadable
              ? DecisionSendPhase.unconfirmed
              : DecisionSendPhase.gone,
        ),
      );
    }
    if (answerLanded(decision, send.request)) return _landed(send, decision);
    _put(send.to(DecisionSendPhase.changed));
  }

  @override
  void dispose() {
    _disposed = true;
    sendPending();
    source.removeListener(_sourceChanged);
    _clock?.cancel();
    for (final timer in _timers.values) {
      timer.cancel();
    }
    super.dispose();
  }
}
