import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';

import 'decision_rules.dart';
import 'decisions_inbox.dart';

String waitedText(Duration waited) => switch (waited) {
  Duration(inMinutes: < 1) => 'New',
  Duration(:final inMinutes) when inMinutes < 60 => 'Waiting ${inMinutes}m',
  Duration(:final inHours) when inHours < 24 => 'Waiting ${inHours}h',
  Duration(:final inDays) => 'Waiting ${inDays}d',
};

const _weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

String whenText(BuildContext context, DateTime at, DateTime now) {
  final localizations = MaterialLocalizations.of(context);
  final time = localizations.formatTimeOfDay(
    TimeOfDay.fromDateTime(at),
    alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
  );
  final day = at.difference(now).abs() < const Duration(days: 6)
      ? _weekdays[at.weekday - 1]
      : localizations.formatShortMonthDay(at);
  return '$day $time';
}

String answerText(DecisionAnswerView answer) => switch (answer) {
  DecisionAnswerView_ApproveRecommended() => 'Approved as recommended',
  DecisionAnswerView_ApproveWithChanges() => 'Approved with changes',
  DecisionAnswerView_Hold() => 'On hold',
  DecisionAnswerView_Snooze() => 'Snoozed',
};

String closedText(DecisionView decision) => switch (decision.state) {
  DecisionState.withdrawn => 'Withdrawn by the Bot',
  DecisionState.replaced => 'Replaced by a newer decision',
  _ => switch (decision.answers.lastOrNull?.answer) {
    final answer? => answerText(answer),
    null => 'Answered',
  },
};

String deliveryText(DecisionDelivery delivery, String botName) =>
    switch (delivery) {
      DecisionDelivery.pending => 'Waiting to reach $botName',
      DecisionDelivery.delivered => 'Sent to $botName',
      DecisionDelivery.undeliverable => "Couldn't reach $botName",
    };

String nextStepText(
  BuildContext context,
  DecisionAnswerView answer,
  String botName,
  DateTime now,
) => switch (answer) {
  DecisionAnswerView_Hold() => '$botName leaves this alone until you answer.',
  DecisionAnswerView_Snooze(:final untilMs) =>
    'This comes back to Waiting for you '
        '${whenText(context, DateTime.fromMillisecondsSinceEpoch(untilMs), now)}.',
  _ => '$botName picks this up in its chat.',
};

String snoozeText(SnoozeChoice choice) => switch (choice) {
  SnoozeChoice.hour => 'For 1 hour',
  SnoozeChoice.evening => 'Until this evening',
  SnoozeChoice.tomorrow => 'Until tomorrow morning',
  SnoozeChoice.week => 'Until next week',
};

typedef SendText = ({String state, String? explanation});

SendText sendText(
  DecisionSend send, {
  required String botName,
  required String computerName,
  required bool online,
  required DecisionView? decision,
}) => switch (send.phase) {
  DecisionSendPhase.undoable => (
    state: answerText(send.request.answer),
    explanation: null,
  ),
  DecisionSendPhase.sending => (
    state: 'Sending to $computerName',
    explanation: null,
  ),
  DecisionSendPhase.checking => (
    state: 'Checking whether $computerName has your answer',
    explanation: null,
  ),
  DecisionSendPhase.sent => switch (decision?.answers.lastOrNull?.delivery) {
    DecisionDelivery.delivered => (
      state: 'Sent to $botName',
      explanation: null,
    ),
    final delivery? => (
      state: 'Sent to $computerName.',
      explanation: '${deliveryText(delivery, botName)}.',
    ),
    null => (state: 'Sent to $computerName', explanation: null),
  },
  DecisionSendPhase.notSent when send.uncertain => (
    state: "Your answer didn't go through.",
    explanation: '$computerName still shows this decision as open.',
  ),
  DecisionSendPhase.notSent => (
    state: "Your answer wasn't sent.",
    explanation: online
        ? 'Nothing reached $botName.'
        : '$computerName is offline. Your picks and note are kept.',
  ),
  DecisionSendPhase.unconfirmed => (
    state: "Couldn't confirm your answer.",
    explanation:
        'It may have reached $botName. Check again before you answer again.',
  ),
  DecisionSendPhase.changed => (
    state: 'This decision changed before your answer was sent.',
    explanation: decision != null && decisionIsAnswerable(decision)
        ? 'Review it and answer again.'
        : 'It no longer needs an answer.',
  ),
  DecisionSendPhase.refused => (
    state: "This answer can't be accepted.",
    explanation:
        'A snooze must end in the future, and a decision can be held or '
        'snoozed only a few times. Choose another answer.',
  ),
  DecisionSendPhase.gone => (
    state: 'This decision is no longer here.',
    explanation: "Your answer wasn't needed.",
  ),
};
