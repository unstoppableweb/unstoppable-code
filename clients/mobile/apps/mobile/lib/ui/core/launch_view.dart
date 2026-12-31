import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';

class LaunchView extends StatefulWidget {
  const LaunchView({super.key});

  static const String markAsset = 'assets/splash/splash_mark.png';

  static const double markSize = 144;

  static const Duration spinnerDelay = Duration(milliseconds: 1200);

  static const Key markKey = ValueKey('launch-mark');

  static Future<void> precacheMark() {
    final done = Completer<void>();
    final stream = const AssetImage(
      markAsset,
    ).resolve(ImageConfiguration.empty);
    late final ImageStreamListener listener;
    void finish() {
      if (done.isCompleted) return;
      done.complete();
      SchedulerBinding.instance.addPostFrameCallback(
        (_) => stream.removeListener(listener),
      );
    }

    listener = ImageStreamListener(
      (_, _) => finish(),
      onError: (_, _) => finish(),
    );
    stream.addListener(listener);
    return done.future;
  }

  @override
  State<LaunchView> createState() => _LaunchViewState();
}

class _LaunchViewState extends State<LaunchView> {
  Timer? _spinnerTimer;
  bool _showSpinner = false;

  @override
  void initState() {
    super.initState();
    _spinnerTimer = Timer(LaunchView.spinnerDelay, () {
      if (mounted) setState(() => _showSpinner = true);
    });
  }

  @override
  void dispose() {
    _spinnerTimer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Stack(
        fit: StackFit.expand,
        alignment: Alignment.center,
        children: [
          Center(
            child: Image.asset(
              LaunchView.markAsset,
              key: LaunchView.markKey,
              width: LaunchView.markSize,
              height: LaunchView.markSize,
              excludeFromSemantics: true,
            ),
          ),
          if (_showSpinner)
            Center(
              child: Transform.translate(
                offset: const Offset(0, LaunchView.markSize / 2 + 48),
                child: TweenAnimationBuilder<double>(
                  tween: Tween(begin: 0, end: 1),
                  duration: const Duration(milliseconds: 250),
                  builder: (context, opacity, child) =>
                      Opacity(opacity: opacity, child: child),
                  child: const LoadingSpinner(size: 22),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
