import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/search-field/canopy_search_field.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/navigation/home_orchestrator_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/typography.dart';

/// The most tiles the strip shows. Past it, the last tile opens every Bot.
const int homeBotStripLimit = 8;

/// The strip's Bots: [orchestrator] ahead of [custom], or none without a
/// custom Bot, since the Orchestrator alone is Home's composer.
List<HomeBotDestination> homeBotStripBots(
  HomeBotDestination orchestrator,
  List<HomeBotDestination> custom,
) => custom.isEmpty ? const [] : [orchestrator, ...custom];

/// The Bots the strip shows as faces, in the computer's order, and whether
/// an All tile ends it: [homeBotStripLimit] faces at most, one fewer when
/// the All tile takes the last place.
({List<HomeBotDestination> faces, bool showsAll}) homeBotStripTiles(
  List<HomeBotDestination> bots,
) => bots.length <= homeBotStripLimit
    ? (faces: bots, showsAll: false)
    : (faces: bots.sublist(0, homeBotStripLimit - 1), showsAll: true);

/// The Bots whose name contains [query], ignoring case and surrounding
/// spaces; every Bot for an empty query.
List<HomeBotDestination> filterHomeBots(
  List<HomeBotDestination> bots,
  String query,
) {
  final needle = query.trim().toLowerCase();
  if (needle.isEmpty) return bots;
  return [
    for (final bot in bots)
      if (bot.name.toLowerCase().contains(needle)) bot,
  ];
}

/// Home's row of the selected computer's Bots, under its title: each Bot's
/// face and name, which a tap opens at its Primary chat. It scrolls
/// sideways, and past [homeBotStripLimit] Bots ends with an All tile that
/// lists and searches every one. The Orchestrator leads it while there is
/// a custom Bot; without one nothing shows, as the Orchestrator alone is
/// Home's composer.
class HomeBotStrip extends StatelessWidget {
  const HomeBotStrip({super.key, required this.bots, required this.onOpen});

  final List<HomeBotDestination> bots;
  final ValueChanged<HomeRecentChat> onOpen;

  static const double _avatarSize = 48;
  static const double _tileWidth = 60;
  static const double _gap = 8;

  @override
  Widget build(BuildContext context) {
    if (bots.isEmpty) return const SizedBox.shrink();
    final tiles = homeBotStripTiles(bots);
    final labelHeight = MediaQuery.textScalerOf(context).scale(
      AppTypography.bodySmall.fontSize! * AppTypography.bodySmall.height!,
    );
    return Semantics(
      container: true,
      label: 'Bots',
      child: SizedBox(
        key: const ValueKey('home-bot-strip'),
        height: _avatarSize + 6 + labelHeight + 8,
        child: ListView.separated(
          scrollDirection: Axis.horizontal,
          clipBehavior: Clip.none,
          itemCount: tiles.faces.length + (tiles.showsAll ? 1 : 0),
          separatorBuilder: (_, _) => const SizedBox(width: _gap),
          itemBuilder: (context, index) {
            if (index == tiles.faces.length) {
              return _Tile(
                key: const ValueKey('home-bot-strip-all'),
                semanticsLabel: 'All ${bots.length} Bots',
                face: _AllFace(count: bots.length),
                label: 'All',
                onTap: () => _showAll(context),
              );
            }
            final bot = tiles.faces[index];
            return _Tile(
              key: ValueKey('home-bot-${bot.chat.key}'),
              semanticsLabel: bot.name,
              face: OrchestratorAvatar(avatar: bot.glyph, size: _avatarSize),
              label: bot.name,
              onTap: () => onOpen(bot.chat),
            );
          },
        ),
      ),
    );
  }

  Future<void> _showAll(BuildContext context) async {
    final chat = await showModalBottomSheet<HomeRecentChat>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      builder: (_) => _AllBotsSheet(bots: bots),
    );
    if (chat != null && context.mounted) onOpen(chat);
  }
}

class _Tile extends StatelessWidget {
  const _Tile({
    super.key,
    required this.semanticsLabel,
    required this.face,
    required this.label,
    required this.onTap,
  });

  final String semanticsLabel;
  final Widget face;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      button: true,
      label: semanticsLabel,
      excludeSemantics: true,
      child: CanopyPressable(
        onTap: onTap,
        borderRadius: BorderRadius.circular(AppRadii.lg),
        child: SizedBox(
          width: HomeBotStrip._tileWidth,
          child: Column(
            spacing: 6,
            children: [
              face,
              Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.center,
                style: AppTypography.bodySmall.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The All tile's face: how many Bots there are, on a muted circle.
class _AllFace extends StatelessWidget {
  const _AllFace({required this.count});

  final int count;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Container(
      width: HomeBotStrip._avatarSize,
      height: HomeBotStrip._avatarSize,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: colors['bg-muted'],
      ),
      child: Text(
        '$count',
        style: AppTypography.compactLabel.copyWith(
          color: colors.foregroundSecondary,
        ),
      ),
    );
  }
}

/// Every Bot in the strip, with a search by name. A tap closes
/// the sheet with the Bot's Primary chat.
class _AllBotsSheet extends StatefulWidget {
  const _AllBotsSheet({required this.bots});

  final List<HomeBotDestination> bots;

  @override
  State<_AllBotsSheet> createState() => _AllBotsSheetState();
}

class _AllBotsSheetState extends State<_AllBotsSheet> {
  final _query = TextEditingController();

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final shown = filterHomeBots(widget.bots, _query.text);
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: Column(
        key: const ValueKey('home-all-bots-sheet'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
            child: Semantics(
              header: true,
              child: Text(
                'Bots',
                style: AppTypography.sectionHeading.copyWith(
                  color: colors.foreground,
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: CanopySearchField(
              controller: _query,
              hintText: 'Search Bots',
              onChanged: (_) => setState(() {}),
            ),
          ),
          const SizedBox(height: 8),
          Flexible(
            child: shown.isEmpty
                ? Padding(
                    padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
                    child: Text(
                      'No Bots match',
                      style: AppTypography.body.copyWith(
                        color: colors.foregroundSecondary,
                      ),
                    ),
                  )
                : ListView.builder(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(8, 0, 8, 16),
                    itemCount: shown.length,
                    itemBuilder: (context, index) {
                      final bot = shown[index];
                      return CanopyPressable(
                        key: ValueKey('home-all-bots-${bot.chat.key}'),
                        pressedScale: 0.99,
                        borderRadius: BorderRadius.circular(AppRadii.lg),
                        onTap: () => Navigator.of(context).pop(bot.chat),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 10,
                          ),
                          child: Row(
                            spacing: 12,
                            children: [
                              OrchestratorAvatar(avatar: bot.glyph, size: 32),
                              Expanded(
                                child: Text(
                                  bot.name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppTypography.bodyLarge.copyWith(
                                    color: colors.foreground,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
