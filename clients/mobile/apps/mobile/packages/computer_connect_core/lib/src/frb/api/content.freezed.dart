// GENERATED CODE - DO NOT MODIFY BY HAND
// coverage:ignore-file
// ignore_for_file: type=lint
// ignore_for_file: unused_element, deprecated_member_use, deprecated_member_use_from_same_package, use_function_type_syntax_for_parameters, unnecessary_const, avoid_init_to_null, invalid_override_different_default_values_named, prefer_expression_function_bodies, annotate_overrides, invalid_annotation_target, unnecessary_question_mark

part of 'content.dart';

// **************************************************************************
// FreezedGenerator
// **************************************************************************

// dart format off
T _$identity<T>(T value) => value;
/// @nodoc
mixin _$ImageOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is ImageOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'ImageOutcome()';
}


}

/// @nodoc
class $ImageOutcomeCopyWith<$Res>  {
$ImageOutcomeCopyWith(ImageOutcome _, $Res Function(ImageOutcome) __);
}


/// Adds pattern-matching-related methods to [ImageOutcome].
extension ImageOutcomePatterns on ImageOutcome {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( ImageOutcome_Image value)?  image,TResult Function( ImageOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case ImageOutcome_Image() when image != null:
return image(_that);case ImageOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( ImageOutcome_Image value)  image,required TResult Function( ImageOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case ImageOutcome_Image():
return image(_that);case ImageOutcome_Problem():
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( ImageOutcome_Image value)?  image,TResult? Function( ImageOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case ImageOutcome_Image() when image != null:
return image(_that);case ImageOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String dataUrl)?  image,TResult Function( ContentProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case ImageOutcome_Image() when image != null:
return image(_that.dataUrl);case ImageOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String dataUrl)  image,required TResult Function( ContentProblem problem)  problem,}) {final _that = this;
switch (_that) {
case ImageOutcome_Image():
return image(_that.dataUrl);case ImageOutcome_Problem():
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String dataUrl)?  image,TResult? Function( ContentProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case ImageOutcome_Image() when image != null:
return image(_that.dataUrl);case ImageOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class ImageOutcome_Image extends ImageOutcome {
  const ImageOutcome_Image({required this.dataUrl}): super._();
  

 final  String dataUrl;

/// Create a copy of ImageOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$ImageOutcome_ImageCopyWith<ImageOutcome_Image> get copyWith => _$ImageOutcome_ImageCopyWithImpl<ImageOutcome_Image>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is ImageOutcome_Image&&(identical(other.dataUrl, dataUrl) || other.dataUrl == dataUrl));
}


@override
int get hashCode => Object.hash(runtimeType,dataUrl);

@override
String toString() {
  return 'ImageOutcome.image(dataUrl: $dataUrl)';
}


}

/// @nodoc
abstract mixin class $ImageOutcome_ImageCopyWith<$Res> implements $ImageOutcomeCopyWith<$Res> {
  factory $ImageOutcome_ImageCopyWith(ImageOutcome_Image value, $Res Function(ImageOutcome_Image) _then) = _$ImageOutcome_ImageCopyWithImpl;
@useResult
$Res call({
 String dataUrl
});




}
/// @nodoc
class _$ImageOutcome_ImageCopyWithImpl<$Res>
    implements $ImageOutcome_ImageCopyWith<$Res> {
  _$ImageOutcome_ImageCopyWithImpl(this._self, this._then);

  final ImageOutcome_Image _self;
  final $Res Function(ImageOutcome_Image) _then;

/// Create a copy of ImageOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? dataUrl = null,}) {
  return _then(ImageOutcome_Image(
dataUrl: null == dataUrl ? _self.dataUrl : dataUrl // ignore: cast_nullable_to_non_nullable
as String,
  ));
}


}

/// @nodoc


class ImageOutcome_Problem extends ImageOutcome {
  const ImageOutcome_Problem({required this.problem}): super._();
  

 final  ContentProblem problem;

/// Create a copy of ImageOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$ImageOutcome_ProblemCopyWith<ImageOutcome_Problem> get copyWith => _$ImageOutcome_ProblemCopyWithImpl<ImageOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is ImageOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'ImageOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $ImageOutcome_ProblemCopyWith<$Res> implements $ImageOutcomeCopyWith<$Res> {
  factory $ImageOutcome_ProblemCopyWith(ImageOutcome_Problem value, $Res Function(ImageOutcome_Problem) _then) = _$ImageOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 ContentProblem problem
});




}
/// @nodoc
class _$ImageOutcome_ProblemCopyWithImpl<$Res>
    implements $ImageOutcome_ProblemCopyWith<$Res> {
  _$ImageOutcome_ProblemCopyWithImpl(this._self, this._then);

  final ImageOutcome_Problem _self;
  final $Res Function(ImageOutcome_Problem) _then;

/// Create a copy of ImageOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(ImageOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as ContentProblem,
  ));
}


}

/// @nodoc
mixin _$OutputOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is OutputOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'OutputOutcome()';
}


}

/// @nodoc
class $OutputOutcomeCopyWith<$Res>  {
$OutputOutcomeCopyWith(OutputOutcome _, $Res Function(OutputOutcome) __);
}


/// Adds pattern-matching-related methods to [OutputOutcome].
extension OutputOutcomePatterns on OutputOutcome {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( OutputOutcome_Page value)?  page,TResult Function( OutputOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case OutputOutcome_Page() when page != null:
return page(_that);case OutputOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( OutputOutcome_Page value)  page,required TResult Function( OutputOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case OutputOutcome_Page():
return page(_that);case OutputOutcome_Problem():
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( OutputOutcome_Page value)?  page,TResult? Function( OutputOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case OutputOutcome_Page() when page != null:
return page(_that);case OutputOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String text,  int? nextOffset)?  page,TResult Function( ContentProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case OutputOutcome_Page() when page != null:
return page(_that.text,_that.nextOffset);case OutputOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String text,  int? nextOffset)  page,required TResult Function( ContentProblem problem)  problem,}) {final _that = this;
switch (_that) {
case OutputOutcome_Page():
return page(_that.text,_that.nextOffset);case OutputOutcome_Problem():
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String text,  int? nextOffset)?  page,TResult? Function( ContentProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case OutputOutcome_Page() when page != null:
return page(_that.text,_that.nextOffset);case OutputOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class OutputOutcome_Page extends OutputOutcome {
  const OutputOutcome_Page({required this.text, this.nextOffset}): super._();
  

 final  String text;
 final  int? nextOffset;

/// Create a copy of OutputOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$OutputOutcome_PageCopyWith<OutputOutcome_Page> get copyWith => _$OutputOutcome_PageCopyWithImpl<OutputOutcome_Page>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is OutputOutcome_Page&&(identical(other.text, text) || other.text == text)&&(identical(other.nextOffset, nextOffset) || other.nextOffset == nextOffset));
}


@override
int get hashCode => Object.hash(runtimeType,text,nextOffset);

@override
String toString() {
  return 'OutputOutcome.page(text: $text, nextOffset: $nextOffset)';
}


}

/// @nodoc
abstract mixin class $OutputOutcome_PageCopyWith<$Res> implements $OutputOutcomeCopyWith<$Res> {
  factory $OutputOutcome_PageCopyWith(OutputOutcome_Page value, $Res Function(OutputOutcome_Page) _then) = _$OutputOutcome_PageCopyWithImpl;
@useResult
$Res call({
 String text, int? nextOffset
});




}
/// @nodoc
class _$OutputOutcome_PageCopyWithImpl<$Res>
    implements $OutputOutcome_PageCopyWith<$Res> {
  _$OutputOutcome_PageCopyWithImpl(this._self, this._then);

  final OutputOutcome_Page _self;
  final $Res Function(OutputOutcome_Page) _then;

/// Create a copy of OutputOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? text = null,Object? nextOffset = freezed,}) {
  return _then(OutputOutcome_Page(
text: null == text ? _self.text : text // ignore: cast_nullable_to_non_nullable
as String,nextOffset: freezed == nextOffset ? _self.nextOffset : nextOffset // ignore: cast_nullable_to_non_nullable
as int?,
  ));
}


}

/// @nodoc


class OutputOutcome_Problem extends OutputOutcome {
  const OutputOutcome_Problem({required this.problem}): super._();
  

 final  ContentProblem problem;

/// Create a copy of OutputOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$OutputOutcome_ProblemCopyWith<OutputOutcome_Problem> get copyWith => _$OutputOutcome_ProblemCopyWithImpl<OutputOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is OutputOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'OutputOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $OutputOutcome_ProblemCopyWith<$Res> implements $OutputOutcomeCopyWith<$Res> {
  factory $OutputOutcome_ProblemCopyWith(OutputOutcome_Problem value, $Res Function(OutputOutcome_Problem) _then) = _$OutputOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 ContentProblem problem
});




}
/// @nodoc
class _$OutputOutcome_ProblemCopyWithImpl<$Res>
    implements $OutputOutcome_ProblemCopyWith<$Res> {
  _$OutputOutcome_ProblemCopyWithImpl(this._self, this._then);

  final OutputOutcome_Problem _self;
  final $Res Function(OutputOutcome_Problem) _then;

/// Create a copy of OutputOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(OutputOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as ContentProblem,
  ));
}


}

// dart format on
