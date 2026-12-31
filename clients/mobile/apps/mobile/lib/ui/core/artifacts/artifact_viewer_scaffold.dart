import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';

class ArtifactViewerScaffold extends StatelessWidget {
  const ArtifactViewerScaffold({
    super.key,
    required this.title,
    required this.child,
    this.subtitle,
    this.trailing,
  });

  final String title;
  final String? subtitle;
  final Widget? trailing;
  final Widget child;

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: CanopyAppBar(
      leading: CanopyIconButton(
        glyph: CanopyGlyph.crossMedium,
        tooltip: 'Close',
        onPressed: () => Navigator.of(context).maybePop(),
      ),
      content: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: switch (subtitle) {
        final subtitle? => Text(
          subtitle,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        null => null,
      },
      trailing: trailing,
    ),
    body: Builder(
      builder: (context) => Padding(
        padding: CanopyScaffold.contentPaddingOf(context),
        child: child,
      ),
    ),
  );
}

class ArtifactLoading extends StatelessWidget {
  const ArtifactLoading({super.key});

  @override
  Widget build(BuildContext context) =>
      const Center(child: CometSpinner(semanticsLabel: 'Loading'));
}
