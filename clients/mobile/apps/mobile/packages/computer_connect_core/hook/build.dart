import 'package:code_assets/code_assets.dart';
import 'package:hooks/hooks.dart';
import 'package:native_toolchain_rust/native_toolchain_rust.dart';

void main(List<String> args) async {
  await build(args, (input, output) async {
    final host =
        input.config.buildCodeAssets &&
        switch (input.config.code.targetOS) {
          OS.android || OS.iOS => false,
          _ => true,
        };
    await RustBuilder(
      assetName: 'src/bindings.dart',
      cratePath: '../../../../packages/mobile-core/crates/cc-ffi-dart',
      features: [
        if (input.userDefines['diagnostics'] == true) 'diagnostics',
        if (host) 'test-desktop',
      ],
    ).run(input: input, output: output);
  });
}
