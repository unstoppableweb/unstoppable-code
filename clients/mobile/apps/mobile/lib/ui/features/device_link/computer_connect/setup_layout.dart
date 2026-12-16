import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';

/// One setup step over the whole screen: [header] at the top, [body] in the
/// space between, a little above its middle, and [footer] (the step's
/// actions and help) at the bottom within thumb reach. When large text makes
/// the step taller than the screen, it scrolls instead.
class SetupLayout extends StatelessWidget {
  const SetupLayout({
    super.key,
    required this.header,
    required this.body,
    this.footer = const [],
  });

  final List<Widget> header;
  final Widget body;
  final List<Widget> footer;

  /// Content sits a little above the middle, where the eye lands first.
  static const _bodyAlignment = Alignment(0, -0.25);

  @override
  Widget build(BuildContext context) => CustomScrollView(
    slivers: [
      // The padding sits inside the fill: SliverFillRemaining sizes to the
      // viewport and would push a surrounding SliverPadding's bottom inset
      // off screen.
      SliverFillRemaining(
        hasScrollBody: false,
        child: Padding(
          padding:
              CanopyScaffold.contentPaddingOf(context) +
              const EdgeInsets.fromLTRB(20, 16, 20, 24),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 480),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  ...header,
                  Expanded(
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 32),
                      child: Align(alignment: _bodyAlignment, child: body),
                    ),
                  ),
                  ...footer,
                ],
              ),
            ),
          ),
        ),
      ),
    ],
  );
}
