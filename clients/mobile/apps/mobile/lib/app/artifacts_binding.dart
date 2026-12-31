import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/shared_artifacts_api_service.dart';
import 'package:mobile/services/downloads_platform.dart';
import 'package:mobile/services/link_sharer.dart';
import 'package:mobile/ui/core/artifacts/artifact_tap_gate.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/features/artifacts/artifact_files.dart';
import 'package:mobile/ui/features/artifacts/artifact_images.dart';
import 'package:mobile/ui/features/artifacts/artifact_list_model.dart';
import 'package:mobile/ui/features/artifacts/artifacts_session.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:provider/single_child_widget.dart';

class ArtifactsBinding extends SingleChildStatefulWidget {
  const ArtifactsBinding({
    super.key,
    required this.apiClient,
    required this.appOrigin,
    required this.report,
    super.child,
  });

  final ApiClient apiClient;
  final String appOrigin;
  final ReportArtifactError report;

  @override
  State<ArtifactsBinding> createState() => _ArtifactsBindingState();
}

class _ArtifactsBindingState extends SingleChildState<ArtifactsBinding>
    with WidgetsBindingObserver {
  final _images = http.Client();
  late final AuthViewModel _auth = context.read<AuthViewModel>();
  late final _session = ArtifactsSession(
    ports: (
      openSource: () => SharedArtifactsApiService(apiClient: widget.apiClient),
      images: ArtifactImages(client: _images, appOrigin: widget.appOrigin),
      sharer: SharePlusLinkSharer(),
      files: ArtifactFiles(
        platform: const MethodChannelDownloadsPlatform(),
        temporaryDirectory: getTemporaryDirectory,
        report: widget.report,
      ),
      openLink: openArtifactLink,
      appOrigin: widget.appOrigin,
      report: widget.report,
    ),
  );
  String? _account;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _session.start();
    _auth.addListener(_follow);
    _follow();
  }

  void _follow() {
    final account = _auth.hasAccount && widget.appOrigin.isNotEmpty
        ? _auth.user?.id
        : null;
    if (account == _account) return;
    if (_account != null) {
      PaintingBinding.instance.imageCache
        ..clear()
        ..clearLiveImages();
    }
    _account = account;
    _session.signedInAs(account);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _session.inForeground(true);
    if (state == AppLifecycleState.paused) _session.inForeground(false);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _auth.removeListener(_follow);
    _session.dispose();
    _images.close();
    super.dispose();
  }

  @override
  Widget buildWithChild(BuildContext context, Widget? child) =>
      ArtifactsScope(access: _session, child: child!);
}
