import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';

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

  static const _bodyAlignment = Alignment(0, -0.25);

  @override
  Widget build(BuildContext context) => CustomScrollView(
    slivers: [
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
