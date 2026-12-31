import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

typedef DecisionGroups = ({
  List<DecisionView> waiting,
  List<DecisionView> held,
  List<DecisionView> snoozed,
});

bool decisionIsAnswerable(DecisionView decision) => switch (decision.state) {
  DecisionState.open || DecisionState.held => true,
  _ => false,
};

bool asksTheSame(DecisionView a, DecisionView b) =>
    a.title == b.title &&
    a.summary == b.summary &&
    a.blocks == b.blocks &&
    a.context == b.context &&
    a.recommendation == b.recommendation &&
    listEquals(a.questions, b.questions) &&
    listEquals(a.artifacts, b.artifacts);

bool decisionIsSnoozed(DecisionView decision, DateTime now) =>
    decision.state == DecisionState.open &&
    (decision.snoozedUntilMs ?? 0) > now.millisecondsSinceEpoch;

DecisionGroups groupOpenDecisions(
  Iterable<DecisionView> decisions,
  DateTime now,
) {
  final waiting = <DecisionView>[];
  final held = <DecisionView>[];
  final snoozed = <DecisionView>[];
  for (final decision in decisions.where(decisionIsAnswerable)) {
    final group = decision.state == DecisionState.held
        ? held
        : decisionIsSnoozed(decision, now)
        ? snoozed
        : waiting;
    group.add(decision);
  }
  int oldestFirst(DecisionView a, DecisionView b) =>
      a.openedAtMs.compareTo(b.openedAtMs);
  return (
    waiting: waiting..sort(oldestFirst),
    held: held..sort(oldestFirst),
    snoozed: snoozed..sort(oldestFirst),
  );
}

List<DecisionView> answeredDecisions(Iterable<DecisionView> decisions) =>
    [
      for (final decision in decisions)
        if (!decisionIsAnswerable(decision)) decision,
    ]..sort(
      (a, b) => (b.closedAtMs ?? b.openedAtMs).compareTo(
        a.closedAtMs ?? a.openedAtMs,
      ),
    );

DateTime? nextSnoozeEnd(Iterable<DecisionView> decisions, DateTime now) {
  int? next;
  for (final decision in decisions) {
    final until = decision.snoozedUntilMs;
    if (until == null || !decisionIsSnoozed(decision, now)) continue;
    if (next == null || until < next) next = until;
  }
  return next == null ? null : DateTime.fromMillisecondsSinceEpoch(next);
}

Duration decisionWaited(DecisionView decision, DateTime now) {
  if (decision.closedAtMs != null) {
    return Duration(milliseconds: decision.waitedMs);
  }
  final waited = now.millisecondsSinceEpoch - decision.openedAtMs;
  return Duration(milliseconds: waited < 0 ? 0 : waited);
}

DecisionOptionView? recommendedOption(DecisionQuestionView question) =>
    question.options.where((option) => option.recommended).firstOrNull ??
    question.options.firstOrNull;

Map<String, String> pickedOptions(
  DecisionView decision,
  Map<String, String> picks,
) => {
  for (final question in decision.questions)
    question.questionId: ?question.options
        .where((option) => option.optionId == picks[question.questionId])
        .followedBy([?recommendedOption(question)])
        .firstOrNull
        ?.optionId,
};

List<DecisionPickView> changedPicks(
  DecisionView decision,
  Map<String, String> picks,
) {
  final chosen = pickedOptions(decision, picks);
  return [
    for (final question in decision.questions)
      if (chosen[question.questionId] case final optionId?
          when optionId != recommendedOption(question)?.optionId)
        DecisionPickView(questionId: question.questionId, optionId: optionId),
  ];
}

String? noteOrNull(String note) {
  final trimmed = note.trim();
  return trimmed.isEmpty ? null : trimmed;
}

DecisionAnswerView approvalOf(
  DecisionView decision,
  Map<String, String> picks,
  String note,
) {
  final changed = changedPicks(decision, picks);
  return changed.isEmpty
      ? DecisionAnswerView.approveRecommended(note: noteOrNull(note))
      : DecisionAnswerView.approveWithChanges(
          picks: changed,
          note: noteOrNull(note),
        );
}

String? answerNote(DecisionAnswerView answer) => switch (answer) {
  DecisionAnswerView_ApproveRecommended(:final note) ||
  DecisionAnswerView_ApproveWithChanges(:final note) ||
  DecisionAnswerView_Hold(:final note) ||
  DecisionAnswerView_Snooze(:final note) => note,
};

enum SnoozeChoice { hour, evening, tomorrow, week }

DateTime snoozeUntil(SnoozeChoice choice, DateTime now) {
  switch (choice) {
    case SnoozeChoice.hour:
      return now.add(const Duration(hours: 1));
    case SnoozeChoice.evening:
      final evening = DateTime(now.year, now.month, now.day, 17);
      return evening.isAfter(now.add(const Duration(minutes: 30)))
          ? evening
          : now.add(const Duration(hours: 4));
    case SnoozeChoice.tomorrow:
      return DateTime(now.year, now.month, now.day + 1, 9);
    case SnoozeChoice.week:
      return DateTime(now.year, now.month, now.day + 8 - now.weekday, 9);
  }
}

bool answerLanded(DecisionView decision, DecisionAnswerRequest request) =>
    decision.answers.any(
      (entry) =>
          entry.revision == request.revision + 1 &&
          entry.answer == request.answer,
    );

DecisionView projectAnswer(
  DecisionView decision,
  DecisionAnswerView answer,
  DateTime now,
) {
  final (state, snoozedUntil, closedAt) = switch (answer) {
    DecisionAnswerView_Hold() => (DecisionState.held, null, null),
    DecisionAnswerView_Snooze(:final untilMs) => (
      DecisionState.open,
      untilMs,
      null,
    ),
    _ => (DecisionState.answered, null, now.millisecondsSinceEpoch),
  };
  return DecisionView(
    decisionId: decision.decisionId,
    botId: decision.botId,
    state: state,
    revision: decision.revision,
    title: decision.title,
    summary: decision.summary,
    blocks: decision.blocks,
    context: decision.context,
    recommendation: decision.recommendation,
    questions: decision.questions,
    artifacts: decision.artifacts,
    ticket: decision.ticket,
    openedAtMs: decision.openedAtMs,
    closedAtMs: closedAt,
    snoozedUntilMs: snoozedUntil,
    replacedBy: decision.replacedBy,
    withdrawReason: decision.withdrawReason,
    answers: decision.answers,
    waitedMs: decision.waitedMs,
  );
}

({String url, String label})? pullRequestLink(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null ||
      uri.scheme != 'https' ||
      uri.host != 'github.com' ||
      uri.userInfo.isNotEmpty ||
      uri.hasPort) {
    return null;
  }
  final segments = uri.pathSegments;
  if (segments.length < 4 || segments[2] != 'pull') return null;
  final number = int.tryParse(segments[3]);
  if (number == null || number < 1) return null;
  final repository = '${segments[0]}/${segments[1]}';
  return (
    url: 'https://github.com/$repository/pull/$number',
    label: '$repository#$number',
  );
}

final _ticketIdentifier = RegExp(r'/issue/([A-Z][A-Z0-9]{0,9}-\d{1,7})(?:/|$)');

({String url, String label})? ticketLink(DecisionTicketView? ticket) {
  final uri = ticket == null ? null : Uri.tryParse(ticket.url);
  if (ticket == null || uri == null || uri.scheme != 'https') return null;
  final label = ticket.label;
  return (
    url: ticket.url,
    label: label != null
        ? '$label (${uri.host})'
        : _ticketIdentifier.firstMatch(uri.path)?.group(1) ?? uri.host,
  );
}

String fileNameOf(String path) => path.split('/').last;
