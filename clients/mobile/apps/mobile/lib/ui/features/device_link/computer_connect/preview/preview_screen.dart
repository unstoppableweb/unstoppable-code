import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/core/design-system/text-field/canopy_text_field.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/proxied_page/proxied_web_view.dart';
import 'package:mobile/ui/core/typography.dart';

import 'preview_model.dart';
import 'preview_ports.dart';
import 'preview_servers.dart';

const previewConsentLabel =
    "Let paired computers and phones open this computer's local web servers "
    '(localhost)';

class ComputerPreviewScreen extends StatefulWidget {
  const ComputerPreviewScreen({
    super.key,
    required this.preview,
    required this.projectId,
    required this.worktreeId,
    this.computerName,
  });

  final ComputerPreview preview;
  final String projectId;
  final String worktreeId;

  final String? computerName;

  @override
  State<ComputerPreviewScreen> createState() => _ComputerPreviewScreenState();
}

class _ComputerPreviewScreenState extends State<ComputerPreviewScreen> {
  late final _model = ComputerPreviewModel(
    preview: widget.preview,
    projectId: widget.projectId,
    worktreeId: widget.worktreeId,
  );

  @override
  void initState() {
    super.initState();
    unawaited(_model.start());
  }

  @override
  void dispose() {
    _model.dispose();
    super.dispose();
  }

  void _chooseServer() {
    unawaited(_model.refreshServers());
    unawaited(
      showModalBottomSheet<void>(
        context: context,
        showDragHandle: true,
        isScrollControlled: true,
        builder: (context) => Padding(
          padding: EdgeInsets.only(
            bottom: MediaQuery.viewInsetsOf(context).bottom,
          ),
          child: SafeArea(
            key: const ValueKey('preview-servers-sheet'),
            child: ListenableBuilder(
              listenable: _model,
              builder: (context, _) => SingleChildScrollView(
                child: _ServerChooser(
                  model: _model,
                  padding: const EdgeInsets.fromLTRB(
                    AppDimens.padding16,
                    0,
                    AppDimens.padding16,
                    AppDimens.padding16,
                  ),
                  onChosen: () => Navigator.of(context).pop(),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _model,
    builder: (context, _) {
      final open = _model.phase == PreviewPhase.open;
      final server = _model.servers
          .where((s) => s.url == _model.url)
          .firstOrNull;
      return CanopyScaffold(
        appBar: CanopyAppBar(
          automaticallyImplyLeading: true,
          actionExtent: 96,
          content: Text(
            'Preview',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: Theme.of(context).textTheme.titleMedium,
          ),
          subtitle: _model.url == null
              ? null
              : Text(
                  [?server?.label, _hostPort(_model.url!)].join(' · '),
                  key: const ValueKey('preview-address'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
          trailing: open
              ? Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    CanopyIconButton(
                      key: const ValueKey('preview-servers'),
                      glyph: CanopyGlyph.server,
                      tooltip: 'Choose a server',
                      onPressed: _chooseServer,
                    ),
                    CanopyIconButton(
                      key: const ValueKey('preview-reload'),
                      glyph: CanopyGlyph.arrowRotateClockwise,
                      tooltip: 'Reload',
                      onPressed: _model.url == null ? null : _model.reload,
                    ),
                  ],
                )
              : null,
        ),
        body: Builder(builder: (context) => _body(context)),
      );
    },
  );

  String get _computer => widget.computerName ?? 'your computer';
  String get _computerCapital => widget.computerName ?? 'Your computer';

  Widget _body(BuildContext context) {
    final padding = CanopyScaffold.contentPaddingOf(context);
    final page = padding.copyWith(
      left: padding.left + AppDimens.padding16,
      right: padding.right + AppDimens.padding16,
    );
    final proxy = _model.proxy;
    final url = _model.url;
    return switch (_model.phase) {
      PreviewPhase.opening => const Center(
        child: CometSpinner(semanticsLabel: 'Opening the preview', size: 20),
      ),
      PreviewPhase.open when proxy != null && url != null => Padding(
        padding: EdgeInsets.only(top: padding.top),
        child: ProxiedWebView(
          key: const ValueKey('preview-page'),
          url: url,
          proxy: proxy,
          reloads: _model.reloads,
          mayNavigate: previewMayNavigate,
          failedText:
              "This page didn't load. Check that the server is still "
              'running on $_computer.',
        ),
      ),
      PreviewPhase.open => SingleChildScrollView(
        padding: page,
        child: _ServerChooser(model: _model, padding: EdgeInsets.zero),
      ),
      PreviewPhase.off => _Explained(
        key: const ValueKey('preview-off'),
        padding: page,
        text:
            "$_computerCapital isn't sharing its local web servers, so "
            'nothing loads here. To preview them, open Remote access in its '
            'settings and turn on “$previewConsentLabel”, then try again. '
            "If that setting isn't there, the app on $_computer can't share "
            'previews yet.',
        action: 'Try again',
        onAction: () => unawaited(_model.start()),
      ),
      PreviewPhase.unsupported => _Explained(
        key: const ValueKey('preview-unsupported'),
        padding: page,
        text:
            "This phone can't show previews. It needs iOS 17 or later, or an "
            'Android WebView that supports proxy settings.',
      ),
      PreviewPhase.failed => _Explained(
        key: const ValueKey('preview-failed'),
        padding: page,
        text:
            "The preview didn't open. Check that $_computer is "
            'online, then try again.',
        action: 'Try again',
        onAction: () => unawaited(_model.start()),
      ),
      PreviewPhase.ended => _Explained(
        key: const ValueKey('preview-ended'),
        padding: page,
        text:
            'The preview ended: the connection to $_computer '
            'closed, or it stopped sharing its local web servers.',
        action: 'Open again',
        onAction: () => unawaited(_model.start()),
      ),
    };
  }
}

String _hostPort(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null) return url;
  final path = uri.path == '/' ? '' : uri.path;
  return '${uri.host}${uri.hasPort ? ':${uri.port}' : ''}$path';
}

class _ServerChooser extends StatefulWidget {
  const _ServerChooser({
    required this.model,
    required this.padding,
    this.onChosen,
  });

  final ComputerPreviewModel model;
  final EdgeInsets padding;
  final VoidCallback? onChosen;

  @override
  State<_ServerChooser> createState() => _ServerChooserState();
}

class _ServerChooserState extends State<_ServerChooser> {
  final _port = TextEditingController();
  String? _error;

  @override
  void dispose() {
    _port.dispose();
    super.dispose();
  }

  void _enter() {
    if (widget.model.enter(_port.text)) {
      setState(() => _error = null);
      widget.onChosen?.call();
    } else {
      setState(
        () => _error = 'Enter a port, such as 3000, or a localhost address.',
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final model = widget.model;
    final colors = AppColors.of(context);
    final muted = AppTypography.bodySmall.copyWith(
      color: colors.foregroundMuted,
    );
    final servers = model.servers;
    return Padding(
      padding: widget.padding,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text('Dev servers', style: AppTypography.sectionLabel),
          const SizedBox(height: AppDimens.padding8),
          if (servers.isEmpty)
            Text(
              model.loadingServers
                  ? 'Looking for dev servers…'
                  : model.serversFailed
                  ? "The worktree's scripts couldn't be read."
                  : "None of this worktree's running scripts printed a "
                        'dev server address. Start one on your computer, or '
                        'enter its port.',
              key: const ValueKey('preview-no-servers'),
              style: muted,
            ),
          for (final server in servers)
            Semantics(
              selected: server.url == model.url,
              child: ListTile(
                key: ValueKey('preview-server-${server.url}'),
                contentPadding: EdgeInsets.zero,
                minTileHeight: 48,
                title: Text(
                  server.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppTypography.body.copyWith(color: colors.foreground),
                ),
                subtitle: Text(
                  _hostPort(server.url),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: muted,
                ),
                trailing: server.url == model.url
                    ? CanopyIcon(
                        glyph: CanopyGlyph.checkmark1,
                        size: 20,
                        tint: colors.foreground,
                      )
                    : null,
                onTap: () {
                  model.select(server.url);
                  widget.onChosen?.call();
                },
              ),
            ),
          Align(
            alignment: Alignment.centerLeft,
            child: CanopyButton(
              key: const ValueKey('preview-find-servers'),
              label: 'Look again',
              semanticsLabel: 'Look again for dev servers',
              variant: CanopyButtonVariant.inline,
              loading: model.loadingServers,
              onPressed: model.loadingServers
                  ? null
                  : () => unawaited(model.refreshServers()),
            ),
          ),
          const SizedBox(height: AppDimens.padding16),
          CanopyTextField(
            key: const ValueKey('preview-port'),
            controller: _port,
            labelText: 'Port',
            hintText: '3000',
            errorText: _error,
            keyboardType: TextInputType.url,
            textInputAction: TextInputAction.go,
            onSubmitted: (_) => _enter(),
          ),
          const SizedBox(height: AppDimens.padding8),
          CanopyButton(
            key: const ValueKey('preview-open-port'),
            label: 'Open',
            semanticsLabel: 'Open this port',
            onPressed: _enter,
          ),
          const SizedBox(height: AppDimens.padding8),
          Text("Previews open your computer's localhost only.", style: muted),
        ],
      ),
    );
  }
}

class _Explained extends StatelessWidget {
  const _Explained({
    super.key,
    required this.padding,
    required this.text,
    this.action,
    this.onAction,
  });

  final EdgeInsets padding;
  final String text;
  final String? action;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    padding: padding.copyWith(top: padding.top + AppDimens.padding16),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Semantics(
          liveRegion: true,
          child: Text(text, style: AppTypography.body),
        ),
        if (action case final action?)
          CanopyButton(
            label: action,
            variant: CanopyButtonVariant.inline,
            onPressed: onAction,
          ),
      ],
    ),
  );
}
