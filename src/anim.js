// アニメーションの内部形式: { name, length, loop, tracks: { ボーン名: { rotation|position|scale: [{ t, v:[x,y,z], ease }] } }, extra }
// 値は Blockbench のモデル空間の向き。ease は GeckoLib と同じく「そのキーへ到着するまで」の動き。

const CHANNELS = ['rotation', 'position', 'scale'];
const EPS = 1e-4;

const inOut = (f) => (x) => (x < 0.5 ? f(2 * x) / 2 : 1 - f(2 - 2 * x) / 2);
const out = (f) => (x) => 1 - f(1 - x);
const CURVES = {
  Sine: (x) => 1 - Math.cos((x * Math.PI) / 2),
  Quad: (x) => x ** 2,
  Cubic: (x) => x ** 3,
  Quart: (x) => x ** 4,
  Quint: (x) => x ** 5,
  Expo: (x) => 2 ** (10 * (x - 1)),
  Circ: (x) => 1 - Math.sqrt(1 - x * x),
  Back: (x) => x * x * (2.70158 * x - 1.70158),
};
export const EASINGS = { linear: (x) => x };
for (const [name, f] of Object.entries(CURVES)) {
  EASINGS[`easeIn${name}`] = f;
  EASINGS[`easeOut${name}`] = out(f);
  EASINGS[`easeInOut${name}`] = inOut(f);
}
const EASING_BY_LOWER = new Map(Object.keys(EASINGS).map((k) => [k.toLowerCase(), k]));

export const newAnimation = (name) => ({ name, length: 1, loop: true, tracks: {}, extra: {} });

const restValue = (channel) => (channel === 'scale' ? [1, 1, 1] : [0, 0, 0]);

export function sampleTrack(keys, t) {
  if (t <= keys[0].t) return [...keys[0].v];
  const i = keys.findIndex((k) => k.t > t);
  if (i < 0) return [...keys.at(-1).v];
  const [from, to] = [keys[i - 1], keys[i]];
  const f = EASINGS[to.ease]((t - from.t) / (to.t - from.t));
  return from.v.map((v, n) => v + (to.v[n] - v) * f);
}

export function samplePose(anim, t) {
  const pose = {};
  for (const [bone, track] of Object.entries(anim.tracks)) {
    pose[bone] = {};
    for (const ch of CHANNELS) pose[bone][ch] = track[ch] ? sampleTrack(track[ch], t) : restValue(ch);
  }
  return pose;
}

function* keyLists(anim, bone) {
  for (const [name, track] of Object.entries(anim.tracks))
    if (bone == null || bone === name) for (const ch of CHANNELS) if (track[ch]) yield track[ch];
}

/** キーのある時刻。bone を省くと全ボーン分。 */
export function keyTimes(anim, bone) {
  const times = [];
  for (const keys of keyLists(anim, bone)) for (const k of keys) times.push(k.t);
  return times.sort((a, b) => a - b).filter((t, i, all) => !i || t - all[i - 1] > EPS);
}

function putKey(keys, key) {
  const at = keys.findIndex((k) => Math.abs(k.t - key.t) <= EPS);
  if (at >= 0) keys.splice(at, 1);
  keys.push(key);
  keys.sort((a, b) => a.t - b.t);
}

/** 今のポーズ全体を時刻 t に記録する。 */
export function addPoseKey(anim, t, pose, ease, firstBone) {
  const times = keyTimes(anim);
  // 初めて動いたボーンは、前後のポーズでは初期姿勢だったことも残す(残さないと前のポーズまで変わる)
  const neighbours = [times.findLast((x) => x < t - EPS), times.find((x) => x > t + EPS)].filter((x) => x != null);
  const put = (bone, ch, v) => {
    const track = (anim.tracks[bone] ??= {});
    track[ch] ??= neighbours.map((n) => ({ t: n, v: restValue(ch), ease }));
    putKey(track[ch], { t, v: [...v], ease });
  };
  for (const [bone, p] of Object.entries(pose))
    for (const ch of CHANNELS)
      if (anim.tracks[bone]?.[ch] || p[ch].some((v, i) => Math.abs(v - restValue(ch)[i]) > EPS)) put(bone, ch, p[ch]);
  // 全ボーンが初期姿勢でも、その時刻にポーズがあることを残す
  if (!keyTimes(anim).some((x) => Math.abs(x - t) <= EPS)) put(firstBone, 'rotation', [0, 0, 0]);
}

export function deleteKeys(anim, bone, t) {
  for (const [name, track] of Object.entries(anim.tracks)) {
    if (bone != null && bone !== name) continue;
    for (const ch of CHANNELS) {
      if (!track[ch]) continue;
      track[ch] = track[ch].filter((k) => Math.abs(k.t - t) > EPS);
      if (!track[ch].length) delete track[ch];
    }
    if (!Object.keys(track).length) delete anim.tracks[name];
  }
}

export function moveKeys(anim, bone, from, to) {
  for (const keys of keyLists(anim, bone)) {
    const key = keys.find((k) => Math.abs(k.t - from) <= EPS);
    if (!key) continue;
    keys.splice(keys.indexOf(key), 1);
    putKey(keys, { ...key, t: to });
  }
}

export function setEase(anim, bone, t, ease) {
  for (const keys of keyLists(anim, bone)) for (const k of keys) if (Math.abs(k.t - t) <= EPS) k.ease = ease;
}

export function easeAt(anim, bone, t) {
  for (const keys of keyLists(anim, bone)) for (const k of keys) if (Math.abs(k.t - t) <= EPS) return k.ease;
}

// ---- ポーズの左右反転 ----

const SWAPS = [
  [/left/, 'right'], [/right/, 'left'], [/Left/, 'Right'], [/Right/, 'Left'], [/左/, '右'], [/右/, '左'],
  [/^L(?=[A-Z_.]|arm|leg)/, 'R'], [/^R(?=[A-Z_.]|arm|leg)/, 'L'], [/^l(?=[A-Z_.])/, 'r'], [/^r(?=[A-Z_.])/, 'l'],
  [/([_.])L$/, '$1R'], [/([_.])R$/, '$1L'], [/([_.])l$/, '$1r'], [/([_.])r$/, '$1l'],
];

/** 左右の相手: 名前で探し、無ければ中心線に対して鏡の位置にあるボーンを探す。 */
export function mirrorMap(bones, eps) {
  const byName = new Map(bones.map((b) => [b.name, b]));
  const depth = (b) => (b.parent ? depth(b.parent) + 1 : 0);
  const nearest = (b) => {
    const dist = (o) => Math.hypot(o.origin[0] + b.origin[0], o.origin[1] - b.origin[1], o.origin[2] - b.origin[2]);
    const others = bones.filter((o) => o !== b && depth(o) === depth(b)).sort((x, y) => dist(x) - dist(y));
    return others[0] && dist(others[0]) <= eps * 2 ? others[0] : null;
  };
  const map = {};
  for (const b of bones) {
    const swap = SWAPS.find(([re, to]) => byName.has(b.name.replace(re, to)) && re.test(b.name));
    if (swap) map[b.name] = b.name.replace(...swap);
    else if (Math.abs(b.origin[0]) <= eps) map[b.name] = b.name;
    else {
      const o = nearest(b);
      if (o && nearest(o) === b) map[b.name] = o.name;
    }
  }
  return map;
}

export const mirrorBonePose = (p) => ({
  rotation: [p.rotation[0], -p.rotation[1] || 0, -p.rotation[2] || 0],
  position: [-p.position[0] || 0, p.position[1], p.position[2]],
  scale: [...p.scale],
});

export const mirrorLimits = (limits) => limits.map((r, i) => (r && i ? [-r[1] || 0, -r[0] || 0] : r && [...r]));

// ---- GeckoLib JSON ----

// Blockbench のモデル空間と JSON では、回転の X・Y と移動の X が逆向き(自分自身が逆変換)
const flip = (ch, [x, y, z]) =>
  (ch === 'rotation' ? [-x, -y, z] : ch === 'position' ? [-x, y, z] : [x, y, z]).map((v) => Math.round(v * 1e4) / 1e4 || 0);

// 必ず小数点を付ける。"0" や "1" だと JS が整数キーとして先頭へ並べ替え、時刻順が崩れる
const timeKey = (t) => {
  const s = String(Math.round(t * 1e4) / 1e4);
  return s.includes('.') ? s : `${s}.0`;
};

export function toGecko(anims) {
  const animations = {};
  for (const a of anims) {
    const bones = {};
    for (const [bone, track] of Object.entries(a.tracks)) {
      bones[bone] = {};
      for (const ch of CHANNELS) {
        if (!track[ch]) continue;
        bones[bone][ch] = Object.fromEntries(
          track[ch].map((k) => {
            const vector = flip(ch, k.v);
            return [timeKey(k.t), k.ease === 'linear' ? { vector } : { vector, easing: k.ease }];
          }),
        );
      }
    }
    animations[a.name] = { ...a.extra, loop: a.loop, animation_length: a.length, bones };
  }
  return { format_version: '1.8.0', animations, geckolib_format_version: 2 };
}

/** GeckoLib JSON を読む。扱えない部分は黙って捨てず warnings に入れる。 */
export function fromGecko(json) {
  if (!json?.animations || typeof json.animations !== 'object')
    throw new Error('GeckoLibのアニメーションJSONとして読めません(animations がありません)');
  const warnings = [];
  const anims = Object.entries(json.animations).map(([name, src]) => {
    const { loop = false, animation_length, bones = {}, ...extra } = src;
    const anim = { ...newAnimation(name), loop, extra };
    for (const [bone, channels] of Object.entries(bones)) {
      const track = {};
      for (const ch of CHANNELS) {
        if (channels[ch] == null) continue;
        const where = `${name} / ${bone} / ${ch}`;
        const keys = readKeys(channels[ch], ch, where, warnings);
        if (keys?.length) track[ch] = keys;
      }
      if (Object.keys(track).length) anim.tracks[bone] = track;
    }
    anim.length = animation_length ?? (keyTimes(anim).at(-1) || 1);
    return anim;
  });
  if (!anims.length) throw new Error('アニメーションが1つも入っていません');
  return { anims, warnings };
}

function readKeys(src, ch, where, warnings) {
  if (typeof src !== 'object') src = [src, src, src];
  const entries = Array.isArray(src) || src.vector ? [['0', src]] : Object.entries(src);
  const keys = [];
  for (const [time, value] of entries) {
    const t = Number(time);
    const frames = value?.pre || value?.post
      ? [value.pre && [Math.max(0, t - 0.001), value.pre], value.post && [t, value.post, value.lerp_mode]].filter(Boolean)
      : [[t, value, value?.easing ?? value?.lerp_mode]];
    for (const [at, frame, easing = 'linear'] of frames) {
      const raw = typeof frame === 'object' ? frame.vector ?? frame : [frame, frame, frame];
      const v = Array.isArray(raw) ? raw.map((x) => (x === '' ? NaN : Number(x))) : [];
      if (!Number.isFinite(at) || v.length !== 3 || !v.every(Number.isFinite)) {
        warnings.push(`${where}: 数式(Molang)など数値でない値は未対応のため、このチャンネルを読み飛ばしました`);
        return null;
      }
      const ease = EASING_BY_LOWER.get(String(easing).toLowerCase());
      if (!ease) warnings.push(`${where} ${time}秒: 補間「${easing}」は未対応のため直線にしました`);
      if (value?.easingArgs?.length) warnings.push(`${where} ${time}秒: easingArgs は未対応のため既定値にしました`);
      putKey(keys, { t: at, v: flip(ch, v), ease: ease ?? 'linear' });
    }
  }
  return keys;
}

// ---- リターゲット ----

export const trackedBones = (anims) => [...new Set(anims.flatMap((a) => Object.keys(a.tracks)))];

// RightArm / arm_right / R_arm / Rarm を同じ名前とみなすための鍵
const nameKey = (name) =>
  name
    .replace(/^([LR])(?=arm|leg)/, '$1_')
    .replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$2_')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => ({ l: 'left', r: 'right' })[w] ?? w)
    .sort()
    .join(' ');

/** 元ボーン名 → 対象ボーン名。同名を優先し、次に書き方だけが違う名前を対応させる。 */
export function autoMap(sources, targets) {
  const map = {};
  for (const s of sources) if (targets.includes(s)) map[s] = s;
  for (const s of sources) {
    if (map[s]) continue;
    const used = Object.values(map);
    const same = targets.filter((t) => !used.includes(t) && nameKey(t) === nameKey(s));
    if (same.length === 1) map[s] = same[0];
  }
  return map;
}

/** adjust は対象ボーン名 → { strength: 0〜1, offset: [x,y,z] }。scale は移動量の倍率。 */
export function retarget(anims, { map, scale, adjust }) {
  return anims.map((a) => {
    const tracks = {};
    for (const [source, track] of Object.entries(a.tracks)) {
      const bone = map[source];
      if (!bone) continue;
      const { strength = 1, offset = [0, 0, 0] } = adjust[bone] ?? {};
      const convert = {
        rotation: (v, i) => v * strength + offset[i],
        position: (v) => v * strength * scale,
        scale: (v) => 1 + (v - 1) * strength,
      };
      const input = { ...track };
      // 回転キーの無いボーンにもオフセットを効かせる
      if (!input.rotation && offset.some(Boolean)) input.rotation = [{ t: 0, v: [0, 0, 0], ease: 'linear' }];
      tracks[bone] = {};
      for (const ch of CHANNELS)
        if (input[ch]) tracks[bone][ch] = input[ch].map((k) => ({ ...k, v: k.v.map(convert[ch]) }));
    }
    return { ...a, extra: structuredClone(a.extra), tracks };
  });
}

/** 書き出し前の検証。errors があると書き出せない。 */
export function validate(anims, bones) {
  const errors = [];
  const warnings = [];
  const names = new Set();
  for (const b of bones) {
    if (names.has(b.name)) errors.push(`ボーン名「${b.name}」が重複しています(GeckoLibは名前で区別します)`);
    names.add(b.name);
  }
  const animNames = new Set();
  for (const a of anims) {
    if (!a.name.trim()) errors.push('名前のないアニメーションがあります');
    if (animNames.has(a.name)) errors.push(`アニメーション名「${a.name}」が重複しています`);
    animNames.add(a.name);
    if (!(a.length > 0)) errors.push(`${a.name}: 長さは0より大きくしてください`);
    if (Object.values(a.tracks).some((track) => Object.values(track).some((keys) => keys.some((k) => k.ease === 'easeInQuint'))))
      warnings.push(`${a.name}: easeInQuint は GeckoLib の一部の版(4.8.4、4.9.2 など)では easeInQuart と同じ動きになります`);
    if (!Object.keys(a.tracks).length) warnings.push(`${a.name}: キーフレームがありません`);
    for (const [bone, track] of Object.entries(a.tracks)) {
      if (!names.has(bone)) warnings.push(`${a.name}: ボーン「${bone}」はこのモデルにありません`);
      for (const [ch, keys] of Object.entries(track)) {
        if (keys.some((k) => !(k.t >= 0) || k.v.length !== 3 || !k.v.every(Number.isFinite) || !EASINGS[k.ease]))
          errors.push(`${a.name} / ${bone} / ${ch}: キーフレームの値が不正です`);
        if (keys.at(-1).t > a.length + EPS) warnings.push(`${a.name} / ${bone} / ${ch}: 長さ(${a.length}秒)より後ろにキーがあります`);
      }
    }
  }
  return { errors, warnings };
}
