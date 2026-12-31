import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/services/delivered_decision_alerts.dart';
import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'package:mobile/ui/features/decisions/decision_rules.dart';
import 'package:mobile/ui/features/decisions/decision_screen.dart';
import 'package:mobile/ui/features/decisions/decisions_inbox.dart';
import 'package:mobile/ui/features/decisions/decisions_source.dart';
import 'package:mobile/ui/features/device_link/computer_connect/account_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/account_wait.dart';
import 'package:mobile/ui/features/device_link/computer_connect/computer_chat_row.dart';
import 'package:mobile/ui/features/device_link/computer_connect/home_openers.dart';
import 'package:mobile/ui/features/device_link/computer_link_model.dart';

const _orchestratorBotId = 'app_advisor';

const _tapBudget = Duration(seconds: 8);

class ComputerDecisions extends ChangeNotifier {
  ComputerDecisions({
    required this.account,
    required this.rows,
    this.now = DateTime.now,
  }) {
    account.addListener(_followSelection);
    _followSelection();
  }

  final ComputerAccountModel account;
  final ComputerChatRows rows;
  final DateTime Function() now;

  final _inboxes = <String, DecisionsInbox>{};
  DecisionsInbox? _selected;
  bool _foreground = true;

  DecisionsInbox? get selected => _selected;

  void setForeground(bool foreground) {
    _foreground = foreground;
    _selected?.setActive(foreground);
  }

  void _followSelection() {
    final id = account.sessions.selectedId;
    final connection = account.sessions.selected?.chats.connection;
    final next = id == null || connection == null
        ? null
        : _inboxes.putIfAbsent(
            id,
            () => DecisionsInbox(
              source: _ComputerDecisionsSource(this, id, connection),
              now: now,
            ),
          );
    if (identical(next, _selected)) return;
    final previous = _selected;
    _selected = next;
    previous?.removeListener(notifyListeners);
    previous?.setActive(false);
    next?.addListener(notifyListeners);
    next?.setActive(_foreground);
    notifyListeners();
  }

  List<HomeDecision> get waiting {
    final inbox = _selected;
    if (inbox == null || !inbox.available) return const [];
    return [
      for (final decision in inbox.groups.waiting.take(homeDecisionCardsShown))
        HomeDecision(
          id: decision.decisionId,
          title: decision.title,
          botName: inbox.source.bot(decision.botId)?.name ?? 'Bot',
          openedAt: DateTime.fromMillisecondsSinceEpoch(decision.openedAtMs),
        ),
    ];
  }

  void open(BuildContext context, String decisionId) {
    final inbox = _selected;
    if (inbox != null) _openIn(inbox, context, decisionId);
  }

  void _openIn(DecisionsInbox inbox, BuildContext context, String decisionId) {
    Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => DecisionScreen(inbox: inbox, decisionId: decisionId),
      ),
    );
  }

  Future<void Function(BuildContext context)?> resolveDecision({
    required String computerId,
    required String decisionId,
  }) async {
    final expired = Completer<void>();
    final timer = Timer(_tapBudget, expired.complete);
    try {
      if (!await untilAccount(account, () => account.ready, expired.future)) {
        return null;
      }
      if (!account.computers.any((computer) => computer.id == computerId)) {
        return null;
      }
      unawaited(account.select(computerId));
      final selected = await untilAccount(
        account,
        () =>
            account.sessions.selectedId == computerId &&
            account.sessions.selected != null,
        expired.future,
      );
      if (!selected) return null;
      final inbox = _inboxes[computerId];
      if (inbox == null) return null;
      return (context) => _openIn(inbox, context, decisionId);
    } finally {
      timer.cancel();
    }
  }

  void _clearSettledAlerts(String computerId, List<DecisionView> open) {
    unawaited(
      keepDeliveredDecisionAlerts(
        computerId: computerId,
        waiting: [
          for (final decision in groupOpenDecisions(open, now()).waiting)
            decision.decisionId,
        ],
      ).onError((error, stack) {
        FlutterError.reportError(
          FlutterErrorDetails(exception: error ?? 'unknown', stack: stack),
        );
      }),
    );
  }

  @override
  void dispose() {
    account.removeListener(_followSelection);
    _selected?.removeListener(notifyListeners);
    for (final inbox in _inboxes.values) {
      inbox.dispose();
    }
    super.dispose();
  }
}

final class _ComputerDecisionsSource implements DecisionsSource {
  _ComputerDecisionsSource(this._owner, this._id, this._connection);

  final ComputerDecisions _owner;
  final String _id;
  final ComputerLinkModel _connection;

  DecisionsService? get _service => _owner.account.sessions.decisionsFor(_id);

  @override
  void addListener(VoidCallback listener) => _connection.addListener(listener);
  @override
  void removeListener(VoidCallback listener) =>
      _connection.removeListener(listener);

  @override
  String get computerName =>
      _owner.account.computers
          .where((computer) => computer.id == _id)
          .firstOrNull
          ?.name ??
      _connection.hostName ??
      'Your computer';

  @override
  DecisionsSupport get support => _connection.decisions;
  @override
  int? get session => _connection.connectedSession;
  @override
  int get changes => _connection.botsChanges;
  @override
  Future<void> reconnect() => _connection.reconnect();

  @override
  DecisionBot? bot(String botId) {
    final rows = _owner.rows;
    if (botId == _orchestratorBotId) {
      return (
        name: orchestratorDisplayName(_connection.orchestratorName),
        glyph: _connection.orchestratorGlyph,
        openChat: _opener(rows.orchestratorPrimary(_id, computerName)),
      );
    }
    final bot = _connection.customBots
        .where((bot) => bot.botId == botId)
        .firstOrNull;
    if (bot == null) return null;
    final chat = rows.bot(_id, computerName, bot);
    return (
      name: bot.name,
      glyph: bot.glyph,
      openChat: chat == null ? null : _opener(chat),
    );
  }

  void Function(BuildContext context)? _opener(HomeRecentChat chat) =>
      session == null
      ? null
      : (context) => chat.open(context, recentPageHost(Navigator.of(context)));

  @override
  String requestKey() => _service!.requestKey();

  @override
  Future<DecisionsOutcome> list({required bool closed}) async {
    final outcome = await _service?.list(closed: closed);
    if (outcome case DecisionsOutcome_Listed(
      :final decisions,
      unreadable: 0,
    ) when !closed) {
      _owner._clearSettledAlerts(_id, decisions);
    }
    return outcome ??
        const DecisionsOutcome.problem(problem: DecisionsProblem.unavailable);
  }

  @override
  Future<DecisionAnswerOutcome> answer(DecisionAnswerRequest request) async =>
      await _service?.answer(request: request) ??
      const DecisionAnswerOutcome.notSent();

  @override
  Future<DecisionFileOutcome> readFile({
    required String botId,
    required String decisionId,
    required String path,
  }) async =>
      await _service?.readFile(
        botId: botId,
        decisionId: decisionId,
        path: path,
      ) ??
      const DecisionFileOutcome.problem(
        problem: DecisionFileProblem.unavailable,
      );
}
