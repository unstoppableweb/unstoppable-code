import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, BotGlyphView_ImageUrl;
import 'package:flutter/widgets.dart';
import 'package:mobile/core/design-system/bot/bot_glyph.dart';
import 'package:mobile/core/design-system/bot/bot_picture.dart';

/// The Orchestrator's mark where the phone names it (CAN-10020): the avatar
/// its person picked on that computer, which the core read from its hello
/// or `bots:list`, else the surface's own [fallback], as desktop's
/// `OrchestratorGlyph`. A picture shows [fallback] too while it loads or
/// when it can't.
class OrchestratorGlyph extends StatelessWidget {
  const OrchestratorGlyph({
    super.key,
    required this.avatar,
    required this.size,
    required this.fallback,
  });

  /// Null for the default mark, or from a computer that predates it.
  final BotGlyphView? avatar;
  final double size;
  final Widget fallback;

  @override
  Widget build(BuildContext context) => switch (avatar) {
    BotGlyphView_ImageUrl(:final url) => BotPicture(
      url: url,
      size: size,
      fallback: fallback,
    ),
    final avatar? => BotGlyph(value: avatar, size: size),
    null => fallback,
  };
}

/// The Orchestrator's [avatar] in a [size] circle, where a surface shows it
/// as an avatar rather than in place of an icon. Its default Bot mark stands
/// in while a picture loads or when it can't, so the circle never changes
/// shape or size.
class OrchestratorAvatar extends StatelessWidget {
  const OrchestratorAvatar({
    super.key,
    required this.avatar,
    required this.size,
  });

  /// Null for the default mark.
  final BotGlyphView? avatar;
  final double size;

  @override
  Widget build(BuildContext context) => OrchestratorGlyph(
    avatar: avatar,
    size: size,
    fallback: BotGlyph(value: const BotGlyphView.default_(), size: size),
  );
}
