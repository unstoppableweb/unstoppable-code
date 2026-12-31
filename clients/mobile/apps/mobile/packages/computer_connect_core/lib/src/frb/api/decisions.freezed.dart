// GENERATED CODE - DO NOT MODIFY BY HAND
// coverage:ignore-file
// ignore_for_file: type=lint
// ignore_for_file: unused_element, deprecated_member_use, deprecated_member_use_from_same_package, use_function_type_syntax_for_parameters, unnecessary_const, avoid_init_to_null, invalid_override_different_default_values_named, prefer_expression_function_bodies, annotate_overrides, invalid_annotation_target, unnecessary_question_mark

part of 'decisions.dart';

// **************************************************************************
// FreezedGenerator
// **************************************************************************

// dart format off
T _$identity<T>(T value) => value;
/// @nodoc
mixin _$DecisionAnswerOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionAnswerOutcome()';
}


}

/// @nodoc
class $DecisionAnswerOutcomeCopyWith<$Res>  {
$DecisionAnswerOutcomeCopyWith(DecisionAnswerOutcome _, $Res Function(DecisionAnswerOutcome) __);
}


/// Adds pattern-matching-related methods to [DecisionAnswerOutcome].
extension DecisionAnswerOutcomePatterns on DecisionAnswerOutcome {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( DecisionAnswerOutcome_Answered value)?  answered,TResult Function( DecisionAnswerOutcome_Refused value)?  refused,TResult Function( DecisionAnswerOutcome_Off value)?  off,TResult Function( DecisionAnswerOutcome_Outdated value)?  outdated,TResult Function( DecisionAnswerOutcome_NotSent value)?  notSent,TResult Function( DecisionAnswerOutcome_Unknown value)?  unknown,required TResult orElse(),}){
final _that = this;
switch (_that) {
case DecisionAnswerOutcome_Answered() when answered != null:
return answered(_that);case DecisionAnswerOutcome_Refused() when refused != null:
return refused(_that);case DecisionAnswerOutcome_Off() when off != null:
return off(_that);case DecisionAnswerOutcome_Outdated() when outdated != null:
return outdated(_that);case DecisionAnswerOutcome_NotSent() when notSent != null:
return notSent(_that);case DecisionAnswerOutcome_Unknown() when unknown != null:
return unknown(_that);case _:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( DecisionAnswerOutcome_Answered value)  answered,required TResult Function( DecisionAnswerOutcome_Refused value)  refused,required TResult Function( DecisionAnswerOutcome_Off value)  off,required TResult Function( DecisionAnswerOutcome_Outdated value)  outdated,required TResult Function( DecisionAnswerOutcome_NotSent value)  notSent,required TResult Function( DecisionAnswerOutcome_Unknown value)  unknown,}){
final _that = this;
switch (_that) {
case DecisionAnswerOutcome_Answered():
return answered(_that);case DecisionAnswerOutcome_Refused():
return refused(_that);case DecisionAnswerOutcome_Off():
return off(_that);case DecisionAnswerOutcome_Outdated():
return outdated(_that);case DecisionAnswerOutcome_NotSent():
return notSent(_that);case DecisionAnswerOutcome_Unknown():
return unknown(_that);}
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( DecisionAnswerOutcome_Answered value)?  answered,TResult? Function( DecisionAnswerOutcome_Refused value)?  refused,TResult? Function( DecisionAnswerOutcome_Off value)?  off,TResult? Function( DecisionAnswerOutcome_Outdated value)?  outdated,TResult? Function( DecisionAnswerOutcome_NotSent value)?  notSent,TResult? Function( DecisionAnswerOutcome_Unknown value)?  unknown,}){
final _that = this;
switch (_that) {
case DecisionAnswerOutcome_Answered() when answered != null:
return answered(_that);case DecisionAnswerOutcome_Refused() when refused != null:
return refused(_that);case DecisionAnswerOutcome_Off() when off != null:
return off(_that);case DecisionAnswerOutcome_Outdated() when outdated != null:
return outdated(_that);case DecisionAnswerOutcome_NotSent() when notSent != null:
return notSent(_that);case DecisionAnswerOutcome_Unknown() when unknown != null:
return unknown(_that);case _:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( DecisionView decision,  DecisionDelivery delivery)?  answered,TResult Function( DecisionRefusal reason,  DecisionView? decision)?  refused,TResult Function()?  off,TResult Function()?  outdated,TResult Function()?  notSent,TResult Function()?  unknown,required TResult orElse(),}) {final _that = this;
switch (_that) {
case DecisionAnswerOutcome_Answered() when answered != null:
return answered(_that.decision,_that.delivery);case DecisionAnswerOutcome_Refused() when refused != null:
return refused(_that.reason,_that.decision);case DecisionAnswerOutcome_Off() when off != null:
return off();case DecisionAnswerOutcome_Outdated() when outdated != null:
return outdated();case DecisionAnswerOutcome_NotSent() when notSent != null:
return notSent();case DecisionAnswerOutcome_Unknown() when unknown != null:
return unknown();case _:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( DecisionView decision,  DecisionDelivery delivery)  answered,required TResult Function( DecisionRefusal reason,  DecisionView? decision)  refused,required TResult Function()  off,required TResult Function()  outdated,required TResult Function()  notSent,required TResult Function()  unknown,}) {final _that = this;
switch (_that) {
case DecisionAnswerOutcome_Answered():
return answered(_that.decision,_that.delivery);case DecisionAnswerOutcome_Refused():
return refused(_that.reason,_that.decision);case DecisionAnswerOutcome_Off():
return off();case DecisionAnswerOutcome_Outdated():
return outdated();case DecisionAnswerOutcome_NotSent():
return notSent();case DecisionAnswerOutcome_Unknown():
return unknown();}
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( DecisionView decision,  DecisionDelivery delivery)?  answered,TResult? Function( DecisionRefusal reason,  DecisionView? decision)?  refused,TResult? Function()?  off,TResult? Function()?  outdated,TResult? Function()?  notSent,TResult? Function()?  unknown,}) {final _that = this;
switch (_that) {
case DecisionAnswerOutcome_Answered() when answered != null:
return answered(_that.decision,_that.delivery);case DecisionAnswerOutcome_Refused() when refused != null:
return refused(_that.reason,_that.decision);case DecisionAnswerOutcome_Off() when off != null:
return off();case DecisionAnswerOutcome_Outdated() when outdated != null:
return outdated();case DecisionAnswerOutcome_NotSent() when notSent != null:
return notSent();case DecisionAnswerOutcome_Unknown() when unknown != null:
return unknown();case _:
  return null;

}
}

}

/// @nodoc


class DecisionAnswerOutcome_Answered extends DecisionAnswerOutcome {
  const DecisionAnswerOutcome_Answered({required this.decision, required this.delivery}): super._();
  

 final  DecisionView decision;
 final  DecisionDelivery delivery;

/// Create a copy of DecisionAnswerOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerOutcome_AnsweredCopyWith<DecisionAnswerOutcome_Answered> get copyWith => _$DecisionAnswerOutcome_AnsweredCopyWithImpl<DecisionAnswerOutcome_Answered>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome_Answered&&(identical(other.decision, decision) || other.decision == decision)&&(identical(other.delivery, delivery) || other.delivery == delivery));
}


@override
int get hashCode => Object.hash(runtimeType,decision,delivery);

@override
String toString() {
  return 'DecisionAnswerOutcome.answered(decision: $decision, delivery: $delivery)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerOutcome_AnsweredCopyWith<$Res> implements $DecisionAnswerOutcomeCopyWith<$Res> {
  factory $DecisionAnswerOutcome_AnsweredCopyWith(DecisionAnswerOutcome_Answered value, $Res Function(DecisionAnswerOutcome_Answered) _then) = _$DecisionAnswerOutcome_AnsweredCopyWithImpl;
@useResult
$Res call({
 DecisionView decision, DecisionDelivery delivery
});




}
/// @nodoc
class _$DecisionAnswerOutcome_AnsweredCopyWithImpl<$Res>
    implements $DecisionAnswerOutcome_AnsweredCopyWith<$Res> {
  _$DecisionAnswerOutcome_AnsweredCopyWithImpl(this._self, this._then);

  final DecisionAnswerOutcome_Answered _self;
  final $Res Function(DecisionAnswerOutcome_Answered) _then;

/// Create a copy of DecisionAnswerOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? decision = null,Object? delivery = null,}) {
  return _then(DecisionAnswerOutcome_Answered(
decision: null == decision ? _self.decision : decision // ignore: cast_nullable_to_non_nullable
as DecisionView,delivery: null == delivery ? _self.delivery : delivery // ignore: cast_nullable_to_non_nullable
as DecisionDelivery,
  ));
}


}

/// @nodoc


class DecisionAnswerOutcome_Refused extends DecisionAnswerOutcome {
  const DecisionAnswerOutcome_Refused({required this.reason, this.decision}): super._();
  

 final  DecisionRefusal reason;
 final  DecisionView? decision;

/// Create a copy of DecisionAnswerOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerOutcome_RefusedCopyWith<DecisionAnswerOutcome_Refused> get copyWith => _$DecisionAnswerOutcome_RefusedCopyWithImpl<DecisionAnswerOutcome_Refused>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome_Refused&&(identical(other.reason, reason) || other.reason == reason)&&(identical(other.decision, decision) || other.decision == decision));
}


@override
int get hashCode => Object.hash(runtimeType,reason,decision);

@override
String toString() {
  return 'DecisionAnswerOutcome.refused(reason: $reason, decision: $decision)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerOutcome_RefusedCopyWith<$Res> implements $DecisionAnswerOutcomeCopyWith<$Res> {
  factory $DecisionAnswerOutcome_RefusedCopyWith(DecisionAnswerOutcome_Refused value, $Res Function(DecisionAnswerOutcome_Refused) _then) = _$DecisionAnswerOutcome_RefusedCopyWithImpl;
@useResult
$Res call({
 DecisionRefusal reason, DecisionView? decision
});




}
/// @nodoc
class _$DecisionAnswerOutcome_RefusedCopyWithImpl<$Res>
    implements $DecisionAnswerOutcome_RefusedCopyWith<$Res> {
  _$DecisionAnswerOutcome_RefusedCopyWithImpl(this._self, this._then);

  final DecisionAnswerOutcome_Refused _self;
  final $Res Function(DecisionAnswerOutcome_Refused) _then;

/// Create a copy of DecisionAnswerOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? reason = null,Object? decision = freezed,}) {
  return _then(DecisionAnswerOutcome_Refused(
reason: null == reason ? _self.reason : reason // ignore: cast_nullable_to_non_nullable
as DecisionRefusal,decision: freezed == decision ? _self.decision : decision // ignore: cast_nullable_to_non_nullable
as DecisionView?,
  ));
}


}

/// @nodoc


class DecisionAnswerOutcome_Off extends DecisionAnswerOutcome {
  const DecisionAnswerOutcome_Off(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome_Off);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionAnswerOutcome.off()';
}


}




/// @nodoc


class DecisionAnswerOutcome_Outdated extends DecisionAnswerOutcome {
  const DecisionAnswerOutcome_Outdated(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome_Outdated);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionAnswerOutcome.outdated()';
}


}




/// @nodoc


class DecisionAnswerOutcome_NotSent extends DecisionAnswerOutcome {
  const DecisionAnswerOutcome_NotSent(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome_NotSent);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionAnswerOutcome.notSent()';
}


}




/// @nodoc


class DecisionAnswerOutcome_Unknown extends DecisionAnswerOutcome {
  const DecisionAnswerOutcome_Unknown(): super._();
  






@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerOutcome_Unknown);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionAnswerOutcome.unknown()';
}


}




/// @nodoc
mixin _$DecisionAnswerView {

 String? get note;
/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerViewCopyWith<DecisionAnswerView> get copyWith => _$DecisionAnswerViewCopyWithImpl<DecisionAnswerView>(this as DecisionAnswerView, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerView&&(identical(other.note, note) || other.note == note));
}


@override
int get hashCode => Object.hash(runtimeType,note);

@override
String toString() {
  return 'DecisionAnswerView(note: $note)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerViewCopyWith<$Res>  {
  factory $DecisionAnswerViewCopyWith(DecisionAnswerView value, $Res Function(DecisionAnswerView) _then) = _$DecisionAnswerViewCopyWithImpl;
@useResult
$Res call({
 String? note
});




}
/// @nodoc
class _$DecisionAnswerViewCopyWithImpl<$Res>
    implements $DecisionAnswerViewCopyWith<$Res> {
  _$DecisionAnswerViewCopyWithImpl(this._self, this._then);

  final DecisionAnswerView _self;
  final $Res Function(DecisionAnswerView) _then;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') @override $Res call({Object? note = freezed,}) {
  return _then(_self.copyWith(
note: freezed == note ? _self.note : note // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}

}


/// Adds pattern-matching-related methods to [DecisionAnswerView].
extension DecisionAnswerViewPatterns on DecisionAnswerView {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( DecisionAnswerView_ApproveRecommended value)?  approveRecommended,TResult Function( DecisionAnswerView_ApproveWithChanges value)?  approveWithChanges,TResult Function( DecisionAnswerView_Hold value)?  hold,TResult Function( DecisionAnswerView_Snooze value)?  snooze,required TResult orElse(),}){
final _that = this;
switch (_that) {
case DecisionAnswerView_ApproveRecommended() when approveRecommended != null:
return approveRecommended(_that);case DecisionAnswerView_ApproveWithChanges() when approveWithChanges != null:
return approveWithChanges(_that);case DecisionAnswerView_Hold() when hold != null:
return hold(_that);case DecisionAnswerView_Snooze() when snooze != null:
return snooze(_that);case _:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( DecisionAnswerView_ApproveRecommended value)  approveRecommended,required TResult Function( DecisionAnswerView_ApproveWithChanges value)  approveWithChanges,required TResult Function( DecisionAnswerView_Hold value)  hold,required TResult Function( DecisionAnswerView_Snooze value)  snooze,}){
final _that = this;
switch (_that) {
case DecisionAnswerView_ApproveRecommended():
return approveRecommended(_that);case DecisionAnswerView_ApproveWithChanges():
return approveWithChanges(_that);case DecisionAnswerView_Hold():
return hold(_that);case DecisionAnswerView_Snooze():
return snooze(_that);}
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( DecisionAnswerView_ApproveRecommended value)?  approveRecommended,TResult? Function( DecisionAnswerView_ApproveWithChanges value)?  approveWithChanges,TResult? Function( DecisionAnswerView_Hold value)?  hold,TResult? Function( DecisionAnswerView_Snooze value)?  snooze,}){
final _that = this;
switch (_that) {
case DecisionAnswerView_ApproveRecommended() when approveRecommended != null:
return approveRecommended(_that);case DecisionAnswerView_ApproveWithChanges() when approveWithChanges != null:
return approveWithChanges(_that);case DecisionAnswerView_Hold() when hold != null:
return hold(_that);case DecisionAnswerView_Snooze() when snooze != null:
return snooze(_that);case _:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String? note)?  approveRecommended,TResult Function( List<DecisionPickView> picks,  String? note)?  approveWithChanges,TResult Function( String? note)?  hold,TResult Function( int untilMs,  String? note)?  snooze,required TResult orElse(),}) {final _that = this;
switch (_that) {
case DecisionAnswerView_ApproveRecommended() when approveRecommended != null:
return approveRecommended(_that.note);case DecisionAnswerView_ApproveWithChanges() when approveWithChanges != null:
return approveWithChanges(_that.picks,_that.note);case DecisionAnswerView_Hold() when hold != null:
return hold(_that.note);case DecisionAnswerView_Snooze() when snooze != null:
return snooze(_that.untilMs,_that.note);case _:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String? note)  approveRecommended,required TResult Function( List<DecisionPickView> picks,  String? note)  approveWithChanges,required TResult Function( String? note)  hold,required TResult Function( int untilMs,  String? note)  snooze,}) {final _that = this;
switch (_that) {
case DecisionAnswerView_ApproveRecommended():
return approveRecommended(_that.note);case DecisionAnswerView_ApproveWithChanges():
return approveWithChanges(_that.picks,_that.note);case DecisionAnswerView_Hold():
return hold(_that.note);case DecisionAnswerView_Snooze():
return snooze(_that.untilMs,_that.note);}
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String? note)?  approveRecommended,TResult? Function( List<DecisionPickView> picks,  String? note)?  approveWithChanges,TResult? Function( String? note)?  hold,TResult? Function( int untilMs,  String? note)?  snooze,}) {final _that = this;
switch (_that) {
case DecisionAnswerView_ApproveRecommended() when approveRecommended != null:
return approveRecommended(_that.note);case DecisionAnswerView_ApproveWithChanges() when approveWithChanges != null:
return approveWithChanges(_that.picks,_that.note);case DecisionAnswerView_Hold() when hold != null:
return hold(_that.note);case DecisionAnswerView_Snooze() when snooze != null:
return snooze(_that.untilMs,_that.note);case _:
  return null;

}
}

}

/// @nodoc


class DecisionAnswerView_ApproveRecommended extends DecisionAnswerView {
  const DecisionAnswerView_ApproveRecommended({this.note}): super._();
  

@override final  String? note;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerView_ApproveRecommendedCopyWith<DecisionAnswerView_ApproveRecommended> get copyWith => _$DecisionAnswerView_ApproveRecommendedCopyWithImpl<DecisionAnswerView_ApproveRecommended>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerView_ApproveRecommended&&(identical(other.note, note) || other.note == note));
}


@override
int get hashCode => Object.hash(runtimeType,note);

@override
String toString() {
  return 'DecisionAnswerView.approveRecommended(note: $note)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerView_ApproveRecommendedCopyWith<$Res> implements $DecisionAnswerViewCopyWith<$Res> {
  factory $DecisionAnswerView_ApproveRecommendedCopyWith(DecisionAnswerView_ApproveRecommended value, $Res Function(DecisionAnswerView_ApproveRecommended) _then) = _$DecisionAnswerView_ApproveRecommendedCopyWithImpl;
@override @useResult
$Res call({
 String? note
});




}
/// @nodoc
class _$DecisionAnswerView_ApproveRecommendedCopyWithImpl<$Res>
    implements $DecisionAnswerView_ApproveRecommendedCopyWith<$Res> {
  _$DecisionAnswerView_ApproveRecommendedCopyWithImpl(this._self, this._then);

  final DecisionAnswerView_ApproveRecommended _self;
  final $Res Function(DecisionAnswerView_ApproveRecommended) _then;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @pragma('vm:prefer-inline') $Res call({Object? note = freezed,}) {
  return _then(DecisionAnswerView_ApproveRecommended(
note: freezed == note ? _self.note : note // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc


class DecisionAnswerView_ApproveWithChanges extends DecisionAnswerView {
  const DecisionAnswerView_ApproveWithChanges({required final  List<DecisionPickView> picks, this.note}): _picks = picks,super._();
  

 final  List<DecisionPickView> _picks;
 List<DecisionPickView> get picks {
  if (_picks is EqualUnmodifiableListView) return _picks;
  // ignore: implicit_dynamic_type
  return EqualUnmodifiableListView(_picks);
}

@override final  String? note;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerView_ApproveWithChangesCopyWith<DecisionAnswerView_ApproveWithChanges> get copyWith => _$DecisionAnswerView_ApproveWithChangesCopyWithImpl<DecisionAnswerView_ApproveWithChanges>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerView_ApproveWithChanges&&const DeepCollectionEquality().equals(other._picks, _picks)&&(identical(other.note, note) || other.note == note));
}


@override
int get hashCode => Object.hash(runtimeType,const DeepCollectionEquality().hash(_picks),note);

@override
String toString() {
  return 'DecisionAnswerView.approveWithChanges(picks: $picks, note: $note)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerView_ApproveWithChangesCopyWith<$Res> implements $DecisionAnswerViewCopyWith<$Res> {
  factory $DecisionAnswerView_ApproveWithChangesCopyWith(DecisionAnswerView_ApproveWithChanges value, $Res Function(DecisionAnswerView_ApproveWithChanges) _then) = _$DecisionAnswerView_ApproveWithChangesCopyWithImpl;
@override @useResult
$Res call({
 List<DecisionPickView> picks, String? note
});




}
/// @nodoc
class _$DecisionAnswerView_ApproveWithChangesCopyWithImpl<$Res>
    implements $DecisionAnswerView_ApproveWithChangesCopyWith<$Res> {
  _$DecisionAnswerView_ApproveWithChangesCopyWithImpl(this._self, this._then);

  final DecisionAnswerView_ApproveWithChanges _self;
  final $Res Function(DecisionAnswerView_ApproveWithChanges) _then;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @pragma('vm:prefer-inline') $Res call({Object? picks = null,Object? note = freezed,}) {
  return _then(DecisionAnswerView_ApproveWithChanges(
picks: null == picks ? _self._picks : picks // ignore: cast_nullable_to_non_nullable
as List<DecisionPickView>,note: freezed == note ? _self.note : note // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc


class DecisionAnswerView_Hold extends DecisionAnswerView {
  const DecisionAnswerView_Hold({this.note}): super._();
  

@override final  String? note;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerView_HoldCopyWith<DecisionAnswerView_Hold> get copyWith => _$DecisionAnswerView_HoldCopyWithImpl<DecisionAnswerView_Hold>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerView_Hold&&(identical(other.note, note) || other.note == note));
}


@override
int get hashCode => Object.hash(runtimeType,note);

@override
String toString() {
  return 'DecisionAnswerView.hold(note: $note)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerView_HoldCopyWith<$Res> implements $DecisionAnswerViewCopyWith<$Res> {
  factory $DecisionAnswerView_HoldCopyWith(DecisionAnswerView_Hold value, $Res Function(DecisionAnswerView_Hold) _then) = _$DecisionAnswerView_HoldCopyWithImpl;
@override @useResult
$Res call({
 String? note
});




}
/// @nodoc
class _$DecisionAnswerView_HoldCopyWithImpl<$Res>
    implements $DecisionAnswerView_HoldCopyWith<$Res> {
  _$DecisionAnswerView_HoldCopyWithImpl(this._self, this._then);

  final DecisionAnswerView_Hold _self;
  final $Res Function(DecisionAnswerView_Hold) _then;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @pragma('vm:prefer-inline') $Res call({Object? note = freezed,}) {
  return _then(DecisionAnswerView_Hold(
note: freezed == note ? _self.note : note // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc


class DecisionAnswerView_Snooze extends DecisionAnswerView {
  const DecisionAnswerView_Snooze({required this.untilMs, this.note}): super._();
  

 final  int untilMs;
@override final  String? note;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionAnswerView_SnoozeCopyWith<DecisionAnswerView_Snooze> get copyWith => _$DecisionAnswerView_SnoozeCopyWithImpl<DecisionAnswerView_Snooze>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionAnswerView_Snooze&&(identical(other.untilMs, untilMs) || other.untilMs == untilMs)&&(identical(other.note, note) || other.note == note));
}


@override
int get hashCode => Object.hash(runtimeType,untilMs,note);

@override
String toString() {
  return 'DecisionAnswerView.snooze(untilMs: $untilMs, note: $note)';
}


}

/// @nodoc
abstract mixin class $DecisionAnswerView_SnoozeCopyWith<$Res> implements $DecisionAnswerViewCopyWith<$Res> {
  factory $DecisionAnswerView_SnoozeCopyWith(DecisionAnswerView_Snooze value, $Res Function(DecisionAnswerView_Snooze) _then) = _$DecisionAnswerView_SnoozeCopyWithImpl;
@override @useResult
$Res call({
 int untilMs, String? note
});




}
/// @nodoc
class _$DecisionAnswerView_SnoozeCopyWithImpl<$Res>
    implements $DecisionAnswerView_SnoozeCopyWith<$Res> {
  _$DecisionAnswerView_SnoozeCopyWithImpl(this._self, this._then);

  final DecisionAnswerView_Snooze _self;
  final $Res Function(DecisionAnswerView_Snooze) _then;

/// Create a copy of DecisionAnswerView
/// with the given fields replaced by the non-null parameter values.
@override @pragma('vm:prefer-inline') $Res call({Object? untilMs = null,Object? note = freezed,}) {
  return _then(DecisionAnswerView_Snooze(
untilMs: null == untilMs ? _self.untilMs : untilMs // ignore: cast_nullable_to_non_nullable
as int,note: freezed == note ? _self.note : note // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc
mixin _$DecisionArtifactView {

 String? get label;
/// Create a copy of DecisionArtifactView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionArtifactViewCopyWith<DecisionArtifactView> get copyWith => _$DecisionArtifactViewCopyWithImpl<DecisionArtifactView>(this as DecisionArtifactView, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionArtifactView&&(identical(other.label, label) || other.label == label));
}


@override
int get hashCode => Object.hash(runtimeType,label);

@override
String toString() {
  return 'DecisionArtifactView(label: $label)';
}


}

/// @nodoc
abstract mixin class $DecisionArtifactViewCopyWith<$Res>  {
  factory $DecisionArtifactViewCopyWith(DecisionArtifactView value, $Res Function(DecisionArtifactView) _then) = _$DecisionArtifactViewCopyWithImpl;
@useResult
$Res call({
 String? label
});




}
/// @nodoc
class _$DecisionArtifactViewCopyWithImpl<$Res>
    implements $DecisionArtifactViewCopyWith<$Res> {
  _$DecisionArtifactViewCopyWithImpl(this._self, this._then);

  final DecisionArtifactView _self;
  final $Res Function(DecisionArtifactView) _then;

/// Create a copy of DecisionArtifactView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') @override $Res call({Object? label = freezed,}) {
  return _then(_self.copyWith(
label: freezed == label ? _self.label : label // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}

}


/// Adds pattern-matching-related methods to [DecisionArtifactView].
extension DecisionArtifactViewPatterns on DecisionArtifactView {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( DecisionArtifactView_File value)?  file,TResult Function( DecisionArtifactView_PullRequest value)?  pullRequest,required TResult orElse(),}){
final _that = this;
switch (_that) {
case DecisionArtifactView_File() when file != null:
return file(_that);case DecisionArtifactView_PullRequest() when pullRequest != null:
return pullRequest(_that);case _:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( DecisionArtifactView_File value)  file,required TResult Function( DecisionArtifactView_PullRequest value)  pullRequest,}){
final _that = this;
switch (_that) {
case DecisionArtifactView_File():
return file(_that);case DecisionArtifactView_PullRequest():
return pullRequest(_that);}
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( DecisionArtifactView_File value)?  file,TResult? Function( DecisionArtifactView_PullRequest value)?  pullRequest,}){
final _that = this;
switch (_that) {
case DecisionArtifactView_File() when file != null:
return file(_that);case DecisionArtifactView_PullRequest() when pullRequest != null:
return pullRequest(_that);case _:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String path,  String? label)?  file,TResult Function( String url,  String? label)?  pullRequest,required TResult orElse(),}) {final _that = this;
switch (_that) {
case DecisionArtifactView_File() when file != null:
return file(_that.path,_that.label);case DecisionArtifactView_PullRequest() when pullRequest != null:
return pullRequest(_that.url,_that.label);case _:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String path,  String? label)  file,required TResult Function( String url,  String? label)  pullRequest,}) {final _that = this;
switch (_that) {
case DecisionArtifactView_File():
return file(_that.path,_that.label);case DecisionArtifactView_PullRequest():
return pullRequest(_that.url,_that.label);}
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String path,  String? label)?  file,TResult? Function( String url,  String? label)?  pullRequest,}) {final _that = this;
switch (_that) {
case DecisionArtifactView_File() when file != null:
return file(_that.path,_that.label);case DecisionArtifactView_PullRequest() when pullRequest != null:
return pullRequest(_that.url,_that.label);case _:
  return null;

}
}

}

/// @nodoc


class DecisionArtifactView_File extends DecisionArtifactView {
  const DecisionArtifactView_File({required this.path, this.label}): super._();
  

 final  String path;
@override final  String? label;

/// Create a copy of DecisionArtifactView
/// with the given fields replaced by the non-null parameter values.
@override @JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionArtifactView_FileCopyWith<DecisionArtifactView_File> get copyWith => _$DecisionArtifactView_FileCopyWithImpl<DecisionArtifactView_File>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionArtifactView_File&&(identical(other.path, path) || other.path == path)&&(identical(other.label, label) || other.label == label));
}


@override
int get hashCode => Object.hash(runtimeType,path,label);

@override
String toString() {
  return 'DecisionArtifactView.file(path: $path, label: $label)';
}


}

/// @nodoc
abstract mixin class $DecisionArtifactView_FileCopyWith<$Res> implements $DecisionArtifactViewCopyWith<$Res> {
  factory $DecisionArtifactView_FileCopyWith(DecisionArtifactView_File value, $Res Function(DecisionArtifactView_File) _then) = _$DecisionArtifactView_FileCopyWithImpl;
@override @useResult
$Res call({
 String path, String? label
});




}
/// @nodoc
class _$DecisionArtifactView_FileCopyWithImpl<$Res>
    implements $DecisionArtifactView_FileCopyWith<$Res> {
  _$DecisionArtifactView_FileCopyWithImpl(this._self, this._then);

  final DecisionArtifactView_File _self;
  final $Res Function(DecisionArtifactView_File) _then;

/// Create a copy of DecisionArtifactView
/// with the given fields replaced by the non-null parameter values.
@override @pragma('vm:prefer-inline') $Res call({Object? path = null,Object? label = freezed,}) {
  return _then(DecisionArtifactView_File(
path: null == path ? _self.path : path // ignore: cast_nullable_to_non_nullable
as String,label: freezed == label ? _self.label : label // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc


class DecisionArtifactView_PullRequest extends DecisionArtifactView {
  const DecisionArtifactView_PullRequest({required this.url, this.label}): super._();
  

 final  String url;
@override final  String? label;

/// Create a copy of DecisionArtifactView
/// with the given fields replaced by the non-null parameter values.
@override @JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionArtifactView_PullRequestCopyWith<DecisionArtifactView_PullRequest> get copyWith => _$DecisionArtifactView_PullRequestCopyWithImpl<DecisionArtifactView_PullRequest>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionArtifactView_PullRequest&&(identical(other.url, url) || other.url == url)&&(identical(other.label, label) || other.label == label));
}


@override
int get hashCode => Object.hash(runtimeType,url,label);

@override
String toString() {
  return 'DecisionArtifactView.pullRequest(url: $url, label: $label)';
}


}

/// @nodoc
abstract mixin class $DecisionArtifactView_PullRequestCopyWith<$Res> implements $DecisionArtifactViewCopyWith<$Res> {
  factory $DecisionArtifactView_PullRequestCopyWith(DecisionArtifactView_PullRequest value, $Res Function(DecisionArtifactView_PullRequest) _then) = _$DecisionArtifactView_PullRequestCopyWithImpl;
@override @useResult
$Res call({
 String url, String? label
});




}
/// @nodoc
class _$DecisionArtifactView_PullRequestCopyWithImpl<$Res>
    implements $DecisionArtifactView_PullRequestCopyWith<$Res> {
  _$DecisionArtifactView_PullRequestCopyWithImpl(this._self, this._then);

  final DecisionArtifactView_PullRequest _self;
  final $Res Function(DecisionArtifactView_PullRequest) _then;

/// Create a copy of DecisionArtifactView
/// with the given fields replaced by the non-null parameter values.
@override @pragma('vm:prefer-inline') $Res call({Object? url = null,Object? label = freezed,}) {
  return _then(DecisionArtifactView_PullRequest(
url: null == url ? _self.url : url // ignore: cast_nullable_to_non_nullable
as String,label: freezed == label ? _self.label : label // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc
mixin _$DecisionFileOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionFileOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionFileOutcome()';
}


}

/// @nodoc
class $DecisionFileOutcomeCopyWith<$Res>  {
$DecisionFileOutcomeCopyWith(DecisionFileOutcome _, $Res Function(DecisionFileOutcome) __);
}


/// Adds pattern-matching-related methods to [DecisionFileOutcome].
extension DecisionFileOutcomePatterns on DecisionFileOutcome {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( DecisionFileOutcome_Document value)?  document,TResult Function( DecisionFileOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case DecisionFileOutcome_Document() when document != null:
return document(_that);case DecisionFileOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( DecisionFileOutcome_Document value)  document,required TResult Function( DecisionFileOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case DecisionFileOutcome_Document():
return document(_that);case DecisionFileOutcome_Problem():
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( DecisionFileOutcome_Document value)?  document,TResult? Function( DecisionFileOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case DecisionFileOutcome_Document() when document != null:
return document(_that);case DecisionFileOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( DecisionFileFormat format,  String content)?  document,TResult Function( DecisionFileProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case DecisionFileOutcome_Document() when document != null:
return document(_that.format,_that.content);case DecisionFileOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( DecisionFileFormat format,  String content)  document,required TResult Function( DecisionFileProblem problem)  problem,}) {final _that = this;
switch (_that) {
case DecisionFileOutcome_Document():
return document(_that.format,_that.content);case DecisionFileOutcome_Problem():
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( DecisionFileFormat format,  String content)?  document,TResult? Function( DecisionFileProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case DecisionFileOutcome_Document() when document != null:
return document(_that.format,_that.content);case DecisionFileOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class DecisionFileOutcome_Document extends DecisionFileOutcome {
  const DecisionFileOutcome_Document({required this.format, required this.content}): super._();
  

 final  DecisionFileFormat format;
 final  String content;

/// Create a copy of DecisionFileOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionFileOutcome_DocumentCopyWith<DecisionFileOutcome_Document> get copyWith => _$DecisionFileOutcome_DocumentCopyWithImpl<DecisionFileOutcome_Document>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionFileOutcome_Document&&(identical(other.format, format) || other.format == format)&&(identical(other.content, content) || other.content == content));
}


@override
int get hashCode => Object.hash(runtimeType,format,content);

@override
String toString() {
  return 'DecisionFileOutcome.document(format: $format, content: $content)';
}


}

/// @nodoc
abstract mixin class $DecisionFileOutcome_DocumentCopyWith<$Res> implements $DecisionFileOutcomeCopyWith<$Res> {
  factory $DecisionFileOutcome_DocumentCopyWith(DecisionFileOutcome_Document value, $Res Function(DecisionFileOutcome_Document) _then) = _$DecisionFileOutcome_DocumentCopyWithImpl;
@useResult
$Res call({
 DecisionFileFormat format, String content
});




}
/// @nodoc
class _$DecisionFileOutcome_DocumentCopyWithImpl<$Res>
    implements $DecisionFileOutcome_DocumentCopyWith<$Res> {
  _$DecisionFileOutcome_DocumentCopyWithImpl(this._self, this._then);

  final DecisionFileOutcome_Document _self;
  final $Res Function(DecisionFileOutcome_Document) _then;

/// Create a copy of DecisionFileOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? format = null,Object? content = null,}) {
  return _then(DecisionFileOutcome_Document(
format: null == format ? _self.format : format // ignore: cast_nullable_to_non_nullable
as DecisionFileFormat,content: null == content ? _self.content : content // ignore: cast_nullable_to_non_nullable
as String,
  ));
}


}

/// @nodoc


class DecisionFileOutcome_Problem extends DecisionFileOutcome {
  const DecisionFileOutcome_Problem({required this.problem}): super._();
  

 final  DecisionFileProblem problem;

/// Create a copy of DecisionFileOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionFileOutcome_ProblemCopyWith<DecisionFileOutcome_Problem> get copyWith => _$DecisionFileOutcome_ProblemCopyWithImpl<DecisionFileOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionFileOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'DecisionFileOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $DecisionFileOutcome_ProblemCopyWith<$Res> implements $DecisionFileOutcomeCopyWith<$Res> {
  factory $DecisionFileOutcome_ProblemCopyWith(DecisionFileOutcome_Problem value, $Res Function(DecisionFileOutcome_Problem) _then) = _$DecisionFileOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 DecisionFileProblem problem
});




}
/// @nodoc
class _$DecisionFileOutcome_ProblemCopyWithImpl<$Res>
    implements $DecisionFileOutcome_ProblemCopyWith<$Res> {
  _$DecisionFileOutcome_ProblemCopyWithImpl(this._self, this._then);

  final DecisionFileOutcome_Problem _self;
  final $Res Function(DecisionFileOutcome_Problem) _then;

/// Create a copy of DecisionFileOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(DecisionFileOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as DecisionFileProblem,
  ));
}


}

/// @nodoc
mixin _$DecisionsOutcome {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionsOutcome);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'DecisionsOutcome()';
}


}

/// @nodoc
class $DecisionsOutcomeCopyWith<$Res>  {
$DecisionsOutcomeCopyWith(DecisionsOutcome _, $Res Function(DecisionsOutcome) __);
}


/// Adds pattern-matching-related methods to [DecisionsOutcome].
extension DecisionsOutcomePatterns on DecisionsOutcome {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( DecisionsOutcome_Listed value)?  listed,TResult Function( DecisionsOutcome_Problem value)?  problem,required TResult orElse(),}){
final _that = this;
switch (_that) {
case DecisionsOutcome_Listed() when listed != null:
return listed(_that);case DecisionsOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( DecisionsOutcome_Listed value)  listed,required TResult Function( DecisionsOutcome_Problem value)  problem,}){
final _that = this;
switch (_that) {
case DecisionsOutcome_Listed():
return listed(_that);case DecisionsOutcome_Problem():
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( DecisionsOutcome_Listed value)?  listed,TResult? Function( DecisionsOutcome_Problem value)?  problem,}){
final _that = this;
switch (_that) {
case DecisionsOutcome_Listed() when listed != null:
return listed(_that);case DecisionsOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( List<DecisionView> decisions,  int unreadable)?  listed,TResult Function( DecisionsProblem problem)?  problem,required TResult orElse(),}) {final _that = this;
switch (_that) {
case DecisionsOutcome_Listed() when listed != null:
return listed(_that.decisions,_that.unreadable);case DecisionsOutcome_Problem() when problem != null:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( List<DecisionView> decisions,  int unreadable)  listed,required TResult Function( DecisionsProblem problem)  problem,}) {final _that = this;
switch (_that) {
case DecisionsOutcome_Listed():
return listed(_that.decisions,_that.unreadable);case DecisionsOutcome_Problem():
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( List<DecisionView> decisions,  int unreadable)?  listed,TResult? Function( DecisionsProblem problem)?  problem,}) {final _that = this;
switch (_that) {
case DecisionsOutcome_Listed() when listed != null:
return listed(_that.decisions,_that.unreadable);case DecisionsOutcome_Problem() when problem != null:
return problem(_that.problem);case _:
  return null;

}
}

}

/// @nodoc


class DecisionsOutcome_Listed extends DecisionsOutcome {
  const DecisionsOutcome_Listed({required final  List<DecisionView> decisions, required this.unreadable}): _decisions = decisions,super._();
  

 final  List<DecisionView> _decisions;
 List<DecisionView> get decisions {
  if (_decisions is EqualUnmodifiableListView) return _decisions;
  // ignore: implicit_dynamic_type
  return EqualUnmodifiableListView(_decisions);
}

 final  int unreadable;

/// Create a copy of DecisionsOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionsOutcome_ListedCopyWith<DecisionsOutcome_Listed> get copyWith => _$DecisionsOutcome_ListedCopyWithImpl<DecisionsOutcome_Listed>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionsOutcome_Listed&&const DeepCollectionEquality().equals(other._decisions, _decisions)&&(identical(other.unreadable, unreadable) || other.unreadable == unreadable));
}


@override
int get hashCode => Object.hash(runtimeType,const DeepCollectionEquality().hash(_decisions),unreadable);

@override
String toString() {
  return 'DecisionsOutcome.listed(decisions: $decisions, unreadable: $unreadable)';
}


}

/// @nodoc
abstract mixin class $DecisionsOutcome_ListedCopyWith<$Res> implements $DecisionsOutcomeCopyWith<$Res> {
  factory $DecisionsOutcome_ListedCopyWith(DecisionsOutcome_Listed value, $Res Function(DecisionsOutcome_Listed) _then) = _$DecisionsOutcome_ListedCopyWithImpl;
@useResult
$Res call({
 List<DecisionView> decisions, int unreadable
});




}
/// @nodoc
class _$DecisionsOutcome_ListedCopyWithImpl<$Res>
    implements $DecisionsOutcome_ListedCopyWith<$Res> {
  _$DecisionsOutcome_ListedCopyWithImpl(this._self, this._then);

  final DecisionsOutcome_Listed _self;
  final $Res Function(DecisionsOutcome_Listed) _then;

/// Create a copy of DecisionsOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? decisions = null,Object? unreadable = null,}) {
  return _then(DecisionsOutcome_Listed(
decisions: null == decisions ? _self._decisions : decisions // ignore: cast_nullable_to_non_nullable
as List<DecisionView>,unreadable: null == unreadable ? _self.unreadable : unreadable // ignore: cast_nullable_to_non_nullable
as int,
  ));
}


}

/// @nodoc


class DecisionsOutcome_Problem extends DecisionsOutcome {
  const DecisionsOutcome_Problem({required this.problem}): super._();
  

 final  DecisionsProblem problem;

/// Create a copy of DecisionsOutcome
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$DecisionsOutcome_ProblemCopyWith<DecisionsOutcome_Problem> get copyWith => _$DecisionsOutcome_ProblemCopyWithImpl<DecisionsOutcome_Problem>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is DecisionsOutcome_Problem&&(identical(other.problem, problem) || other.problem == problem));
}


@override
int get hashCode => Object.hash(runtimeType,problem);

@override
String toString() {
  return 'DecisionsOutcome.problem(problem: $problem)';
}


}

/// @nodoc
abstract mixin class $DecisionsOutcome_ProblemCopyWith<$Res> implements $DecisionsOutcomeCopyWith<$Res> {
  factory $DecisionsOutcome_ProblemCopyWith(DecisionsOutcome_Problem value, $Res Function(DecisionsOutcome_Problem) _then) = _$DecisionsOutcome_ProblemCopyWithImpl;
@useResult
$Res call({
 DecisionsProblem problem
});




}
/// @nodoc
class _$DecisionsOutcome_ProblemCopyWithImpl<$Res>
    implements $DecisionsOutcome_ProblemCopyWith<$Res> {
  _$DecisionsOutcome_ProblemCopyWithImpl(this._self, this._then);

  final DecisionsOutcome_Problem _self;
  final $Res Function(DecisionsOutcome_Problem) _then;

/// Create a copy of DecisionsOutcome
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? problem = null,}) {
  return _then(DecisionsOutcome_Problem(
problem: null == problem ? _self.problem : problem // ignore: cast_nullable_to_non_nullable
as DecisionsProblem,
  ));
}


}

// dart format on
