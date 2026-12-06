
// 缺失值填充：前值、均值、插值、不填充
export function forward(values) {
  const out = [];
  let last = null;
  for (const v of values) {
    if (v === null || v === undefined) out.push(last);
    else { out.push(v); last = v; }
  }
  return out;
}

// 均值：只用已有值算，不能把缺失当零拉低结果
export function mean(values) {
  const valid = values.filter((v) => v !== null && v !== undefined);
  if (!valid.length) return values.map(() => null);
  const m = valid.reduce((a, b) => a + b, 0) / valid.length;
  return values.map((v) => (v === null || v === undefined ? m : v));
}

// 插值：两端都有值时按位置线性插，端点缺失仍用前值或后值
export function linear(values) {
  const out = [...values];
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== null && out[i] !== undefined) continue;
    let l = i - 1;
    while (l >= 0 && (out[l] === null || out[l] === undefined)) l--;
    let r = i + 1;
    while (r < out.length && (out[r] === null || out[r] === undefined)) r++;
    if (l >= 0 && r < out.length) {
      out[i] = values[l] + (values[r] - values[l]) * ((i - l) / (r - l));
    } else if (l >= 0) out[i] = values[l];
    else if (r < out.length) out[i] = values[r];
  }
  return out;
}

// 标记：填充过的位置要能追溯，否则分不清真实值和估算值
export function mark(original, filled) {
  return filled.map((v, i) => ({
    value: v,
    imputed: (original[i] === null || original[i] === undefined) && v !== null && v !== undefined,
  }));
}
