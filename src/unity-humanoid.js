import * as THREE from 'three';
import { sampleCurve } from './unity-anim.js';
import { sampleTimes, toPosition, toRotation } from './unity-rig.js';

// Unity の Humanoid クリップは骨の回転ではなく「筋肉の値」(-1〜1)を持つ。
// 標準体型のT字の骨格を用意し、筋肉の値からその骨の回転を求める。
//   骨の回転 = pre × 曲げ(Y,Z) × ひねり(X) × post⁻¹
// 軸と符号は Unity 6000.0 の Avatar から書き出した値を、理想的なT字姿勢に直したもの。
// このファイルの座標はすべて Unity の向き(右が+X、上が+Y、前が+Z)。

const RAD = Math.PI / 180;
const X = new THREE.Vector3(1, 0, 0);
const frame = (x, y, z) => new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(...[x, y, z].map((v) => new THREE.Vector3(...v))));

const TORSO = frame([0, 1, 0], [0, 0, -1], [-1, 0, 0]);
const LEG = frame([0, -1, 0], [0, 0, -1], [1, 0, 0]);
const TOES = frame([0, 0, 1], [0, -1, 0], [1, 0, 0]);
const ARM = { Left: frame([-1, 0, 0], [0, -1, 0], [0, 0, 1]), Right: frame([1, 0, 0], [0, 1, 0], [0, 0, 1]) };
const FOREARM = { Left: frame([-1, 0, 0], [0, 0, 1], [0, 1, 0]), Right: frame([1, 0, 0], [0, 0, -1], [0, 1, 0]) };

/** 曲げとひねり(度)を1つの回転にする。 */
function bend(x, y, z) {
  const q = new THREE.Quaternion(0, Math.tan((y * RAD) / 2), Math.tan((z * RAD) / 2), 1).normalize();
  return q.multiply(new THREE.Quaternion().setFromAxisAngle(X, x * RAD));
}

// muscles は X, Y, Z 軸の順に [曲線名, 最小角, 最大角, 符号]。tpose は T字姿勢の時の角度
const bones = [];
const bone = (name, parent, at, mass, axes, muscles = [], tpose = [0, 0, 0]) =>
  bones.push({ name, parent, at: new THREE.Vector3(...at), mass, post: axes, pre: axes.clone().multiply(bend(...tpose).invert()), muscles });

bone('Hips', null, [0, 1, 0], 0.145, TORSO);
const torso = (name, parent, y, mass, range, [bow, tilt, turn]) =>
  bone(name, parent, [0, y, 0], mass, TORSO, [[turn, -range, range, 1], [tilt, -range, range, 1], [bow, -range, range, 1]]);
const spine = (n) => [`${n} Front-Back`, `${n} Left-Right`, `${n} Twist Left-Right`];
const nod = (n) => [`${n} Nod Down-Up`, `${n} Tilt Left-Right`, `${n} Turn Left-Right`];
torso('Spine', 'Hips', 1.07, 0.03, 40, spine('Spine'));
torso('Chest', 'Spine', 1.17, 0.145, 40, spine('Chest'));
torso('UpperChest', 'Chest', 1.28, 0.145, 20, spine('UpperChest'));
torso('Neck', 'UpperChest', 1.5, 0.012, 40, nod('Neck'));
torso('Head', 'Neck', 1.6, 0.06, 40, nod('Head'));
for (const [S, s] of [['Left', -1], ['Right', 1]]) {
  bone(`${S}UpperLeg`, 'Hips', [0.09 * s, 0.95, 0], 0.121, LEG,
    [[`${S} Upper Leg Twist In-Out`, -60, 60, -s], [`${S} Upper Leg In-Out`, -60, 60, -s], [`${S} Upper Leg Front-Back`, -90, 50, 1]], [0, 0, 30]);
  bone(`${S}LowerLeg`, `${S}UpperLeg`, [0.09 * s, 0.52, 0], 0.048, LEG,
    [[`${S} Lower Leg Twist In-Out`, -90, 90, -s], null, [`${S} Lower Leg Stretch`, -80, 80, -1]], [0, 0, -80]);
  bone(`${S}Foot`, `${S}LowerLeg`, [0.09 * s, 0.09, 0], 0.01, LEG,
    [null, [`${S} Foot Twist In-Out`, -30, 30, -s], [`${S} Foot Up-Down`, -50, 50, 1]]);
  bone(`${S}Toes`, `${S}Foot`, [0.09 * s, 0.01, 0.14], 0.002, TOES, [null, null, [`${S} Toes Up-Down`, -50, 50, 1]]);
  bone(`${S}Shoulder`, 'UpperChest', [0.03 * s, 1.42, 0], 0.006, ARM[S],
    [null, [`${S} Shoulder Front-Back`, -15, 15, 1], [`${S} Shoulder Down-Up`, -15, 30, s]]);
  bone(`${S}UpperArm`, `${S}Shoulder`, [0.18 * s, 1.42, 0], 0.024, ARM[S],
    [[`${S} Arm Twist In-Out`, -90, 90, -s], [`${S} Arm Front-Back`, -100, 100, 1], [`${S} Arm Down-Up`, -60, 100, s]], [0, 30, 40 * s]);
  bone(`${S}LowerArm`, `${S}UpperArm`, [0.45 * s, 1.42, 0], 0.018, FOREARM[S],
    [[`${S} Forearm Twist In-Out`, -90, 90, -s], null, [`${S} Forearm Stretch`, -80, 80, s]], [0, 0, 80 * s]);
  bone(`${S}Hand`, `${S}LowerArm`, [0.7 * s, 1.42, 0], 0.006, ARM[S],
    [null, [`${S} Hand In-Out`, -40, 40, 1], [`${S} Hand Down-Up`, -80, 80, s]]);
}
const byName = new Map(bones.map((b) => [b.name, b]));
for (const b of bones) b.offset = b.parent ? b.at.clone().sub(byName.get(b.parent).at) : b.at.clone();
const totalMass = bones.reduce((s, b) => s + b.mass, 0);

/** 腰を基準(回転なし・原点)にした時の、体の向きと重心。RootQ / RootT はこの2つを表す。 */
function bodyFrame(at) {
  const span = (part) => at.get(`Right${part}`).clone().sub(at.get(`Left${part}`));
  const middle = (part) => at.get(`Right${part}`).clone().add(at.get(`Left${part}`)).multiplyScalar(0.5);
  const up = middle('UpperArm').sub(middle('UpperLeg')).normalize();
  const right = span('UpperArm').add(span('UpperLeg'));
  const front = right.cross(up).normalize();
  const side = up.clone().cross(front);
  const centre = new THREE.Vector3();
  for (const b of bones) centre.addScaledVector(at.get(b.name), b.mass / totalMass);
  return { turn: new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(side, up, front)), centre };
}

function solve(read) {
  const local = new Map();
  for (const b of bones) {
    const angle = (i) => {
      const m = b.muscles[i];
      if (!m) return 0;
      const v = read(m[0]);
      return (v >= 0 ? v * m[2] : -v * m[1]) * m[3];
    };
    const [y, z] = [angle(1), angle(2)];
    // 腕と脚のひねりは、±180度に折り返してから、半分を次の関節が受け持つ
    const x = angle(0) - 360 * Math.round(angle(0) / 360);
    const limb = /Upper(Arm|Leg)|Lower/.test(b.name);
    const q = b.pre.clone().multiply(bend(limb ? x / 2 : x, y, z)).multiply(b.post.clone().invert());
    const passed = local.get(b.parent)?.pass;
    if (passed) q.premultiply(passed);
    local.set(b.name, { q, pass: limb ? b.post.clone().multiply(bend(x / 2, 0, 0)).multiply(b.post.clone().invert()) : null });
  }
  const at = new Map();
  const turn = new Map();
  for (const b of bones) {
    const p = b.parent;
    at.set(b.name, p ? b.offset.clone().applyQuaternion(turn.get(p)).add(at.get(p)) : new THREE.Vector3());
    turn.set(b.name, p ? turn.get(p).clone().multiply(local.get(b.name).q) : new THREE.Quaternion());
  }
  const body = bodyFrame(at);
  const hips = new THREE.Quaternion(...['x', 'y', 'z', 'w'].map((k) => read(`RootQ.${k}`))).normalize().multiply(body.turn.invert());
  const root = new THREE.Vector3(...['x', 'y', 'z'].map((k) => read(`RootT.${k}`)));
  local.get('Hips').q = hips;
  return { local, hipsAt: root.sub(body.centre.applyQuaternion(hips)) };
}

export const isHumanoid = (anim) => anim.curves.some((c) => /^(RootQ\.w|Spine Front-Back|Left Upper Leg Front-Back)$/.test(c.attribute));

/** 標準体型の骨格(初期姿勢はT字)と、それを動かすクリップを作る。 */
export function humanoidRig(anim) {
  const curves = new Map(anim.curves.filter((c) => c.kind === 'float').map((c) => [c.attribute, c.keys]));
  const times = sampleTimes(anim.length);
  const frames = times.map((t) => solve((name) => {
    const keys = curves.get(name);
    if (keys) return sampleCurve(keys, t)[0];
    return name === 'RootQ.w' || name === 'RootT.y' ? 1 : 0;
  }));
  const nodes = new Map();
  for (const b of bones) {
    const n = new THREE.Bone();
    n.name = b.name;
    n.position.copy(toPosition(b.offset.toArray()));
    nodes.get(b.parent)?.add(n);
    nodes.set(b.name, n);
  }
  const tracks = bones.map((b) => new THREE.QuaternionKeyframeTrack(`${b.name}.quaternion`, times,
    frames.flatMap((f) => toRotation(...f.local.get(b.name).q.toArray()).toArray())));
  tracks.push(new THREE.VectorKeyframeTrack('Hips.position', times, frames.flatMap((f) => toPosition(f.hipsAt.toArray()).toArray())));
  return { root: nodes.get('Hips'), clip: new THREE.AnimationClip(anim.name, anim.length, tracks) };
}
