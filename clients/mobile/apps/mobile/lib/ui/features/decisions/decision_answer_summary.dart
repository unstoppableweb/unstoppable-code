import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'decision_pill.dart';
import 'decision_rules.dart';
import 'decision_text.dart';

class DecisionAnswerSummary extends StatelessWidget {
  const DecisionAnswerSummary({
    super.key,
    required this.decision,
    required this.answer,
    required this.entry,
    required this.botName,
    required this.now,
  });

  final DecisionView decision;
  final DecisionAnswerView answer;
  final DecisionAnswerEntryView? entry;
  final String botName;
  final DateTime now;

  Iterable<(String, String)> get _picks sync* {
    if (answer case DecisionAnswerView_ApproveWithChanges(:final picks)) {
      for (final pick in picks) {
        final question = decision.questions
            .where((it) => it.questionId == pick.questionId)
            .firstOrNull;
        final option = question?.options
            .where((it) => it.optionId == pick.optionId)
            .firstOrNull;
        if (question != null && option != null) {
          yield (question.prompt, option.label);
        }
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final body = AppTypography.body.copyWith(color: colors.foreground);
    final quiet = body.copyWith(color: colors.foregroundSecondary);
    final entry = this.entry;
    final approved = switch (answer) {
      DecisionAnswerView_ApproveRecommended() ||
      DecisionAnswerView_ApproveWithChanges() => true,
      _ => false,
    };
    Widget line(String label, String value) => Text.rich(
      TextSpan(
        children: [
          TextSpan(text: '$label ', style: quiet),
          TextSpan(text: value),
        ],
      ),
      style: body,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 8,
      children: [
        DecisionPill(
          label: answerText(answer),
          tone: approved ? DecisionPillTone.positive : DecisionPillTone.neutral,
        ),
        for (final (prompt, label) in _picks) line(prompt, label),
        if (answerNote(answer) case final note?) line('Your note:', note),
        Text(nextStepText(context, answer, botName, now), style: quiet),
        if (entry != null)
          Text(
            [
              'Answered ${whenText(context, DateTime.fromMillisecondsSinceEpoch(entry.answeredAtMs), now)}',
              deliveryText(entry.delivery, botName),
            ].join(' · '),
            style: AppTypography.bodySmall.copyWith(
              color: colors.foregroundSecondary,
            ),
          ),
      ],
    );
  }
}
