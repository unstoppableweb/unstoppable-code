import 'dart:ffi';

const _asset = 'package:computer_connect_core/src/bindings.dart';

@Native<Int32 Function()>(assetId: _asset, symbol: 'frb_get_rust_content_hash')
external int rustContentHash();
