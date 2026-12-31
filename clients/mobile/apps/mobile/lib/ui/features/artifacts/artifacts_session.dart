import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/services/link_sharer.dart';
import 'package:mobile/ui/core/artifacts/artifact_link.dart';
import 'package:mobile/ui/core/artifacts/artifact_tap_gate.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/features/artifacts/artifact_files.dart';
import 'package:mobile/ui/features/artifacts/artifact_images.dart';
import 'package:mobile/ui/features/artifacts/artifact_list_model.dart';
import 'package:mobile/ui/features/artifacts/artifact_viewer.dart';
import 'package:mobile/ui/features/artifacts/artifacts_screen.dart';

typedef ArtifactPorts = ({
  SharedArtifactSource Function() openSource,
  ArtifactImages images,
  LinkSharer sharer,
  ArtifactFiles files,
  OpenArtifactLink openLink,
  String appOrigin,
  ReportArtifactError report,
});

class ArtifactsSession extends ArtifactsAccess {
  ArtifactsSession({
    required this.ports,
    this.retryAfter = const Duration(seconds: 30),
    this.recheckAfter = const Duration(minutes: 5),
    this.createTimer = Timer.new,
  });

  final ArtifactPorts ports;
  final Duration retryAfter;
  final Duration recheckAfter;
  final Timer Function(Duration, void Function()) createTimer;

  late SharedArtifactSource source = ports.openSource();
  String? _account;
  int _session = 0;
  bool _enabled = false;
  bool _checking = false;
  bool _disposed = false;
  bool _foreground = true;
  SharedArtifactProblem? _reported;
  Timer? _next;

  @override
  bool get enabled => _enabled;

  @override
  int get session => _session;

  void start() => unawaited(ports.files.clear());

  void signedInAs(String? account) {
    if (account == _account) return;
    _account = account;
    _reported = null;
    _end();
    unawaited(ports.files.clear());
    if (account != null) unawaited(check());
  }

  void refused(int session) {
    if (_disposed || session != _session) return;
    _end();
    _checkIn(retryAfter);
  }

  void _end() {
    _session++;
    source.close();
    source = ports.openSource();
    _checking = false;
    _next?.cancel();
    _set(false);
  }

  void _checkIn(Duration delay) {
    if (_disposed || !_watching) return;
    _next?.cancel();
    _next = createTimer(delay, () => unawaited(check()));
  }

  bool get _watching => _foreground || ports.files.isOpen;

  void inForeground(bool foreground) {
    _foreground = foreground;
    if (!_watching) _next?.cancel();
    if (foreground) unawaited(check());
  }

  Future<void> check() async {
    if (_account == null || _checking) return;
    final session = _session;
    _checking = true;
    _next?.cancel();
    bool? available;
    try {
      available = await source.available();
      _reported = null;
    } catch (error, stack) {
      if (_disposed || session != _session) return;
      final problem = error is SharedArtifactException
          ? error.problem
          : SharedArtifactProblem.failed;
      if (problem.endsSession) return refused(session);
      if (problem == SharedArtifactProblem.noAccess) {
        available = false;
      } else if (problem != _reported) {
        _reported = problem;
        ports.report(error, stack);
      }
    }
    if (_disposed || session != _session) return;
    _checking = false;
    if (available == true) _set(true);
    if (available == false) _end();
    _checkIn(available == null ? retryAfter : recheckAfter);
  }

  void _set(bool enabled) {
    if (_enabled == enabled) return;
    _enabled = enabled;
    if (!enabled) unawaited(ports.files.clear());
    notifyListeners();
    if (!enabled) unawaited(_clearCache());
  }

  Future<void> _clearCache() async {
    try {
      await WidgetsBinding.instance.endOfFrame;
      await ArtifactWebView.clearCache();
    } on PlatformException catch (error, stack) {
      ports.report(error, stack);
    }
  }

  @override
  ArtifactLink? linkedArtifact(String href) {
    try {
      return artifactLink(href, appOrigin: ports.appOrigin);
    } on FormatException catch (_, stack) {
      ports.report(
        const FormatException("An app link couldn't be decoded"),
        stack,
      );
      return null;
    }
  }

  @override
  void openArtifact(BuildContext context, ArtifactLink link) =>
      _push(context, link);

  @override
  Widget buildList({required bool active}) =>
      ArtifactsScreen(key: ValueKey(_session), session: this, active: active);

  void open(BuildContext context, SharedArtifact artifact) => _push(context, (
    id: artifact.id,
    page: null,
    fragment: null,
  ), known: artifact);

  void _push(BuildContext context, ArtifactLink link, {SharedArtifact? known}) {
    final source = this.source;
    final session = _session;
    unawaited(
      Navigator.of(context, rootNavigator: true).push(
        MaterialPageRoute<void>(
          fullscreenDialog: true,
          builder: (_) => ArtifactSessionGuard(
            child: ArtifactViewer(
              link: link,
              known: known,
              source: source,
              ports: ports,
              onRefused: () => refused(session),
            ),
          ),
        ),
      ),
    );
  }

  @override
  void dispose() {
    _disposed = true;
    source.close();
    _next?.cancel();
    super.dispose();
  }
}
