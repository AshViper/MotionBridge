import * as THREE from 'three';
import { humanoidRoles } from './humanoid.js';
import { sampleCurve } from './unity-anim.js';

const STEP = 1 / 40; // 取り出す側(1tick)の倍の細かさで曲線を点にする
const { sanitizeNodeName } = THREE.PropertyBinding;
const nameOf = (path) => sanitizeNodeName(path.split('/').at(-1));

// Unity は左手系。X を反転して右手系へ直す
export const toPosition = ([x, y, z]) => new THREE.Vector3(-x, y, z);
export const toRotation = (x, y, z, w) => new THREE.Quaternion(x, -y, -z, w).normalize();
const euler = new THREE.Euler();
const RAD = Math.PI / 180;
const rotationAt = (curve, t) => {
  const v = sampleCurve(curve.keys, t);
  if (curve.kind === 'rotation') return toRotation(...v);
  const q = new THREE.Quaternion().setFromEuler(euler.set(v[0] * RAD, v[1] * RAD, v[2] * RAD, 'YXZ'));
  return toRotation(q.x, q.y, q.z, q.w);
};
const isRotation = (c) => c.kind === 'rotation' || c.kind === 'euler';

export function sampleTimes(length) {
  const count = Math.max(1, Math.round(length / STEP));
  return Array.from({ length: count + 1 }, (_, i) => (i / count) * length);
}

/** .anim の path だけから階層を作る。初期姿勢は入っていないので、最初のコマで代える。 */
export function genericSkeleton(anim) {
  const root = new THREE.Bone();
  const byPath = new Map([['', root]]);
  const make = (path) => {
    if (byPath.has(path)) return byPath.get(path);
    const bone = new THREE.Bone();
    bone.name = nameOf(path);
    make(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '').add(bone);
    byPath.set(path, bone);
    return bone;
  };
  for (const c of anim.curves) {
    if (c.kind === 'float') continue;
    const bone = make(c.path);
    if (isRotation(c)) bone.quaternion.copy(rotationAt(c, 0));
    else if (c.kind === 'position') bone.position.copy(toPosition(sampleCurve(c.keys, 0)));
  }
  return root;
}

export function genericClip(anim, root) {
  const bones = new Map();
  root.traverse((n) => n.name && !bones.has(n.name) && bones.set(n.name, n));
  // 位置は、全身を動かす腰とその親だけ使う。Unity はメートル、FBXはファイルごとの単位
  const unit = root.userData.unitScaleFactor ? 100 / root.userData.unitScaleFactor : 1;
  const movers = new Set();
  for (let n = bones.get(humanoidRoles([...bones.keys()].map((name) => ({ name }))).Hips); n; n = n.parent) movers.add(n);
  const times = sampleTimes(anim.length);
  const tracks = [];
  for (const c of anim.curves) {
    const bone = c.path && bones.get(nameOf(c.path));
    if (!bone) continue;
    if (isRotation(c)) tracks.push(new THREE.QuaternionKeyframeTrack(`${bone.name}.quaternion`, times, times.flatMap((t) => rotationAt(c, t).toArray())));
    else if (c.kind === 'position' && movers.has(bone))
      tracks.push(new THREE.VectorKeyframeTrack(`${bone.name}.position`, times, times.flatMap((t) => toPosition(sampleCurve(c.keys, t)).multiplyScalar(unit).toArray())));
  }
  if (!tracks.length) throw new Error('この .anim から、骨格に合う骨の動きを読み取れませんでした');
  return new THREE.AnimationClip(anim.name, anim.length, tracks);
}
