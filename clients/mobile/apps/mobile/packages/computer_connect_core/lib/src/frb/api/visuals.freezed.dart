// GENERATED CODE - DO NOT MODIFY BY HAND
// coverage:ignore-file
// ignore_for_file: type=lint
// ignore_for_file: unused_element, deprecated_member_use, deprecated_member_use_from_same_package, use_function_type_syntax_for_parameters, unnecessary_const, avoid_init_to_null, invalid_override_different_default_values_named, prefer_expression_function_bodies, annotate_overrides, invalid_annotation_target, unnecessary_question_mark

part of 'visuals.dart';

// **************************************************************************
// FreezedGenerator
// **************************************************************************

// dart format off
T _$identity<T>(T value) => value;
/// @nodoc
mixin _$VisualOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VisualOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'VisualOutcome()';
}


}

/// @nodoc
class $VisualOutcomeCopyWith<$Res>  {
$VisualOutcomeCopyWith(VisualOutcome _, $Res Function(VisualOutcome) __);
}


/// Adds pattern-matching-related methods to [VisualOutcome].
extension VisualOutcomePatterns on VisualOutcome {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( VisualOutcome_Document value)?  document,TResult Function( VisualOutcome_Problem value)?  problem,TResult Function( VisualOutcome_Stopped value)?  stopped,required TResult orElse(),}){
final _that = this;
switch (_that) {
case VisualOutcome_Document() when document != null:
return document(_that);case VisualOutcome_Problem() when problem != null:
return problem(_that);case VisualOutcome_Stopped() when stopped != null:
return stopped(_that);case _:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( VisualOutcome_Document value)  document,required TResult Function( VisualOutcome_Problem value)  problem,required TResult Function( VisualOutcome_Stopped value)  stopped,}){
final _that = this;
switch (_that) {
case VisualOutcome_Document():
return document(_that);case VisualOutcome_Problem():
return problem(_that);case VisualOutcome_Stopped():
return stopped(_that);}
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( VisualOutcome_Document value)?  document,TResult? Function( VisualOutcome_Problem value)?  problem,TResult? Function( VisualOutcome_Stopped value)?  stopped,}){
final _that = this;
switch (_that) {
case VisualOutcome_Document() when document != null:
return document(_that);case VisualOutcome_Problem() when problem != null:
return problem(_that);case VisualOutcome_Stopped() when stopped != null:
return stopped(_that);case _:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String html)?  document,TResult Function( VisualProblem problem)?  problem,TResult Function()?  stopped,required TResult orElse(),}) {final _that = this;
switch (_that) {
case VisualOutcome_Document() when document != null:
return document(_that.html);case VisualOutcome_Problem() when problem != null:
return problem(_that.problem);case VisualOutcome_Stopped() when stopped != null:
return stopped();case _:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String html)  document,required TResult Function( VisualProblem problem)  problem,required TResult Function()  stopped,}) {final _that = this;
switch (_that) {
case VisualOutcome_Document():
return document(_that.html);case VisualOutcome_Problem():
return problem(_that.problem);case VisualOutcome_Stopped():
return stopped();}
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String html)?  document,TResult? Function( VisualProblem problem)?  problem,TResult? Function()?  stopped,}) {final _that = this;
switch (_that) {
case VisualOutcome_Document() when document != null:
return document(_that.html);case VisualOutcome_Problem() when problem != null:
return problem(_that.problem);case VisualOutcome_Stopped() when stopped != null:
return stopped();case _:
  return null;

}
}

}

/// @nodoc


class VisualOutcome_Document extends VisualOutcome {
  const VisualOutcome_Document({required this.html}): super._();
  

 final  String html;

/// Create a copy of VisualOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VisualOutcome_DocumentCopyWith<VisualOutcome_Document> get copyWith => _$VisualOutcome_DocumentCopyWithImpl<VisualOutcome_Document>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VisualOutcome_Document&&(identical(other.html, html) || other.html == html));
}


@override
int get hashCode => Object.hash(runtimeType,html);

@override
String toString() {
  return 'VisualOutcome.document(html: $html)';
}


}

/// @nodoc
abstract mixin class $VisualOutcome_DocumentCopyWith<$Res> implements $VisualOutcomeCopyWith<$Res> {
  factory $VisualOutcome_DocumentCopyWith(VisualOutcome_Document value, $Res Function(VisualOutcome_Document) _then) = _$VisualOutcome_DocumentCopyWithImpl;
@useResult
$Res call({
 String html
});




}
/// @nodoc
class _$VisualOutcome_DocumentCopyWithImpl<$Res>
    implements $VisualOutcome_DocumentCopyWith<$Res> {
  _$VisualOutcome_DocumentCopyWithImpl(this._self, this._then);

  final VisualOutcome_Document _self;
  final $Res Function(VisualOutcome_Document) _then;

/// Create a copy of VisualOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? html = null,}) {
  return _then(VisualOutcome_Document(
html: null == html ? _self.html : html // ignore: cast_nullable_to_non_nullable
as String,
  ));
}


}

/// @nodoc


class VisualOutcome_Problem extends VisualOutcome {
  const VisualOutcome_Problem({required this.problem}): super._();
  

 final  VisualProblem problem;

/// Create a copy of VisualOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VisualOutcome_ProblemCopyWith<VisualOutcome_Problem> get copyWith => _$VisualOutcome_ProblemCopyWithImpl<VisualOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VisualOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'VisualOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $VisualOutcome_ProblemCopyWith<$Res> implements $VisualOutcomeCopyWith<$Res> {
  factory $VisualOutcome_ProblemCopyWith(VisualOutcome_Problem value, $Res Function(VisualOutcome_Problem) _then) = _$VisualOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 VisualProblem problem
});




}
/// @nodoc
class _$VisualOutcome_ProblemCopyWithImpl<$Res>
    implements $VisualOutcome_ProblemCopyWith<$Res> {
  _$VisualOutcome_ProblemCopyWithImpl(this._self, this._then);

  final VisualOutcome_Problem _self;
  final $Res Function(VisualOutcome_Problem) _then;

/// Create a copy of VisualOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(VisualOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as VisualProblem,
  ));
}


}

/// @nodoc


class VisualOutcome_Stopped extends VisualOutcome {
  const VisualOutcome_Stopped(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VisualOutcome_Stopped);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'VisualOutcome.stopped()';
}


}




// dart format on
