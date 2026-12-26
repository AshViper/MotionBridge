import * as THREE from 'three';
import { applyRotation, readPose } from './model.js';

const TORSO = /body|torso|chest|spine|hip|waist|pelvis|root|胴|腰/i;
const LEG = /leg|thigh|shin|knee|foot|calf|脚|足|膝/i;

const isCentre = (b, eps) => Math.abs(b.origin[0]) <= eps;

/** 掴むと全身が動く部位か。 */
export const isTorso = (bone, eps) => isCentre(bone, eps) && (bone.children.length >= 2 || TORSO.test(bone.name));

/**
 * 掴んだボーンにつられて動く関節を、根元→先の順で返す。
 * 手足は体の中心線に着く手前まで、尻尾などの中心の部位は枝分かれの手前まで遡る。
 */
export function limbChain(bone, eps, byJoint = false) {
  const chain = [bone];
  const side = Math.sign(bone.origin[0]);
  const centre = isCentre(bone, eps);
  for (let p = bone.parent; p; p = p.parent) {
    if (centre ? isTorso(p, eps) : isCentre(p, eps) || Math.sign(p.origin[0]) !== side) break;
    chain.unshift(p);
  }
  // 手足の先(手・足・持ち物)は手首の角度を保ったまま運ぶ。関節そのものを掴んだ時も自分は回さない
  if (byJoint || (!centre && chain.length >= 3)) chain.pop();
  return chain;
}

const v = () => new THREE.Vector3();
const [pos, eff, a, b] = [v(), v(), v(), v()];
const [turn, parentQ] = [new THREE.Quaternion(), new THREE.Quaternion()];

function rotateWorld(obj, q) {
  obj.parent.getWorldQuaternion(parentQ);
  obj.quaternion.premultiply(parentQ).premultiply(q).premultiply(parentQ.invert());
  obj.updateWorldMatrix(false, true);
}

/** CCD法。grabbed の localPoint が target(ワールド座標)へ来るように、制限の範囲で chain の各関節を回す。pose は回す前の値。 */
export function solveIK(chain, grabbed, localPoint, target, pose = {}) {
  if (!chain.length) return;
  chain[0].obj.updateWorldMatrix(true, true);
  const effector = () => grabbed.obj.localToWorld(eff.copy(localPoint));
  const rotate = (bone, q) => {
    rotateWorld(bone.obj, q);
    if (!bone.limits) return;
    applyRotation(bone, readPose(bone, pose[bone.name]).rotation);
    bone.obj.updateWorldMatrix(false, true);
  };

  // 伸び切った手足は曲がる向きが決まらないので、膝は後ろ・肘は前(-Z)へ先に少し曲げる
  if (chain.length >= 2) {
    const tip = chain.at(-1);
    tip.obj.getWorldPosition(pos);
    chain.at(-2).obj.getWorldPosition(a);
    const upper = new THREE.Vector3().subVectors(pos, a).normalize();
    const straight = () => upper.dot(b.subVectors(effector(), pos).normalize()) > 0.995;
    const angle = chain.some((c) => LEG.test(c.name)) ? -0.3 : 0.3;
    // 制限で曲がらない向きなら、逆向き、横向きの順に試す
    for (const [axis, sign] of [[[1, 0, 0], 1], [[1, 0, 0], -1], [[0, 0, 1], 1], [[0, 0, 1], -1]]) {
      if (!straight()) break;
      chain[0].obj.parent.getWorldQuaternion(parentQ);
      rotate(tip, turn.setFromAxisAngle(a.set(...axis).applyQuaternion(parentQ), angle * sign));
    }
  }

  for (let i = 0; i < 40; i++) {
    for (const bone of chain) {
      bone.obj.getWorldPosition(pos);
      a.subVectors(effector(), pos);
      b.subVectors(target, pos);
      if (a.lengthSq() < 1e-8 || b.lengthSq() < 1e-8) continue;
      rotate(bone, turn.setFromUnitVectors(a.normalize(), b.normalize()));
    }
    if (effector().distanceToSquared(target) < 1e-6) break;
  }
}
