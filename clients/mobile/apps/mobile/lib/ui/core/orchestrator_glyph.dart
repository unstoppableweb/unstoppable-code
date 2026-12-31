import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, BotGlyphView_ImageUrl;
import 'package:flutter/widgets.dart';
import 'package:mobile/core/design-system/bot/bot_glyph.dart';
import 'package:mobile/core/design-system/bot/bot_picture.dart';

class OrchestratorGlyph extends StatelessWidget {
  const OrchestratorGlyph({
    super.key,
    required this.avatar,
    required this.size,
    required this.fallback,
  });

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

class OrchestratorAvatar extends StatelessWidget {
  const OrchestratorAvatar({
    super.key,
    required this.avatar,
    required this.size,
  });

  final BotGlyphView? avatar;
  final double size;

  @override
  Widget build(BuildContext context) => OrchestratorGlyph(
    avatar: avatar,
    size: size,
    fallback: BotGlyph(value: const BotGlyphView.default_(), size: size),
  );
}
