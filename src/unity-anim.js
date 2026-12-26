// Unity の .anim(YAML)から曲線だけを読む。YAML全般は扱わず、Unity が書き出す決まった形の行だけを見る。

const number = (s) => (/^-?(\.inf|inf(inity)?)$/i.test(s) ? (s[0] === '-' ? -Infinity : Infinity) : Number(s));
const values = (s) =>
  s.startsWith('{') ? [...s.matchAll(/\w+:\s*([^,}]+)/g)].map((m) => number(m[1].trim())) : [number(s)];

const SECTIONS = { m_RotationCurves: 'rotation', m_PositionCurves: 'position', m_EulerCurves: 'euler', m_FloatCurves: 'float' };

/** { name, length, curves: [{ kind, path, attribute, keys: [{ t, v[], in[], out[] }] }] } */
export function parseUnityAnim(text) {
  if (!text.startsWith('%YAML'))
    throw new Error('テキスト形式の .anim ではありません。Unityの Project Settings > Editor > Asset Serialization を Force Text にして保存し直してください');
  const result = { name: '', length: 0, curves: [] };
  let kind = null;
  let curve = null;
  let key = null;
  let compressed = false;
  let inClip = false;
  let inPath = false;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith('--- ')) {
      if (result.curves.length) break; // 2つ目以降のオブジェクトは見ない
      inClip = /^--- !u!74 /.test(raw);
      continue;
    }
    if (!inClip) continue;
    const m = raw.match(/^(\s*)(- )?(\w+):\s*(.*)$/);
    // 長い path は次の行へ折り返される
    if (inPath && /^ {6}/.test(raw)) curve.path += ` ${raw.trim()}`;
    inPath = false;
    if (!m) continue;
    const [, indent, dash, name, value] = m;
    if (indent.length === 2 && !dash) {
      kind = SECTIONS[name] ?? null;
      curve = key = null;
      if (name === 'm_Name') result.name = value.replace(/^(['"])(.*)\1$/, '$2');
      if (name === 'm_CompressedRotationCurves' && value !== '[]') compressed = true;
      continue;
    }
    if (!kind) continue;
    if (indent.length === 2 && dash) {
      // 曲線の先頭は版によって curve か serializedVersion
      curve = { kind, path: '', attribute: '', keys: [] };
      key = null;
      result.curves.push(curve);
    } else if (!curve) continue;
    else if (indent.length === 4 && name === 'path') {
      curve.path = value;
      inPath = true;
    }
    else if (indent.length === 4 && name === 'attribute') curve.attribute = value;
    else if (dash && indent.length > 4) curve.keys.push((key = {})); // キーの先頭は版によって serializedVersion か time
    if (!key) continue;
    if (name === 'time') key.t = Number(value);
    else if (name === 'value') key.v = values(value);
    else if (name === 'inSlope') key.in = values(value);
    else if (name === 'outSlope') key.out = values(value);
  }
  result.curves = result.curves.filter((c) => c.keys.length);
  for (const c of result.curves) c.path = c.path.replace(/^(['"])(.*)\1$/, '$2');
  for (const c of result.curves)
    for (const k of c.keys)
      if (!Number.isFinite(k.t) || !k.v?.every(Number.isFinite)) throw new Error('.anim の曲線の値が読めません');
  if (!result.curves.length)
    throw new Error(compressed
      ? '圧縮された .anim は未対応です。Unityのインポート設定で Animation Compression を Off にしてください'
      : '.anim に動きの曲線が入っていません');
  result.length = Math.max(...result.curves.map((c) => c.keys.at(-1).t));
  return result;
}

/** Unity と同じ3次エルミート補間。傾きが無限大の区間は段になる。 */
export function sampleCurve(keys, t) {
  if (t <= keys[0].t) return keys[0].v;
  if (t >= keys.at(-1).t) return keys.at(-1).v;
  let lo = 0;
  let hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const [a, b] = [keys[lo], keys[hi]];
  const dt = b.t - a.t;
  const s = (t - a.t) / dt;
  const [s2, s3] = [s * s, s * s * s];
  return a.v.map((v, i) => {
    const [m0, m1] = [a.out?.[i] ?? 0, b.in?.[i] ?? 0];
    if (!Number.isFinite(m0) || !Number.isFinite(m1)) return v;
    return (2 * s3 - 3 * s2 + 1) * v + (s3 - 2 * s2 + s) * dt * m0 + (3 * s2 - 2 * s3) * b.v[i] + (s3 - s2) * dt * m1;
  });
}
