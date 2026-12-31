import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/typography.dart';

import 'decision_pill.dart';
import 'decision_rules.dart';
import 'decision_text.dart';
import 'decisions_source.dart';

class DecisionCard extends StatelessWidget {
  const DecisionCard({
    super.key,
    required this.decision,
    required this.bot,
    required this.now,
    required this.onTap,
  });

  final DecisionView decision;
  final DecisionBot? bot;
  final DateTime now;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final secondary = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    final suggestion = decision.questions.length == 1
        ? recommendedOption(decision.questions.single)?.label
        : null;
    return CanopyCard(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 6,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                DecisionBotName(bot: bot),
                DecisionStateLabel(decision: decision, now: now),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              decision.title,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: AppTypography.strongTitle.copyWith(
                fontSize: 16,
                height: 22 / 16,
                color: colors.foreground,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              decision.summary,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: AppTypography.body.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
            if (decisionIsAnswerable(decision) && suggestion != null) ...[
              const SizedBox(height: 8),
              Text(
                'Suggested: $suggestion',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: secondary,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class DecisionBotName extends StatelessWidget {
  const DecisionBotName({super.key, required this.bot});

  final DecisionBot? bot;

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    spacing: 6,
    children: [
      ExcludeSemantics(child: OrchestratorAvatar(avatar: bot?.glyph, size: 20)),
      Flexible(
        child: Text(
          bot?.name ?? 'Bot',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppTypography.compactLabel.copyWith(
            color: AppColors.of(context).foregroundSecondary,
          ),
        ),
      ),
    ],
  );
}

class DecisionStateLabel extends StatelessWidget {
  const DecisionStateLabel({
    super.key,
    required this.decision,
    required this.now,
  });

  final DecisionView decision;
  final DateTime now;

  @override
  Widget build(BuildContext context) {
    final until = decision.snoozedUntilMs;
    if (!decisionIsAnswerable(decision)) {
      return DecisionPill(
        label: closedText(decision),
        tone: decision.state == DecisionState.answered
            ? DecisionPillTone.positive
            : DecisionPillTone.neutral,
      );
    }
    if (decision.state == DecisionState.held) {
      return const DecisionPill(
        label: 'On hold',
        tone: DecisionPillTone.neutral,
      );
    }
    if (until != null && decisionIsSnoozed(decision, now)) {
      final when = whenText(
        context,
        DateTime.fromMillisecondsSinceEpoch(until),
        now,
      );
      return DecisionPill(
        label: 'Snoozed until $when',
        tone: DecisionPillTone.neutral,
      );
    }
    return DecisionPill(
      label: waitedText(decisionWaited(decision, now)),
      tone: DecisionPillTone.attention,
    );
  }
}
