// GENERATED CODE - DO NOT MODIFY BY HAND
// coverage:ignore-file
// ignore_for_file: type=lint
// ignore_for_file: unused_element, deprecated_member_use, deprecated_member_use_from_same_package, use_function_type_syntax_for_parameters, unnecessary_const, avoid_init_to_null, invalid_override_different_default_values_named, prefer_expression_function_bodies, annotate_overrides, invalid_annotation_target, unnecessary_question_mark

part of 'voice.dart';

// **************************************************************************
// FreezedGenerator
// **************************************************************************

// dart format off
T _$identity<T>(T value) => value;
/// @nodoc
mixin _$VoiceEventView {





@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView);
}


@override
int get hashCode => runtimeType.hashCode;

@override
String toString() {
  return 'VoiceEventView()';
}


}

/// @nodoc
class $VoiceEventViewCopyWith<$Res>  {
$VoiceEventViewCopyWith(VoiceEventView _, $Res Function(VoiceEventView) __);
}


/// Adds pattern-matching-related methods to [VoiceEventView].
extension VoiceEventViewPatterns on VoiceEventView {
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

@optionalTypeArgs TResult maybeMap<TResult extends Object?>({TResult Function( VoiceEventView_Ice value)?  ice,TResult Function( VoiceEventView_State value)?  state,TResult Function( VoiceEventView_Caption value)?  caption,TResult Function( VoiceEventView_Handoff value)?  handoff,TResult Function( VoiceEventView_SpeechModels value)?  speechModels,TResult Function( VoiceEventView_GreetingReady value)?  greetingReady,required TResult orElse(),}){
final _that = this;
switch (_that) {
case VoiceEventView_Ice() when ice != null:
return ice(_that);case VoiceEventView_State() when state != null:
return state(_that);case VoiceEventView_Caption() when caption != null:
return caption(_that);case VoiceEventView_Handoff() when handoff != null:
return handoff(_that);case VoiceEventView_SpeechModels() when speechModels != null:
return speechModels(_that);case VoiceEventView_GreetingReady() when greetingReady != null:
return greetingReady(_that);case _:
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

@optionalTypeArgs TResult map<TResult extends Object?>({required TResult Function( VoiceEventView_Ice value)  ice,required TResult Function( VoiceEventView_State value)  state,required TResult Function( VoiceEventView_Caption value)  caption,required TResult Function( VoiceEventView_Handoff value)  handoff,required TResult Function( VoiceEventView_SpeechModels value)  speechModels,required TResult Function( VoiceEventView_GreetingReady value)  greetingReady,}){
final _that = this;
switch (_that) {
case VoiceEventView_Ice():
return ice(_that);case VoiceEventView_State():
return state(_that);case VoiceEventView_Caption():
return caption(_that);case VoiceEventView_Handoff():
return handoff(_that);case VoiceEventView_SpeechModels():
return speechModels(_that);case VoiceEventView_GreetingReady():
return greetingReady(_that);}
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

@optionalTypeArgs TResult? mapOrNull<TResult extends Object?>({TResult? Function( VoiceEventView_Ice value)?  ice,TResult? Function( VoiceEventView_State value)?  state,TResult? Function( VoiceEventView_Caption value)?  caption,TResult? Function( VoiceEventView_Handoff value)?  handoff,TResult? Function( VoiceEventView_SpeechModels value)?  speechModels,TResult? Function( VoiceEventView_GreetingReady value)?  greetingReady,}){
final _that = this;
switch (_that) {
case VoiceEventView_Ice() when ice != null:
return ice(_that);case VoiceEventView_State() when state != null:
return state(_that);case VoiceEventView_Caption() when caption != null:
return caption(_that);case VoiceEventView_Handoff() when handoff != null:
return handoff(_that);case VoiceEventView_SpeechModels() when speechModels != null:
return speechModels(_that);case VoiceEventView_GreetingReady() when greetingReady != null:
return greetingReady(_that);case _:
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

@optionalTypeArgs TResult maybeWhen<TResult extends Object?>({TResult Function( String callId,  List<IceCandidateView> candidates)?  ice,TResult Function( String callId,  String state,  String? reason)?  state,TResult Function( String callId,  bool assistant,  String text,  bool isFinal)?  caption,TResult Function( String callId,  String handoffId,  String status,  String title,  String? request)?  handoff,TResult Function( SpeechModelsView field0)?  speechModels,TResult Function( String callId)?  greetingReady,required TResult orElse(),}) {final _that = this;
switch (_that) {
case VoiceEventView_Ice() when ice != null:
return ice(_that.callId,_that.candidates);case VoiceEventView_State() when state != null:
return state(_that.callId,_that.state,_that.reason);case VoiceEventView_Caption() when caption != null:
return caption(_that.callId,_that.assistant,_that.text,_that.isFinal);case VoiceEventView_Handoff() when handoff != null:
return handoff(_that.callId,_that.handoffId,_that.status,_that.title,_that.request);case VoiceEventView_SpeechModels() when speechModels != null:
return speechModels(_that.field0);case VoiceEventView_GreetingReady() when greetingReady != null:
return greetingReady(_that.callId);case _:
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

@optionalTypeArgs TResult when<TResult extends Object?>({required TResult Function( String callId,  List<IceCandidateView> candidates)  ice,required TResult Function( String callId,  String state,  String? reason)  state,required TResult Function( String callId,  bool assistant,  String text,  bool isFinal)  caption,required TResult Function( String callId,  String handoffId,  String status,  String title,  String? request)  handoff,required TResult Function( SpeechModelsView field0)  speechModels,required TResult Function( String callId)  greetingReady,}) {final _that = this;
switch (_that) {
case VoiceEventView_Ice():
return ice(_that.callId,_that.candidates);case VoiceEventView_State():
return state(_that.callId,_that.state,_that.reason);case VoiceEventView_Caption():
return caption(_that.callId,_that.assistant,_that.text,_that.isFinal);case VoiceEventView_Handoff():
return handoff(_that.callId,_that.handoffId,_that.status,_that.title,_that.request);case VoiceEventView_SpeechModels():
return speechModels(_that.field0);case VoiceEventView_GreetingReady():
return greetingReady(_that.callId);}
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

@optionalTypeArgs TResult? whenOrNull<TResult extends Object?>({TResult? Function( String callId,  List<IceCandidateView> candidates)?  ice,TResult? Function( String callId,  String state,  String? reason)?  state,TResult? Function( String callId,  bool assistant,  String text,  bool isFinal)?  caption,TResult? Function( String callId,  String handoffId,  String status,  String title,  String? request)?  handoff,TResult? Function( SpeechModelsView field0)?  speechModels,TResult? Function( String callId)?  greetingReady,}) {final _that = this;
switch (_that) {
case VoiceEventView_Ice() when ice != null:
return ice(_that.callId,_that.candidates);case VoiceEventView_State() when state != null:
return state(_that.callId,_that.state,_that.reason);case VoiceEventView_Caption() when caption != null:
return caption(_that.callId,_that.assistant,_that.text,_that.isFinal);case VoiceEventView_Handoff() when handoff != null:
return handoff(_that.callId,_that.handoffId,_that.status,_that.title,_that.request);case VoiceEventView_SpeechModels() when speechModels != null:
return speechModels(_that.field0);case VoiceEventView_GreetingReady() when greetingReady != null:
return greetingReady(_that.callId);case _:
  return null;

}
}

}

/// @nodoc


class VoiceEventView_Ice extends VoiceEventView {
  const VoiceEventView_Ice({required this.callId, required final  List<IceCandidateView> candidates}): _candidates = candidates,super._();
  

 final  String callId;
 final  List<IceCandidateView> _candidates;
 List<IceCandidateView> get candidates {
  if (_candidates is EqualUnmodifiableListView) return _candidates;
  // ignore: implicit_dynamic_type
  return EqualUnmodifiableListView(_candidates);
}


/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VoiceEventView_IceCopyWith<VoiceEventView_Ice> get copyWith => _$VoiceEventView_IceCopyWithImpl<VoiceEventView_Ice>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView_Ice&&(identical(other.callId, callId) || other.callId == callId)&&const DeepCollectionEquality().equals(other._candidates, _candidates));
}


@override
int get hashCode => Object.hash(runtimeType,callId,const DeepCollectionEquality().hash(_candidates));

@override
String toString() {
  return 'VoiceEventView.ice(callId: $callId, candidates: $candidates)';
}


}

/// @nodoc
abstract mixin class $VoiceEventView_IceCopyWith<$Res> implements $VoiceEventViewCopyWith<$Res> {
  factory $VoiceEventView_IceCopyWith(VoiceEventView_Ice value, $Res Function(VoiceEventView_Ice) _then) = _$VoiceEventView_IceCopyWithImpl;
@useResult
$Res call({
 String callId, List<IceCandidateView> candidates
});




}
/// @nodoc
class _$VoiceEventView_IceCopyWithImpl<$Res>
    implements $VoiceEventView_IceCopyWith<$Res> {
  _$VoiceEventView_IceCopyWithImpl(this._self, this._then);

  final VoiceEventView_Ice _self;
  final $Res Function(VoiceEventView_Ice) _then;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? callId = null,Object? candidates = null,}) {
  return _then(VoiceEventView_Ice(
callId: null == callId ? _self.callId : callId // ignore: cast_nullable_to_non_nullable
as String,candidates: null == candidates ? _self._candidates : candidates // ignore: cast_nullable_to_non_nullable
as List<IceCandidateView>,
  ));
}


}

/// @nodoc


class VoiceEventView_State extends VoiceEventView {
  const VoiceEventView_State({required this.callId, required this.state, this.reason}): super._();
  

 final  String callId;
 final  String state;
 final  String? reason;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VoiceEventView_StateCopyWith<VoiceEventView_State> get copyWith => _$VoiceEventView_StateCopyWithImpl<VoiceEventView_State>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView_State&&(identical(other.callId, callId) || other.callId == callId)&&(identical(other.state, state) || other.state == state)&&(identical(other.reason, reason) || other.reason == reason));
}


@override
int get hashCode => Object.hash(runtimeType,callId,state,reason);

@override
String toString() {
  return 'VoiceEventView.state(callId: $callId, state: $state, reason: $reason)';
}


}

/// @nodoc
abstract mixin class $VoiceEventView_StateCopyWith<$Res> implements $VoiceEventViewCopyWith<$Res> {
  factory $VoiceEventView_StateCopyWith(VoiceEventView_State value, $Res Function(VoiceEventView_State) _then) = _$VoiceEventView_StateCopyWithImpl;
@useResult
$Res call({
 String callId, String state, String? reason
});




}
/// @nodoc
class _$VoiceEventView_StateCopyWithImpl<$Res>
    implements $VoiceEventView_StateCopyWith<$Res> {
  _$VoiceEventView_StateCopyWithImpl(this._self, this._then);

  final VoiceEventView_State _self;
  final $Res Function(VoiceEventView_State) _then;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? callId = null,Object? state = null,Object? reason = freezed,}) {
  return _then(VoiceEventView_State(
callId: null == callId ? _self.callId : callId // ignore: cast_nullable_to_non_nullable
as String,state: null == state ? _self.state : state // ignore: cast_nullable_to_non_nullable
as String,reason: freezed == reason ? _self.reason : reason // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc


class VoiceEventView_Caption extends VoiceEventView {
  const VoiceEventView_Caption({required this.callId, required this.assistant, required this.text, required this.isFinal}): super._();
  

 final  String callId;
 final  bool assistant;
 final  String text;
 final  bool isFinal;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VoiceEventView_CaptionCopyWith<VoiceEventView_Caption> get copyWith => _$VoiceEventView_CaptionCopyWithImpl<VoiceEventView_Caption>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView_Caption&&(identical(other.callId, callId) || other.callId == callId)&&(identical(other.assistant, assistant) || other.assistant == assistant)&&(identical(other.text, text) || other.text == text)&&(identical(other.isFinal, isFinal) || other.isFinal == isFinal));
}


@override
int get hashCode => Object.hash(runtimeType,callId,assistant,text,isFinal);

@override
String toString() {
  return 'VoiceEventView.caption(callId: $callId, assistant: $assistant, text: $text, isFinal: $isFinal)';
}


}

/// @nodoc
abstract mixin class $VoiceEventView_CaptionCopyWith<$Res> implements $VoiceEventViewCopyWith<$Res> {
  factory $VoiceEventView_CaptionCopyWith(VoiceEventView_Caption value, $Res Function(VoiceEventView_Caption) _then) = _$VoiceEventView_CaptionCopyWithImpl;
@useResult
$Res call({
 String callId, bool assistant, String text, bool isFinal
});




}
/// @nodoc
class _$VoiceEventView_CaptionCopyWithImpl<$Res>
    implements $VoiceEventView_CaptionCopyWith<$Res> {
  _$VoiceEventView_CaptionCopyWithImpl(this._self, this._then);

  final VoiceEventView_Caption _self;
  final $Res Function(VoiceEventView_Caption) _then;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? callId = null,Object? assistant = null,Object? text = null,Object? isFinal = null,}) {
  return _then(VoiceEventView_Caption(
callId: null == callId ? _self.callId : callId // ignore: cast_nullable_to_non_nullable
as String,assistant: null == assistant ? _self.assistant : assistant // ignore: cast_nullable_to_non_nullable
as bool,text: null == text ? _self.text : text // ignore: cast_nullable_to_non_nullable
as String,isFinal: null == isFinal ? _self.isFinal : isFinal // ignore: cast_nullable_to_non_nullable
as bool,
  ));
}


}

/// @nodoc


class VoiceEventView_Handoff extends VoiceEventView {
  const VoiceEventView_Handoff({required this.callId, required this.handoffId, required this.status, required this.title, this.request}): super._();
  

 final  String callId;
 final  String handoffId;
 final  String status;
 final  String title;
 final  String? request;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VoiceEventView_HandoffCopyWith<VoiceEventView_Handoff> get copyWith => _$VoiceEventView_HandoffCopyWithImpl<VoiceEventView_Handoff>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView_Handoff&&(identical(other.callId, callId) || other.callId == callId)&&(identical(other.handoffId, handoffId) || other.handoffId == handoffId)&&(identical(other.status, status) || other.status == status)&&(identical(other.title, title) || other.title == title)&&(identical(other.request, request) || other.request == request));
}


@override
int get hashCode => Object.hash(runtimeType,callId,handoffId,status,title,request);

@override
String toString() {
  return 'VoiceEventView.handoff(callId: $callId, handoffId: $handoffId, status: $status, title: $title, request: $request)';
}


}

/// @nodoc
abstract mixin class $VoiceEventView_HandoffCopyWith<$Res> implements $VoiceEventViewCopyWith<$Res> {
  factory $VoiceEventView_HandoffCopyWith(VoiceEventView_Handoff value, $Res Function(VoiceEventView_Handoff) _then) = _$VoiceEventView_HandoffCopyWithImpl;
@useResult
$Res call({
 String callId, String handoffId, String status, String title, String? request
});




}
/// @nodoc
class _$VoiceEventView_HandoffCopyWithImpl<$Res>
    implements $VoiceEventView_HandoffCopyWith<$Res> {
  _$VoiceEventView_HandoffCopyWithImpl(this._self, this._then);

  final VoiceEventView_Handoff _self;
  final $Res Function(VoiceEventView_Handoff) _then;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? callId = null,Object? handoffId = null,Object? status = null,Object? title = null,Object? request = freezed,}) {
  return _then(VoiceEventView_Handoff(
callId: null == callId ? _self.callId : callId // ignore: cast_nullable_to_non_nullable
as String,handoffId: null == handoffId ? _self.handoffId : handoffId // ignore: cast_nullable_to_non_nullable
as String,status: null == status ? _self.status : status // ignore: cast_nullable_to_non_nullable
as String,title: null == title ? _self.title : title // ignore: cast_nullable_to_non_nullable
as String,request: freezed == request ? _self.request : request // ignore: cast_nullable_to_non_nullable
as String?,
  ));
}


}

/// @nodoc


class VoiceEventView_SpeechModels extends VoiceEventView {
  const VoiceEventView_SpeechModels(this.field0): super._();
  

 final  SpeechModelsView field0;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VoiceEventView_SpeechModelsCopyWith<VoiceEventView_SpeechModels> get copyWith => _$VoiceEventView_SpeechModelsCopyWithImpl<VoiceEventView_SpeechModels>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView_SpeechModels&&(identical(other.field0, field0) || other.field0 == field0));
}


@override
int get hashCode => Object.hash(runtimeType,field0);

@override
String toString() {
  return 'VoiceEventView.speechModels(field0: $field0)';
}


}

/// @nodoc
abstract mixin class $VoiceEventView_SpeechModelsCopyWith<$Res> implements $VoiceEventViewCopyWith<$Res> {
  factory $VoiceEventView_SpeechModelsCopyWith(VoiceEventView_SpeechModels value, $Res Function(VoiceEventView_SpeechModels) _then) = _$VoiceEventView_SpeechModelsCopyWithImpl;
@useResult
$Res call({
 SpeechModelsView field0
});




}
/// @nodoc
class _$VoiceEventView_SpeechModelsCopyWithImpl<$Res>
    implements $VoiceEventView_SpeechModelsCopyWith<$Res> {
  _$VoiceEventView_SpeechModelsCopyWithImpl(this._self, this._then);

  final VoiceEventView_SpeechModels _self;
  final $Res Function(VoiceEventView_SpeechModels) _then;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? field0 = null,}) {
  return _then(VoiceEventView_SpeechModels(
null == field0 ? _self.field0 : field0 // ignore: cast_nullable_to_non_nullable
as SpeechModelsView,
  ));
}


}

/// @nodoc


class VoiceEventView_GreetingReady extends VoiceEventView {
  const VoiceEventView_GreetingReady({required this.callId}): super._();
  

 final  String callId;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@JsonKey(includeFromJson: false, includeToJson: false)
@pragma('vm:prefer-inline')
$VoiceEventView_GreetingReadyCopyWith<VoiceEventView_GreetingReady> get copyWith => _$VoiceEventView_GreetingReadyCopyWithImpl<VoiceEventView_GreetingReady>(this, _$identity);



@override
bool operator ==(Object other) {
  return identical(this, other) || (other.runtimeType == runtimeType&&other is VoiceEventView_GreetingReady&&(identical(other.callId, callId) || other.callId == callId));
}


@override
int get hashCode => Object.hash(runtimeType,callId);

@override
String toString() {
  return 'VoiceEventView.greetingReady(callId: $callId)';
}


}

/// @nodoc
abstract mixin class $VoiceEventView_GreetingReadyCopyWith<$Res> implements $VoiceEventViewCopyWith<$Res> {
  factory $VoiceEventView_GreetingReadyCopyWith(VoiceEventView_GreetingReady value, $Res Function(VoiceEventView_GreetingReady) _then) = _$VoiceEventView_GreetingReadyCopyWithImpl;
@useResult
$Res call({
 String callId
});




}
/// @nodoc
class _$VoiceEventView_GreetingReadyCopyWithImpl<$Res>
    implements $VoiceEventView_GreetingReadyCopyWith<$Res> {
  _$VoiceEventView_GreetingReadyCopyWithImpl(this._self, this._then);

  final VoiceEventView_GreetingReady _self;
  final $Res Function(VoiceEventView_GreetingReady) _then;

/// Create a copy of VoiceEventView
/// with the given fields replaced by the non-null parameter values.
@pragma('vm:prefer-inline') $Res call({Object? callId = null,}) {
  return _then(VoiceEventView_GreetingReady(
callId: null == callId ? _self.callId : callId // ignore: cast_nullable_to_non_nullable
as String,
  ));
}


}

// dart format on
