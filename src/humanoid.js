import { autoMap } from './anim.js';

// 骨の名前を Unity Humanoid の部位名(LeftUpperArm など)へ読み替える。
// Unity / Mixamo / 3ds Max Biped / Unreal / Daz・CMU系BVH と、Blockbench でよくある名前を対象にする。

const IGNORE = /^(thumb|index|middle|ring|pinky|fingers?|eyes?|jaw|end|site|nub|twist|roll|top)\d*$/;
const SIDED = [
  ['LowerArm', /forearm|elbow|low(er)?arm|arm.*lower/],
  ['UpperArm', /shldr|up(per)?arm|arm.*upper/],
  ['LowerLeg', /shin|calf|knee|low(er)?leg|leg.*lower/],
  ['UpperLeg', /thigh|hip|up(per)?leg|leg.*upper/],
  ['Foot', /foot|ankle/],
  ['Toes', /toe|ball/],
  ['Hand', /hand|wrist/],
  ['Shoulder', /shoulder|clavicle|collar/],
  ['arm', /arm/],
  ['leg', /leg/],
];
const CENTRE = [
  ['Head', /^head/],
  ['Neck', /neck/],
  ['Hips', /hip|pelvis|waist/],
  ['UpperChest', /upperchest/],
  ['Chest', /chest|thorax/],
  ['spine', /spine|abdomen/],
  ['Body', /body|torso/],
];

/** 全部の骨に付く接頭辞(MaleA など)。左右の語や、単語の途中で切れるものは接頭辞とみなさない。 */
function commonPrefix(names) {
  if (names.length < 5) return '';
  let p = names[0];
  for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  const cutsWord = /[a-z]$/i.test(p) && names.some((n) => /^[a-z]/.test(n.slice(p.length)));
  return cutsWord || /left|right/i.test(p) ? '' : p;
}

/** bones は { name, side? }。side は名前に左右が無い時に使う。部位名 → 骨の名前 を返す。 */
export function humanoidRoles(bones) {
  const skip = commonPrefix(bones.map((b) => b.name)).length;
  const found = {};
  const add = (role, name) => (found[role] ??= []).push(name);
  for (const { name, side } of bones) {
    const words = name
      .slice(skip)
      .replace(/^mixamorig\d*/, '')
      .replace(/^([LR])(?=arm|leg)/, '$1_')
      .replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$2_')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    if (words.some((w) => IGNORE.test(w))) continue;
    const isLeft = words.some((w) => w === 'left' || w === 'l');
    const isRight = words.some((w) => w === 'right' || w === 'r');
    const lr = isLeft ? 'Left' : isRight ? 'Right' : side;
    const part = words.filter((w) => !['left', 'right', 'l', 'r'].includes(w)).join('');
    const hit = (lr ? SIDED : CENTRE).find(([, re]) => re.test(part));
    if (hit) add((lr ?? '') + hit[0], name);
  }
  const roles = {};
  const set = (role, name) => { if (name) roles[role] ??= name; };
  for (const [role, names] of Object.entries(found)) if (!/arm$|leg$|spine$/.test(role)) set(role, names[0]);
  for (const s of ['Left', 'Right']) {
    set(`${s}UpperArm`, found[`${s}arm`]?.[0]);
    // 肩・肘・手首で呼ぶ骨組みでは「肩」が上腕
    if (!roles[`${s}UpperArm`] && roles[`${s}LowerArm`]) {
      set(`${s}UpperArm`, roles[`${s}Shoulder`]);
      delete roles[`${s}Shoulder`];
    }
    // ただの「leg」は、太ももが別にあればすね、無ければ太もも
    const leg = found[`${s}leg`]?.[0];
    if (!roles[`${s}UpperLeg`]) set(`${s}UpperLeg`, leg);
    else set(`${s}LowerLeg`, leg);
  }
  const spine = [...(found.spine ?? [])];
  for (const role of ['Spine', 'Chest', 'UpperChest']) if (!roles[role]) set(role, spine.shift());
  return roles;
}

// 対象モデルの胴の骨が少ない時は、上半身の向きを決める骨から使う
const FALLBACK = {
  Body: ['UpperChest', 'Chest', 'Spine', 'Hips'],
  Chest: ['UpperChest', 'Chest', 'Spine'],
  Spine: ['Spine', 'Chest'],
};

/** 元の骨の名前 → 対象ボーン名。 */
export function humanoidMap(sourceNames, sourceRoles, bones, eps) {
  const side = (b) => (Math.abs(b.origin[0]) <= eps ? undefined : b.origin[0] > 0 ? 'Right' : 'Left'); // -Z が正面
  const targetRoles = humanoidRoles(bones.map((b) => ({ name: b.name, side: side(b) })));
  const map = {};
  for (const role of Object.keys(targetRoles).sort((a, b) => (b === 'UpperChest') - (a === 'UpperChest'))) {
    const source = (FALLBACK[role] ?? [role]).map((r) => sourceRoles[r]).find((n) => n && !map[n]);
    if (source) map[source] = targetRoles[role];
  }
  const rest = autoMap(sourceNames.filter((n) => !map[n]), bones.map((b) => b.name).filter((n) => !Object.values(map).includes(n)));
  return { ...rest, ...map };
}
