import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/artifacts/artifact_text.dart';

CanopyGlyph artifactGlyph(SharedArtifactKind kind) => switch (kind) {
  SharedArtifactKind.html => CanopyGlyph.globe,
  SharedArtifactKind.markdown => CanopyGlyph.fileText,
  SharedArtifactKind.image => CanopyGlyph.images1,
  SharedArtifactKind.pdf => CanopyGlyph.fileText,
  SharedArtifactKind.site => CanopyGlyph.layoutWindow,
  SharedArtifactKind.live => CanopyGlyph.play,
};

class ArtifactCard extends StatelessWidget {
  const ArtifactCard({
    super.key,
    required this.artifact,
    required this.now,
    this.showAuthor = false,
    this.poster,
    this.onTap,
  });

  final SharedArtifact artifact;
  final DateTime now;
  final bool showAuthor;
  final Future<Uint8List?>? poster;
  final VoidCallback? onTap;

  static const _posterWidth = 92.0;

  @override
  Widget build(BuildContext context) {
    final secondary = AppTypography.bodySmall.copyWith(
      color: AppColors.of(context).foregroundSecondary,
    );
    final author = showAuthor ? artifact.authorName : null;
    return MergeSemantics(
      child: Semantics(
        button: onTap != null,
        child: CanopyCard(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                CanopySkeletonBlock(
                  radius: AppRadii.md,
                  child: SizedBox(
                    width: _posterWidth,
                    height: _posterWidth * 2 / 3,
                    child: _Thumbnail(kind: artifact.kind, poster: poster),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 2,
                    children: [
                      Text(
                        artifact.title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.strongTitle.copyWith(
                          color: AppColors.of(context).foreground,
                        ),
                      ),
                      Text(
                        '${artifactKindText(artifact)} · '
                        '${artifactAudienceText(artifact)}',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: secondary,
                      ),
                      Text(
                        [
                          if (artifact.takenDown)
                            'Taken down'
                          else if (artifact.kind == SharedArtifactKind.live)
                            artifact.connected ? 'Online' : 'Offline',
                          artifactUpdatedText(artifact.updatedAt, now: now),
                          if (author != null) 'by $author',
                        ].join(' · '),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: secondary,
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Thumbnail extends StatelessWidget {
  const _Thumbnail({required this.kind, required this.poster});

  final SharedArtifactKind kind;
  final Future<Uint8List?>? poster;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final glyph = Center(
      child: CanopyIcon(
        glyph: artifactGlyph(kind),
        size: 24,
        tint: colors.foregroundMuted,
      ),
    );
    return ExcludeSemantics(
      child: Container(
        clipBehavior: Clip.antiAlias,
        decoration: BoxDecoration(
          color: colors['bg-muted'],
          borderRadius: BorderRadius.circular(AppRadii.md),
        ),
        child: FutureBuilder<Uint8List?>(
          key: ObjectKey(poster),
          future: poster,
          builder: (context, snapshot) => switch (snapshot.data) {
            final bytes? => Image.memory(
              bytes,
              fit: BoxFit.cover,
              alignment: Alignment.topCenter,
              cacheWidth:
                  (ArtifactCard._posterWidth *
                          MediaQuery.devicePixelRatioOf(context))
                      .round(),
              gaplessPlayback: true,
              errorBuilder: (_, _, _) => glyph,
            ),
            null => glyph,
          },
        ),
      ),
    );
  }
}
