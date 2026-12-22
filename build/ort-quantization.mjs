// Keep the upstream 1.32 JS EP's packed byte address and subtraction signedness correct.
export function fixDequantization(code) {
  const original = '${output.type.value}(x_value - zero_point_value) * scale_value';
  const fixed =
    '(${output.type.value}(x_value) - ${output.type.value}(${scale.type.value}(zero_point_value))) * scale_value';
  const oldExpression = String.fromCharCode(96) + original + String.fromCharCode(96);
  const fixedExpression = String.fromCharCode(96) + fixed + String.fromCharCode(96);
  const packed = "input.getByOffset('global_idx / 4')";
  if (!code.includes(oldExpression) || !code.includes(packed))
    throw Error('Review upstream GPU dequantization');
  return code
    .replace(
      oldExpression,
      '(isPacked && !isSigned ? ' + fixedExpression + ' : ' + oldExpression + ')',
    )
    .replace(packed, "input.getByOffset(components === 1 ? 'global_idx / 4' : 'global_idx')")
    .replace(
      'hint: attributes.cacheKey,',
      "hint: [attributes.cacheKey,inputType,components,perLayerQuantization].join(';'),",
    );
}
