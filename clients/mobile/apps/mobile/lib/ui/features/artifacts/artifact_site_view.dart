import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/data/models/artifact_site.dart';
import 'package:mobile/ui/core/artifacts/artifact_host_page.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/chat/widgets/draft_option_sheet.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

class ArtifactSiteView extends StatefulWidget {
  const ArtifactSiteView({
    super.key,
    required this.title,
    required this.bytes,
    required this.onLink,
    required this.onFailed,
    this.page,
    this.fragment,
  });

  final String title;
  final Uint8List bytes;
  final String? page;
  final String? fragment;
  final ValueChanged<String> onLink;
  final VoidCallback onFailed;

  @override
  State<ArtifactSiteView> createState() => _ArtifactSiteViewState();
}

class _ArtifactSiteViewState extends State<ArtifactSiteView> {
  late final _site = ArtifactSite.parse(
    utf8.decode(widget.bytes, allowMalformed: true),
  );
  late String _path = switch (widget.page) {
    final page? => _site?.page(page)?.path ?? page,
    null => ArtifactSite.entryPath,
  };
  late ArtifactScroll? _scroll = switch (widget.fragment) {
    final fragment? => (fragment: fragment, key: 0),
    null => null,
  };
  int _scrolls = 0;

  @override
  void initState() {
    super.initState();
    if (_site == null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) widget.onFailed();
      });
    }
  }

  void _show(String path, {String? fragment}) => setState(() {
    final samePage = path == _path;
    _path = path;
    _scroll = fragment == null && !samePage
        ? null
        : (fragment: fragment ?? '', key: ++_scrolls);
  });

  void _request(ArtifactSite site, ArtifactRequest request) {
    switch (request) {
      case ArtifactLinkRequest(:final url):
        widget.onLink(url);
      case ArtifactPageRequest(:final href):
        switch (site.navigate(_path, href)) {
          case ArtifactSiteTo(:final path, :final fragment):
            _show(path, fragment: fragment);
          case ArtifactSiteMissing(:final path):
            _show(path);
          case null:
            return;
        }
    }
  }

  Future<void> _choose(ArtifactSite site) async {
    final tint = AppColors.of(context).foregroundSecondary;
    final path = await showDraftOptionSheet(
      context,
      title: 'Pages',
      keyPrefix: 'artifact-page',
      selectedId: _path,
      options: [
        for (final page in site.pages)
          (
            id: page.path,
            name: page.path,
            icon: CanopyIcon(glyph: CanopyGlyph.fileText, size: 14, tint: tint),
            subtitle: null,
          ),
      ],
    );
    if (mounted && path != null && path != _path) _show(path);
  }

  @override
  Widget build(BuildContext context) {
    final site = _site;
    if (site == null) return const SizedBox.shrink();
    final page = site.page(_path);
    return Column(
      children: [
        if (site.pages.length > 1) _switcher(context, site),
        Expanded(
          child: page == null
              ? StateMessageView(
                  glyph: CanopyGlyph.layoutWindow,
                  title: 'Page not found',
                  message: "This artifact doesn't have a page at this address.",
                  actionLabel: 'Go to the first page',
                  onAction: () => _show(ArtifactSite.entryPath),
                )
              : ArtifactWebView(
                  key: ValueKey(page.path),
                  html: page.html,
                  title: widget.title,
                  network: ArtifactNetwork.web,
                  scroll: _scroll,
                  onRequest: (request) => _request(site, request),
                  onState: (state) {
                    if (state.phase.failed) widget.onFailed();
                  },
                  onStopped: widget.onFailed,
                ),
        ),
      ],
    );
  }

  Widget _switcher(BuildContext context, ArtifactSite site) {
    final colors = AppColors.of(context);
    return Semantics(
      button: true,
      label: 'Page $_path, ${site.pages.length} pages',
      hint: 'Shows all pages',
      excludeSemantics: true,
      onTap: () => unawaited(_choose(site)),
      child: CanopyPressable(
        key: const ValueKey('artifact-pages'),
        onTap: () => unawaited(_choose(site)),
        borderRadius: BorderRadius.circular(AppRadii.md),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 44),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Row(
              children: [
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          _path,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.body.copyWith(
                            color: colors.foreground,
                          ),
                        ),
                      ),
                      const SizedBox(width: 4),
                      CanopyIcon(
                        glyph: CanopyGlyph.chevronDownSmall,
                        size: 16,
                        tint: colors.foregroundSecondary,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                Text(
                  '${site.pages.length} pages',
                  style: AppTypography.bodySmall.copyWith(
                    color: colors.foregroundSecondary,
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
