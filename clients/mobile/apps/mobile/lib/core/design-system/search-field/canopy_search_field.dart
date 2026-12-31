import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

import '../icon-button/canopy_icon_button.dart';
import '../icon/canopy_glyph.dart';
import '../icon/canopy_icon.dart';
import '../text-field/canopy_text_field.dart';

class CanopySearchField extends StatelessWidget {
  const CanopySearchField({
    super.key,
    required this.controller,
    required this.hintText,
    this.onChanged,
    this.onSubmitted,
    this.textInputAction = TextInputAction.search,
    this.autofocus = false,
    this.focusNode,
  });

  static const double glyphSize = 20;

  final TextEditingController controller;
  final String hintText;

  final ValueChanged<String>? onChanged;

  final ValueChanged<String>? onSubmitted;
  final TextInputAction textInputAction;
  final bool autofocus;
  final FocusNode? focusNode;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return ValueListenableBuilder<TextEditingValue>(
      valueListenable: controller,
      builder: (context, value, _) => CanopyTextField(
        controller: controller,
        focusNode: focusNode,
        autofocus: autofocus,
        textInputAction: textInputAction,
        onChanged: onChanged,
        onSubmitted: onSubmitted,
        hintText: hintText,
        prefixIcon: Center(
          widthFactor: 1,
          heightFactor: 1,
          child: Padding(
            padding: const EdgeInsetsDirectional.only(start: 12, end: 8),
            child: CanopyIcon(
              glyph: CanopyGlyph.magnifyingGlass,
              size: CanopySearchField.glyphSize,
              tint: colors.foregroundSecondary,
            ),
          ),
        ),
        suffixIcon: value.text.isEmpty
            ? null
            : CanopyIconButton(
                glyph: CanopyGlyph.crossSmall,
                tooltip: 'Clear',
                size: CanopyIconButtonSize.small,
                onPressed: () {
                  controller.clear();
                  onChanged?.call('');
                },
              ),
      ),
    );
  }
}
