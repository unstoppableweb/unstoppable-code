import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/artifacts/artifact_link.dart';

abstract class ArtifactsAccess extends ChangeNotifier {
  bool get enabled;

  int get session;

  ArtifactLink? linkedArtifact(String href);

  void openArtifact(BuildContext context, ArtifactLink link);

  Widget buildList({required bool active});
}

class ArtifactsScope extends InheritedNotifier<ArtifactsAccess> {
  const ArtifactsScope({
    super.key,
    required ArtifactsAccess access,
    required super.child,
  }) : super(notifier: access);

  static ArtifactsAccess? maybeOf(BuildContext context) => _enabled(
    context.dependOnInheritedWidgetOfExactType<ArtifactsScope>()?.notifier,
  );

  static ArtifactsAccess? maybeRead(BuildContext context) => _enabled(
    context.getInheritedWidgetOfExactType<ArtifactsScope>()?.notifier,
  );

  static ArtifactsAccess? _enabled(ArtifactsAccess? access) =>
      access != null && access.enabled ? access : null;
}

class ArtifactSessionGuard extends StatefulWidget {
  const ArtifactSessionGuard({super.key, required this.child});

  final Widget child;

  @override
  State<ArtifactSessionGuard> createState() => _ArtifactSessionGuardState();
}

class _ArtifactSessionGuardState extends State<ArtifactSessionGuard> {
  int? _session;
  bool _ended = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_ended) return;
    final session = ArtifactsScope.maybeOf(context)?.session;
    _session ??= session;
    if (session != null && session == _session) return;
    _ended = true;
    final route = ModalRoute.of(context);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (route == null || !route.isActive) return;
      route.navigator
        ?..popUntil((above) => above == route)
        ..removeRoute(route);
    });
  }

  @override
  Widget build(BuildContext context) =>
      _ended ? const SizedBox.shrink() : widget.child;
}
