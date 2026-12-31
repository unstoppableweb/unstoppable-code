import 'package:flutter/material.dart';
import 'package:mobile/ui/core/dimens.dart';

class WorkspaceNavigationRow extends StatelessWidget {
  const WorkspaceNavigationRow({
    super.key,
    required this.title,
    required this.metadata,
    this.leading,
    this.titleSignals = const SizedBox.shrink(),
    this.onTap,
    this.centerLeading = false,
    this.titleStyle,
  });
  final String title;

  final TextStyle? titleStyle;
  final Widget metadata, titleSignals;
  final Widget? leading;
  final VoidCallback? onTap;
  final bool centerLeading;
  @override
  Widget build(BuildContext context) {
    final style = titleStyle ?? Theme.of(context).textTheme.bodyLarge;
    return MergeSemantics(
      child: Semantics(
        button: onTap != null,
        child: InkWell(
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 56),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(
                AppDimens.navRowLeadingInset,
                8,
                4,
                8,
              ),
              child: Row(
                crossAxisAlignment: centerLeading
                    ? CrossAxisAlignment.center
                    : CrossAxisAlignment.start,
                children: [
                  if (leading != null) ...[
                    SizedBox(
                      key: const ValueKey('worktree-leading'),
                      width: AppDimens.navRowLeadingSize,
                      height:
                          MediaQuery.textScalerOf(
                            context,
                          ).scale(style?.fontSize ?? 16) *
                          (style?.height ?? 1.5),
                      child: Center(child: leading),
                    ),
                    const SizedBox(width: AppDimens.navRowLeadingGap),
                  ],
                  Expanded(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                title,
                                key: const ValueKey('worktree-title'),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: style,
                              ),
                            ),
                            titleSignals,
                          ],
                        ),
                        const SizedBox(height: 2),
                        metadata,
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
