// GENERATED CODE - DO NOT MODIFY BY HAND
// coverage:ignore-file
// ignore_for_file: type=lint
// ignore_for_file: unused_element, deprecated_member_use, deprecated_member_use_from_same_package, use_function_type_syntax_for_parameters, unnecessary_const, avoid_init_to_null, invalid_override_different_default_values_named, prefer_expression_function_bodies, annotate_overrides, invalid_annotation_target, unnecessary_question_mark

part of 'files.dart';

// **************************************************************************
// FreezedGenerator
// **************************************************************************

// dart format off
T _$identity<T>(T value) => value;
/// @nodoc
mixin _$DirectoryOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DirectoryOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DirectoryOutcome()';
}


}

/// @nodoc
class $DirectoryOutcomeCopyWith<$Res>  {
$DirectoryOutcomeCopyWith(DirectoryOutcome _, $Res Function(DirectoryOutcome) __);
}


/// Adds pattern-matching-related methods to [DirectoryOutcome].
extension DirectoryOutcomePatterns on DirectoryOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( DirectoryOutcome_Entries value)?  entries,TResult Function( DirectoryOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case DirectoryOutcome_Entries() when entries != null:
return entries(_that);case DirectoryOutcome_Problem() when problem != null:
return problem(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( DirectoryOutcome_Entries value)  entries,required TResult Function( DirectoryOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case DirectoryOutcome_Entries():
return entries(_that);case DirectoryOutcome_Problem():
return problem(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( DirectoryOutcome_Entries value)?  entries,TResult? Function( DirectoryOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case DirectoryOutcome_Entries() when entries != null:
return entries(_that);case DirectoryOutcome_Problem() when problem != null:
return problem(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( List<DirectoryEntryView> entries)?  entries,TResult Function( FileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case DirectoryOutcome_Entries() when entries != null:
return entries(_that.entries);case DirectoryOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( List<DirectoryEntryView> entries)  entries,required TResult Function( FileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case DirectoryOutcome_Entries():
return entries(_that.entries);case DirectoryOutcome_Problem():
return problem(_that.problem);}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( List<DirectoryEntryView> entries)?  entries,TResult? Function( FileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case DirectoryOutcome_Entries() when entries != null:
return entries(_that.entries);case DirectoryOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class DirectoryOutcome_Entries extends DirectoryOutcome {
  const DirectoryOutcome_Entries({required final  List<DirectoryEntryView> entries}): _entries = entries,super._();
  

 final  List<DirectoryEntryView> _entries;
 List<DirectoryEntryView> get entries {
  if (_entries is EqualUnmodifiableListView) return _entries;
  // ignore: implicit_dynamic_type
  return EqualUnmodifiableListView(_entries);
}


/// Create a copy of DirectoryOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DirectoryOutcome_EntriesCopyWith<DirectoryOutcome_Entries> get copyWith => _$DirectoryOutcome_EntriesCopyWithImpl<DirectoryOutcome_Entries>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DirectoryOutcome_Entries&&const DeepCollectionEquality().equals(other._entries, _entries));
}


@override
int get hashCode => Object.hash(runtimeType,const DeepCollectionEquality().hash(_entries));

@override
String toString() {
  return 'DirectoryOutcome.entries(entries: $entries)';
}


}

/// @nodoc
abstract mixin class $DirectoryOutcome_EntriesCopyWith<$Res> implements $DirectoryOutcomeCopyWith<$Res> {
  factory $DirectoryOutcome_EntriesCopyWith(DirectoryOutcome_Entries value, $Res Function(DirectoryOutcome_Entries) _then) = _$DirectoryOutcome_EntriesCopyWithImpl;
@useResult
$Res call({
 List<DirectoryEntryView> entries
});




}
/// @nodoc
class _$DirectoryOutcome_EntriesCopyWithImpl<$Res>
    implements $DirectoryOutcome_EntriesCopyWith<$Res> {
  _$DirectoryOutcome_EntriesCopyWithImpl(this._self, this._then);

  final DirectoryOutcome_Entries _self;
  final $Res Function(DirectoryOutcome_Entries) _then;

/// Create a copy of DirectoryOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? entries = null,}) {
  return _then(DirectoryOutcome_Entries(
entries: null == entries ? _self._entries : entries // ignore: cast_nullable_to_non_nullable
as List<DirectoryEntryView>,
  ));
}


}

/// @nodoc


class DirectoryOutcome_Problem extends DirectoryOutcome {
  const DirectoryOutcome_Problem({required this.problem}): super._();
  

 final  FileProblem problem;

/// Create a copy of DirectoryOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DirectoryOutcome_ProblemCopyWith<DirectoryOutcome_Problem> get copyWith => _$DirectoryOutcome_ProblemCopyWithImpl<DirectoryOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DirectoryOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'DirectoryOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $DirectoryOutcome_ProblemCopyWith<$Res> implements $DirectoryOutcomeCopyWith<$Res> {
  factory $DirectoryOutcome_ProblemCopyWith(DirectoryOutcome_Problem value, $Res Function(DirectoryOutcome_Problem) _then) = _$DirectoryOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 FileProblem problem
});




}
/// @nodoc
class _$DirectoryOutcome_ProblemCopyWithImpl<$Res>
    implements $DirectoryOutcome_ProblemCopyWith<$Res> {
  _$DirectoryOutcome_ProblemCopyWithImpl(this._self, this._then);

  final DirectoryOutcome_Problem _self;
  final $Res Function(DirectoryOutcome_Problem) _then;

/// Create a copy of DirectoryOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(DirectoryOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as FileProblem,
  ));
}


}

/// @nodoc
mixin _$FileBytesOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileBytesOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'FileBytesOutcome()';
}


}

/// @nodoc
class $FileBytesOutcomeCopyWith<$Res>  {
$FileBytesOutcomeCopyWith(FileBytesOutcome _, $Res Function(FileBytesOutcome) __);
}


/// Adds pattern-matching-related methods to [FileBytesOutcome].
extension FileBytesOutcomePatterns on FileBytesOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( FileBytesOutcome_Bytes value)?  bytes,TResult Function( FileBytesOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case FileBytesOutcome_Bytes() when bytes != null:
return bytes(_that);case FileBytesOutcome_Problem() when problem != null:
return problem(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( FileBytesOutcome_Bytes value)  bytes,required TResult Function( FileBytesOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case FileBytesOutcome_Bytes():
return bytes(_that);case FileBytesOutcome_Problem():
return problem(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( FileBytesOutcome_Bytes value)?  bytes,TResult? Function( FileBytesOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case FileBytesOutcome_Bytes() when bytes != null:
return bytes(_that);case FileBytesOutcome_Problem() when problem != null:
return problem(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( Uint8List bytes)?  bytes,TResult Function( FileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case FileBytesOutcome_Bytes() when bytes != null:
return bytes(_that.bytes);case FileBytesOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( Uint8List bytes)  bytes,required TResult Function( FileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case FileBytesOutcome_Bytes():
return bytes(_that.bytes);case FileBytesOutcome_Problem():
return problem(_that.problem);}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( Uint8List bytes)?  bytes,TResult? Function( FileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case FileBytesOutcome_Bytes() when bytes != null:
return bytes(_that.bytes);case FileBytesOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class FileBytesOutcome_Bytes extends FileBytesOutcome {
  const FileBytesOutcome_Bytes({required this.bytes}): super._();
  

 final  Uint8List bytes;

/// Create a copy of FileBytesOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileBytesOutcome_BytesCopyWith<FileBytesOutcome_Bytes> get copyWith => _$FileBytesOutcome_BytesCopyWithImpl<FileBytesOutcome_Bytes>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileBytesOutcome_Bytes&&const DeepCollectionEquality().equals(other.bytes, bytes));
}


@override
int get hashCode => Object.hash(runtimeType,const DeepCollectionEquality().hash(bytes));

@override
String toString() {
  return 'FileBytesOutcome.bytes(bytes: $bytes)';
}


}

/// @nodoc
abstract mixin class $FileBytesOutcome_BytesCopyWith<$Res> implements $FileBytesOutcomeCopyWith<$Res> {
  factory $FileBytesOutcome_BytesCopyWith(FileBytesOutcome_Bytes value, $Res Function(FileBytesOutcome_Bytes) _then) = _$FileBytesOutcome_BytesCopyWithImpl;
@useResult
$Res call({
 Uint8List bytes
});




}
/// @nodoc
class _$FileBytesOutcome_BytesCopyWithImpl<$Res>
    implements $FileBytesOutcome_BytesCopyWith<$Res> {
  _$FileBytesOutcome_BytesCopyWithImpl(this._self, this._then);

  final FileBytesOutcome_Bytes _self;
  final $Res Function(FileBytesOutcome_Bytes) _then;

/// Create a copy of FileBytesOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? bytes = null,}) {
  return _then(FileBytesOutcome_Bytes(
bytes: null == bytes ? _self.bytes : bytes // ignore: cast_nullable_to_non_nullable
as Uint8List,
  ));
}


}

/// @nodoc


class FileBytesOutcome_Problem extends FileBytesOutcome {
  const FileBytesOutcome_Problem({required this.problem}): super._();
  

 final  FileProblem problem;

/// Create a copy of FileBytesOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileBytesOutcome_ProblemCopyWith<FileBytesOutcome_Problem> get copyWith => _$FileBytesOutcome_ProblemCopyWithImpl<FileBytesOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileBytesOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'FileBytesOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $FileBytesOutcome_ProblemCopyWith<$Res> implements $FileBytesOutcomeCopyWith<$Res> {
  factory $FileBytesOutcome_ProblemCopyWith(FileBytesOutcome_Problem value, $Res Function(FileBytesOutcome_Problem) _then) = _$FileBytesOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 FileProblem problem
});




}
/// @nodoc
class _$FileBytesOutcome_ProblemCopyWithImpl<$Res>
    implements $FileBytesOutcome_ProblemCopyWith<$Res> {
  _$FileBytesOutcome_ProblemCopyWithImpl(this._self, this._then);

  final FileBytesOutcome_Problem _self;
  final $Res Function(FileBytesOutcome_Problem) _then;

/// Create a copy of FileBytesOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(FileBytesOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as FileProblem,
  ));
}


}

/// @nodoc
mixin _$FileChunkOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileChunkOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'FileChunkOutcome()';
}


}

/// @nodoc
class $FileChunkOutcomeCopyWith<$Res>  {
$FileChunkOutcomeCopyWith(FileChunkOutcome _, $Res Function(FileChunkOutcome) __);
}


/// Adds pattern-matching-related methods to [FileChunkOutcome].
extension FileChunkOutcomePatterns on FileChunkOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( FileChunkOutcome_Chunk value)?  chunk,TResult Function( FileChunkOutcome_TooLarge value)?  tooLarge,TResult Function( FileChunkOutcome_Changed value)?  changed,TResult Function( FileChunkOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case FileChunkOutcome_Chunk() when chunk != null:
return chunk(_that);case FileChunkOutcome_TooLarge() when tooLarge != null:
return tooLarge(_that);case FileChunkOutcome_Changed() when changed != null:
return changed(_that);case FileChunkOutcome_Problem() when problem != null:
return problem(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( FileChunkOutcome_Chunk value)  chunk,required TResult Function( FileChunkOutcome_TooLarge value)  tooLarge,required TResult Function( FileChunkOutcome_Changed value)  changed,required TResult Function( FileChunkOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case FileChunkOutcome_Chunk():
return chunk(_that);case FileChunkOutcome_TooLarge():
return tooLarge(_that);case FileChunkOutcome_Changed():
return changed(_that);case FileChunkOutcome_Problem():
return problem(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( FileChunkOutcome_Chunk value)?  chunk,TResult? Function( FileChunkOutcome_TooLarge value)?  tooLarge,TResult? Function( FileChunkOutcome_Changed value)?  changed,TResult? Function( FileChunkOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case FileChunkOutcome_Chunk() when chunk != null:
return chunk(_that);case FileChunkOutcome_TooLarge() when tooLarge != null:
return tooLarge(_that);case FileChunkOutcome_Changed() when changed != null:
return changed(_that);case FileChunkOutcome_Problem() when problem != null:
return problem(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( Uint8List bytes,  int sizeBytes,  String version)?  chunk,TResult Function( int maxBytes)?  tooLarge,TResult Function()?  changed,TResult Function( FileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case FileChunkOutcome_Chunk() when chunk != null:
return chunk(_that.bytes,_that.sizeBytes,_that.version);case FileChunkOutcome_TooLarge() when tooLarge != null:
return tooLarge(_that.maxBytes);case FileChunkOutcome_Changed() when changed != null:
return changed();case FileChunkOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( Uint8List bytes,  int sizeBytes,  String version)  chunk,required TResult Function( int maxBytes)  tooLarge,required TResult Function()  changed,required TResult Function( FileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case FileChunkOutcome_Chunk():
return chunk(_that.bytes,_that.sizeBytes,_that.version);case FileChunkOutcome_TooLarge():
return tooLarge(_that.maxBytes);case FileChunkOutcome_Changed():
return changed();case FileChunkOutcome_Problem():
return problem(_that.problem);}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( Uint8List bytes,  int sizeBytes,  String version)?  chunk,TResult? Function( int maxBytes)?  tooLarge,TResult? Function()?  changed,TResult? Function( FileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case FileChunkOutcome_Chunk() when chunk != null:
return chunk(_that.bytes,_that.sizeBytes,_that.version);case FileChunkOutcome_TooLarge() when tooLarge != null:
return tooLarge(_that.maxBytes);case FileChunkOutcome_Changed() when changed != null:
return changed();case FileChunkOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class FileChunkOutcome_Chunk extends FileChunkOutcome {
  const FileChunkOutcome_Chunk({required this.bytes, required this.sizeBytes, required this.version}): super._();
  

 final  Uint8List bytes;
 final  int sizeBytes;
 final  String version;

/// Create a copy of FileChunkOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileChunkOutcome_ChunkCopyWith<FileChunkOutcome_Chunk> get copyWith => _$FileChunkOutcome_ChunkCopyWithImpl<FileChunkOutcome_Chunk>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileChunkOutcome_Chunk&&const DeepCollectionEquality().equals(other.bytes, bytes)&&(identical(other.sizeBytes, sizeBytes) || other.sizeBytes == sizeBytes)&&(identical(other.version, version) || other.version == version));
}


@override
int get hashCode => Object.hash(runtimeType,const DeepCollectionEquality().hash(bytes),sizeBytes,version);

@override
String toString() {
  return 'FileChunkOutcome.chunk(bytes: $bytes, sizeBytes: $sizeBytes, version: $version)';
}


}

/// @nodoc
abstract mixin class $FileChunkOutcome_ChunkCopyWith<$Res> implements $FileChunkOutcomeCopyWith<$Res> {
  factory $FileChunkOutcome_ChunkCopyWith(FileChunkOutcome_Chunk value, $Res Function(FileChunkOutcome_Chunk) _then) = _$FileChunkOutcome_ChunkCopyWithImpl;
@useResult
$Res call({
 Uint8List bytes, int sizeBytes, String version
});




}
/// @nodoc
class _$FileChunkOutcome_ChunkCopyWithImpl<$Res>
    implements $FileChunkOutcome_ChunkCopyWith<$Res> {
  _$FileChunkOutcome_ChunkCopyWithImpl(this._self, this._then);

  final FileChunkOutcome_Chunk _self;
  final $Res Function(FileChunkOutcome_Chunk) _then;

/// Create a copy of FileChunkOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? bytes = null,Object? sizeBytes = null,Object? version = null,}) {
  return _then(FileChunkOutcome_Chunk(
bytes: null == bytes ? _self.bytes : bytes // ignore: cast_nullable_to_non_nullable
as Uint8List,sizeBytes: null == sizeBytes ? _self.sizeBytes : sizeBytes // ignore: cast_nullable_to_non_nullable
as int,version: null == version ? _self.version : version // ignore: cast_nullable_to_non_nullable
as String,
  ));
}


}

/// @nodoc


class FileChunkOutcome_TooLarge extends FileChunkOutcome {
  const FileChunkOutcome_TooLarge({required this.maxBytes}): super._();
  

 final  int maxBytes;

/// Create a copy of FileChunkOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileChunkOutcome_TooLargeCopyWith<FileChunkOutcome_TooLarge> get copyWith => _$FileChunkOutcome_TooLargeCopyWithImpl<FileChunkOutcome_TooLarge>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileChunkOutcome_TooLarge&&(identical(other.maxBytes, maxBytes) || other.maxBytes == maxBytes));
}


@override
int get hashCode => Object.hash(runtimeType,maxBytes);

@override
String toString() {
  return 'FileChunkOutcome.tooLarge(maxBytes: $maxBytes)';
}


}

/// @nodoc
abstract mixin class $FileChunkOutcome_TooLargeCopyWith<$Res> implements $FileChunkOutcomeCopyWith<$Res> {
  factory $FileChunkOutcome_TooLargeCopyWith(FileChunkOutcome_TooLarge value, $Res Function(FileChunkOutcome_TooLarge) _then) = _$FileChunkOutcome_TooLargeCopyWithImpl;
@useResult
$Res call({
 int maxBytes
});




}
/// @nodoc
class _$FileChunkOutcome_TooLargeCopyWithImpl<$Res>
    implements $FileChunkOutcome_TooLargeCopyWith<$Res> {
  _$FileChunkOutcome_TooLargeCopyWithImpl(this._self, this._then);

  final FileChunkOutcome_TooLarge _self;
  final $Res Function(FileChunkOutcome_TooLarge) _then;

/// Create a copy of FileChunkOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? maxBytes = null,}) {
  return _then(FileChunkOutcome_TooLarge(
maxBytes: null == maxBytes ? _self.maxBytes : maxBytes // ignore: cast_nullable_to_non_nullable
as int,
  ));
}


}

/// @nodoc


class FileChunkOutcome_Changed extends FileChunkOutcome {
  const FileChunkOutcome_Changed(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileChunkOutcome_Changed);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'FileChunkOutcome.changed()';
}


}




/// @nodoc


class FileChunkOutcome_Problem extends FileChunkOutcome {
  const FileChunkOutcome_Problem({required this.problem}): super._();
  

 final  FileProblem problem;

/// Create a copy of FileChunkOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileChunkOutcome_ProblemCopyWith<FileChunkOutcome_Problem> get copyWith => _$FileChunkOutcome_ProblemCopyWithImpl<FileChunkOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileChunkOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'FileChunkOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $FileChunkOutcome_ProblemCopyWith<$Res> implements $FileChunkOutcomeCopyWith<$Res> {
  factory $FileChunkOutcome_ProblemCopyWith(FileChunkOutcome_Problem value, $Res Function(FileChunkOutcome_Problem) _then) = _$FileChunkOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 FileProblem problem
});




}
/// @nodoc
class _$FileChunkOutcome_ProblemCopyWithImpl<$Res>
    implements $FileChunkOutcome_ProblemCopyWith<$Res> {
  _$FileChunkOutcome_ProblemCopyWithImpl(this._self, this._then);

  final FileChunkOutcome_Problem _self;
  final $Res Function(FileChunkOutcome_Problem) _then;

/// Create a copy of FileChunkOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(FileChunkOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as FileProblem,
  ));
}


}

/// @nodoc
mixin _$FileTextOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileTextOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'FileTextOutcome()';
}


}

/// @nodoc
class $FileTextOutcomeCopyWith<$Res>  {
$FileTextOutcomeCopyWith(FileTextOutcome _, $Res Function(FileTextOutcome) __);
}


/// Adds pattern-matching-related methods to [FileTextOutcome].
extension FileTextOutcomePatterns on FileTextOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( FileTextOutcome_Text value)?  text,TResult Function( FileTextOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case FileTextOutcome_Text() when text != null:
return text(_that);case FileTextOutcome_Problem() when problem != null:
return problem(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( FileTextOutcome_Text value)  text,required TResult Function( FileTextOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case FileTextOutcome_Text():
return text(_that);case FileTextOutcome_Problem():
return problem(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( FileTextOutcome_Text value)?  text,TResult? Function( FileTextOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case FileTextOutcome_Text() when text != null:
return text(_that);case FileTextOutcome_Problem() when problem != null:
return problem(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String contents,  bool truncated)?  text,TResult Function( FileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case FileTextOutcome_Text() when text != null:
return text(_that.contents,_that.truncated);case FileTextOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String contents,  bool truncated)  text,required TResult Function( FileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case FileTextOutcome_Text():
return text(_that.contents,_that.truncated);case FileTextOutcome_Problem():
return problem(_that.problem);}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String contents,  bool truncated)?  text,TResult? Function( FileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case FileTextOutcome_Text() when text != null:
return text(_that.contents,_that.truncated);case FileTextOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class FileTextOutcome_Text extends FileTextOutcome {
  const FileTextOutcome_Text({required this.contents, required this.truncated}): super._();
  

 final  String contents;
 final  bool truncated;

/// Create a copy of FileTextOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileTextOutcome_TextCopyWith<FileTextOutcome_Text> get copyWith => _$FileTextOutcome_TextCopyWithImpl<FileTextOutcome_Text>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileTextOutcome_Text&&(identical(other.contents, contents) || other.contents == contents)&&(identical(other.truncated, truncated) || other.truncated == truncated));
}


@override
int get hashCode => Object.hash(runtimeType,contents,truncated);

@override
String toString() {
  return 'FileTextOutcome.text(contents: $contents, truncated: $truncated)';
}


}

/// @nodoc
abstract mixin class $FileTextOutcome_TextCopyWith<$Res> implements $FileTextOutcomeCopyWith<$Res> {
  factory $FileTextOutcome_TextCopyWith(FileTextOutcome_Text value, $Res Function(FileTextOutcome_Text) _then) = _$FileTextOutcome_TextCopyWithImpl;
@useResult
$Res call({
 String contents, bool truncated
});




}
/// @nodoc
class _$FileTextOutcome_TextCopyWithImpl<$Res>
    implements $FileTextOutcome_TextCopyWith<$Res> {
  _$FileTextOutcome_TextCopyWithImpl(this._self, this._then);

  final FileTextOutcome_Text _self;
  final $Res Function(FileTextOutcome_Text) _then;

/// Create a copy of FileTextOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? contents = null,Object? truncated = null,}) {
  return _then(FileTextOutcome_Text(
contents: null == contents ? _self.contents : contents // ignore: cast_nullable_to_non_nullable
as String,truncated: null == truncated ? _self.truncated : truncated // ignore: cast_nullable_to_non_nullable
as bool,
  ));
}


}

/// @nodoc


class FileTextOutcome_Problem extends FileTextOutcome {
  const FileTextOutcome_Problem({required this.problem}): super._();
  

 final  FileProblem problem;

/// Create a copy of FileTextOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$FileTextOutcome_ProblemCopyWith<FileTextOutcome_Problem> get copyWith => _$FileTextOutcome_ProblemCopyWithImpl<FileTextOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is FileTextOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'FileTextOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $FileTextOutcome_ProblemCopyWith<$Res> implements $FileTextOutcomeCopyWith<$Res> {
  factory $FileTextOutcome_ProblemCopyWith(FileTextOutcome_Problem value, $Res Function(FileTextOutcome_Problem) _then) = _$FileTextOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 FileProblem problem
});




}
/// @nodoc
class _$FileTextOutcome_ProblemCopyWithImpl<$Res>
    implements $FileTextOutcome_ProblemCopyWith<$Res> {
  _$FileTextOutcome_ProblemCopyWithImpl(this._self, this._then);

  final FileTextOutcome_Problem _self;
  final $Res Function(FileTextOutcome_Problem) _then;

/// Create a copy of FileTextOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(FileTextOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as FileProblem,
  ));
}


}

/// @nodoc
mixin _$LinkOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LinkOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'LinkOutcome()';
}


}

/// @nodoc
class $LinkOutcomeCopyWith<$Res>  {
$LinkOutcomeCopyWith(LinkOutcome _, $Res Function(LinkOutcome) __);
}


/// Adds pattern-matching-related methods to [LinkOutcome].
extension LinkOutcomePatterns on LinkOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( LinkOutcome_Located value)?  located,TResult Function( LinkOutcome_NotFound value)?  notFound,TResult Function( LinkOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case LinkOutcome_Located() when located != null:
return located(_that);case LinkOutcome_NotFound() when notFound != null:
return notFound(_that);case LinkOutcome_Problem() when problem != null:
return problem(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( LinkOutcome_Located value)  located,required TResult Function( LinkOutcome_NotFound value)  notFound,required TResult Function( LinkOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case LinkOutcome_Located():
return located(_that);case LinkOutcome_NotFound():
return notFound(_that);case LinkOutcome_Problem():
return problem(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( LinkOutcome_Located value)?  located,TResult? Function( LinkOutcome_NotFound value)?  notFound,TResult? Function( LinkOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case LinkOutcome_Located() when located != null:
return located(_that);case LinkOutcome_NotFound() when notFound != null:
return notFound(_that);case LinkOutcome_Problem() when problem != null:
return problem(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( FileLocationView location)?  located,TResult Function()?  notFound,TResult Function( FileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case LinkOutcome_Located() when located != null:
return located(_that.location);case LinkOutcome_NotFound() when notFound != null:
return notFound();case LinkOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( FileLocationView location)  located,required TResult Function()  notFound,required TResult Function( FileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case LinkOutcome_Located():
return located(_that.location);case LinkOutcome_NotFound():
return notFound();case LinkOutcome_Problem():
return problem(_that.problem);}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( FileLocationView location)?  located,TResult? Function()?  notFound,TResult? Function( FileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case LinkOutcome_Located() when located != null:
return located(_that.location);case LinkOutcome_NotFound() when notFound != null:
return notFound();case LinkOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class LinkOutcome_Located extends LinkOutcome {
  const LinkOutcome_Located({required this.location}): super._();
  

 final  FileLocationView location;

/// Create a copy of LinkOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$LinkOutcome_LocatedCopyWith<LinkOutcome_Located> get copyWith => _$LinkOutcome_LocatedCopyWithImpl<LinkOutcome_Located>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LinkOutcome_Located&&(identical(other.location, location) || other.location == location));
}


@override
int get hashCode => Object.hash(runtimeType,location);

@override
String toString() {
  return 'LinkOutcome.located(location: $location)';
}


}

/// @nodoc
abstract mixin class $LinkOutcome_LocatedCopyWith<$Res> implements $LinkOutcomeCopyWith<$Res> {
  factory $LinkOutcome_LocatedCopyWith(LinkOutcome_Located value, $Res Function(LinkOutcome_Located) _then) = _$LinkOutcome_LocatedCopyWithImpl;
@useResult
$Res call({
 FileLocationView location
});




}
/// @nodoc
class _$LinkOutcome_LocatedCopyWithImpl<$Res>
    implements $LinkOutcome_LocatedCopyWith<$Res> {
  _$LinkOutcome_LocatedCopyWithImpl(this._self, this._then);

  final LinkOutcome_Located _self;
  final $Res Function(LinkOutcome_Located) _then;

/// Create a copy of LinkOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? location = null,}) {
  return _then(LinkOutcome_Located(
location: null == location ? _self.location : location // ignore: cast_nullable_to_non_nullable
as FileLocationView,
  ));
}


}

/// @nodoc


class LinkOutcome_NotFound extends LinkOutcome {
  const LinkOutcome_NotFound(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LinkOutcome_NotFound);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'LinkOutcome.notFound()';
}


}




/// @nodoc


class LinkOutcome_Problem extends LinkOutcome {
  const LinkOutcome_Problem({required this.problem}): super._();
  

 final  FileProblem problem;

/// Create a copy of LinkOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$LinkOutcome_ProblemCopyWith<LinkOutcome_Problem> get copyWith => _$LinkOutcome_ProblemCopyWithImpl<LinkOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LinkOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'LinkOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $LinkOutcome_ProblemCopyWith<$Res> implements $LinkOutcomeCopyWith<$Res> {
  factory $LinkOutcome_ProblemCopyWith(LinkOutcome_Problem value, $Res Function(LinkOutcome_Problem) _then) = _$LinkOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 FileProblem problem
});




}
/// @nodoc
class _$LinkOutcome_ProblemCopyWithImpl<$Res>
    implements $LinkOutcome_ProblemCopyWith<$Res> {
  _$LinkOutcome_ProblemCopyWithImpl(this._self, this._then);

  final LinkOutcome_Problem _self;
  final $Res Function(LinkOutcome_Problem) _then;

/// Create a copy of LinkOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(LinkOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as FileProblem,
  ));
}


}

/// @nodoc
mixin _$LocateOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LocateOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'LocateOutcome()';
}


}

/// @nodoc
class $LocateOutcomeCopyWith<$Res>  {
$LocateOutcomeCopyWith(LocateOutcome _, $Res Function(LocateOutcome) __);
}


/// Adds pattern-matching-related methods to [LocateOutcome].
extension LocateOutcomePatterns on LocateOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( LocateOutcome_Located value)?  located,TResult Function( LocateOutcome_Outside value)?  outside,TResult Function( LocateOutcome_Failed value)?  failed,required TResult orElse(),}){
final _that = this;
switch (_that) {
case LocateOutcome_Located() when located != null:
return located(_that);case LocateOutcome_Outside() when outside != null:
return outside(_that);case LocateOutcome_Failed() when failed != null:
return failed(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( LocateOutcome_Located value)  located,required TResult Function( LocateOutcome_Outside value)  outside,required TResult Function( LocateOutcome_Failed value)  failed,}){
final _that = this;
switch (_that) {
case LocateOutcome_Located():
return located(_that);case LocateOutcome_Outside():
return outside(_that);case LocateOutcome_Failed():
return failed(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( LocateOutcome_Located value)?  located,TResult? Function( LocateOutcome_Outside value)?  outside,TResult? Function( LocateOutcome_Failed value)?  failed,}){
final _that = this;
switch (_that) {
case LocateOutcome_Located() when located != null:
return located(_that);case LocateOutcome_Outside() when outside != null:
return outside(_that);case LocateOutcome_Failed() when failed != null:
return failed(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( FileLocationView location)?  located,TResult Function()?  outside,TResult Function()?  failed,required TResult orElse(),}) {final _that = this;
switch (_that) {
case LocateOutcome_Located() when located != null:
return located(_that.location);case LocateOutcome_Outside() when outside != null:
return outside();case LocateOutcome_Failed() when failed != null:
return failed();case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( FileLocationView location)  located,required TResult Function()  outside,required TResult Function()  failed,}) {final _that = this;
switch (_that) {
case LocateOutcome_Located():
return located(_that.location);case LocateOutcome_Outside():
return outside();case LocateOutcome_Failed():
return failed();}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( FileLocationView location)?  located,TResult? Function()?  outside,TResult? Function()?  failed,}) {final _that = this;
switch (_that) {
case LocateOutcome_Located() when located != null:
return located(_that.location);case LocateOutcome_Outside() when outside != null:
return outside();case LocateOutcome_Failed() when failed != null:
return failed();case _:
  return null;

}
}

}

/// @nodoc


class LocateOutcome_Located extends LocateOutcome {
  const LocateOutcome_Located({required this.location}): super._();
  

 final  FileLocationView location;

/// Create a copy of LocateOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$LocateOutcome_LocatedCopyWith<LocateOutcome_Located> get copyWith => _$LocateOutcome_LocatedCopyWithImpl<LocateOutcome_Located>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LocateOutcome_Located&&(identical(other.location, location) || other.location == location));
}


@override
int get hashCode => Object.hash(runtimeType,location);

@override
String toString() {
  return 'LocateOutcome.located(location: $location)';
}


}

/// @nodoc
abstract mixin class $LocateOutcome_LocatedCopyWith<$Res> implements $LocateOutcomeCopyWith<$Res> {
  factory $LocateOutcome_LocatedCopyWith(LocateOutcome_Located value, $Res Function(LocateOutcome_Located) _then) = _$LocateOutcome_LocatedCopyWithImpl;
@useResult
$Res call({
 FileLocationView location
});




}
/// @nodoc
class _$LocateOutcome_LocatedCopyWithImpl<$Res>
    implements $LocateOutcome_LocatedCopyWith<$Res> {
  _$LocateOutcome_LocatedCopyWithImpl(this._self, this._then);

  final LocateOutcome_Located _self;
  final $Res Function(LocateOutcome_Located) _then;

/// Create a copy of LocateOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? location = null,}) {
  return _then(LocateOutcome_Located(
location: null == location ? _self.location : location // ignore: cast_nullable_to_non_nullable
as FileLocationView,
  ));
}


}

/// @nodoc


class LocateOutcome_Outside extends LocateOutcome {
  const LocateOutcome_Outside(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LocateOutcome_Outside);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'LocateOutcome.outside()';
}


}




/// @nodoc


class LocateOutcome_Failed extends LocateOutcome {
  const LocateOutcome_Failed(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is LocateOutcome_Failed);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'LocateOutcome.failed()';
}


}




/// @nodoc
mixin _$RootsOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is RootsOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'RootsOutcome()';
}


}

/// @nodoc
class $RootsOutcomeCopyWith<$Res>  {
$RootsOutcomeCopyWith(RootsOutcome _, $Res Function(RootsOutcome) __);
}


/// Adds pattern-matching-related methods to [RootsOutcome].
extension RootsOutcomePatterns on RootsOutcome {
/// A variant of `map` that fallback to returning `orElse`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( RootsOutcome_Roots value)?  roots,TResult Function( RootsOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case RootsOutcome_Roots() when roots != null:
return roots(_that);case RootsOutcome_Problem() when problem != null:
return problem(_that);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// Callbacks receives the raw object, upcasted.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case final Subclass2 value:
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( RootsOutcome_Roots value)  roots,required TResult Function( RootsOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case RootsOutcome_Roots():
return roots(_that);case RootsOutcome_Problem():
return problem(_that);}
}
/// A variant of `map` that fallback to returning `null`.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case final Subclass value:
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( RootsOutcome_Roots value)?  roots,TResult? Function( RootsOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case RootsOutcome_Roots() when roots != null:
return roots(_that);case RootsOutcome_Problem() when problem != null:
return problem(_that);case _:
  return null;

}
}
/// A variant of `when` that fallback to an `orElse` callback.
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return orElse();
/// }
/// ```

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( List<FileRootView> roots)?  roots,TResult Function( FileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case RootsOutcome_Roots() when roots != null:
return roots(_that.roots);case RootsOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return orElse();

}
}
/// A `switch`-like method, using callbacks.
///
/// As opposed to `map`, this offers destructuring.
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case Subclass2(:final field2):
///     return ...;
/// }
/// ```

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( List<FileRootView> roots)  roots,required TResult Function( FileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case RootsOutcome_Roots():
return roots(_that.roots);case RootsOutcome_Problem():
return problem(_that.problem);}
}
/// A variant of `when` that fallback to returning `null`
///
/// It is equivalent to doing:
/// ```dart
/// switch (sealedClass) {
///   case Subclass(:final field):
///     return ...;
///   case _:
///     return null;
/// }
/// ```

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( List<FileRootView> roots)?  roots,TResult? Function( FileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case RootsOutcome_Roots() when roots != null:
return roots(_that.roots);case RootsOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class RootsOutcome_Roots extends RootsOutcome {
  const RootsOutcome_Roots({required final  List<FileRootView> roots}): _roots = roots,super._();
  

 final  List<FileRootView> _roots;
 List<FileRootView> get roots {
  if (_roots is EqualUnmodifiableListView) return _roots;
  // ignore: implicit_dynamic_type
  return EqualUnmodifiableListView(_roots);
}


/// Create a copy of RootsOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$RootsOutcome_RootsCopyWith<RootsOutcome_Roots> get copyWith => _$RootsOutcome_RootsCopyWithImpl<RootsOutcome_Roots>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is RootsOutcome_Roots&&const DeepCollectionEquality().equals(other._roots, _roots));
}


@override
int get hashCode => Object.hash(runtimeType,const DeepCollectionEquality().hash(_roots));

@override
String toString() {
  return 'RootsOutcome.roots(roots: $roots)';
}


}

/// @nodoc
abstract mixin class $RootsOutcome_RootsCopyWith<$Res> implements $RootsOutcomeCopyWith<$Res> {
  factory $RootsOutcome_RootsCopyWith(RootsOutcome_Roots value, $Res Function(RootsOutcome_Roots) _then) = _$RootsOutcome_RootsCopyWithImpl;
@useResult
$Res call({
 List<FileRootView> roots
});




}
/// @nodoc
class _$RootsOutcome_RootsCopyWithImpl<$Res>
    implements $RootsOutcome_RootsCopyWith<$Res> {
  _$RootsOutcome_RootsCopyWithImpl(this._self, this._then);

  final RootsOutcome_Roots _self;
  final $Res Function(RootsOutcome_Roots) _then;

/// Create a copy of RootsOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? roots = null,}) {
  return _then(RootsOutcome_Roots(
roots: null == roots ? _self._roots : roots // ignore: cast_nullable_to_non_nullable
as List<FileRootView>,
  ));
}


}

/// @nodoc


class RootsOutcome_Problem extends RootsOutcome {
  const RootsOutcome_Problem({required this.problem}): super._();
  

 final  FileProblem problem;

/// Create a copy of RootsOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$RootsOutcome_ProblemCopyWith<RootsOutcome_Problem> get copyWith => _$RootsOutcome_ProblemCopyWithImpl<RootsOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is RootsOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'RootsOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $RootsOutcome_ProblemCopyWith<$Res> implements $RootsOutcomeCopyWith<$Res> {
  factory $RootsOutcome_ProblemCopyWith(RootsOutcome_Problem value, $Res Function(RootsOutcome_Problem) _then) = _$RootsOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 FileProblem problem
});




}
/// @nodoc
class _$RootsOutcome_ProblemCopyWithImpl<$Res>
    implements $RootsOutcome_ProblemCopyWith<$Res> {
  _$RootsOutcome_ProblemCopyWithImpl(this._self, this._then);

  final RootsOutcome_Problem _self;
  final $Res Function(RootsOutcome_Problem) _then;

/// Create a copy of RootsOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(RootsOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as FileProblem,
  ));
}


}

// dart format on
