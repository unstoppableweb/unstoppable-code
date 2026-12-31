import 'package:flutter/material.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/chat/widgets/step_chevron.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/brain_icon.dart';

class ThinkingRow extends StatefulWidget {
  const ThinkingRow({super.key, required this.part});

  final ChatPart part;

  @override
  State<ThinkingRow> createState() => _ThinkingRowState();
}

class _ThinkingRowState extends State<ThinkingRow> {
  static const double _panelMaxHeight = 300;

  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final muted = colors.foregroundSecondary;
    final text = widget.part.thinkingText;
    final expanded = _expanded && text != null;
    final preview = text == null
        ? null
        : text.length > 80
        ? '${text.substring(0, 80)}…'
        : text;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Semantics(
          container: true,
          button: text != null,
          expanded: text == null ? null : expanded,
          child: InkWell(
            onTap: text == null
                ? null
                : () => setState(() => _expanded = !_expanded),
            borderRadius: BorderRadius.circular(AppRadii.sm),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(
                children: [
                  SizedBox(
                    width: 16,
                    height: 16,
                    child: Center(child: BrainIcon(size: 14, color: muted)),
                  ),
                  const SizedBox(width: 6),
                  Text(
                    'Thinking',
                    style: AppTypography.bodySmall.copyWith(color: muted),
                  ),
                  if (!expanded && preview != null) ...[
                    const SizedBox(width: 8),
                    Flexible(
                      child: Text(
                        preview,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(color: muted),
                      ),
                    ),
                  ],
                  if (text != null) ...[
                    const SizedBox(width: 4),
                    StepChevron(open: expanded),
                  ],
                ],
              ),
            ),
          ),
        ),
        if (expanded)
          Padding(
            padding: const EdgeInsets.only(left: 22, top: 2, bottom: 4),
            child: Container(
              key: const ValueKey('thinking-panel'),
              constraints: const BoxConstraints(maxHeight: _panelMaxHeight),
              clipBehavior: Clip.antiAlias,
              decoration: BoxDecoration(
                color: colors.foreground.withValues(alpha: 0.02),
                border: Border.all(color: colors.border),
                borderRadius: BorderRadius.circular(AppRadii.sm),
              ),
              child: SingleChildScrollView(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 8,
                ),
                child: SizedBox(
                  width: double.infinity,
                  child: Text(
                    text,
                    style: AppTypography.code.copyWith(color: muted),
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
