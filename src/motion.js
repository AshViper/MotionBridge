import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { BVHLoader } from 'three/addons/loaders/BVHLoader.js';
import { newAnimation } from './anim.js';
import { applyPose, nearestRotation } from './model.js';
import { loadGlb } from './glb.js';
import { humanoidRoles } from './humanoid.js';
import { parseUnityAnim } from './unity-anim.js';
import { humanoidRig, isHumanoid } from './unity-humanoid.js';
import { genericClip, genericSkeleton } from './unity-rig.js';

const STEP = 0.05; // 1tick ごとに取り出す
const UP = new THREE.Vector3(0, 1, 0);
const quat = () => new THREE.Quaternion();
const vec = () => new THREE.Vector3();
const { sanitizeNodeName } = THREE.PropertyBinding;

function loadFbx(buffer) {
  // 画像は使わない。FBXに書かれた場所へ取りに行かせない
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(() => 'data:,');
  const root = new FBXLoader(manager).parse(buffer, '');
  const bind = new Map();
  root.traverse((o) => o.isSkinnedMesh && o.skeleton.bones.forEach((b, i) => b && bind.set(b, o.skeleton.boneInverses[i].clone().invert())));
  restoreBindPose(root, bind);
  return root;
}

/**
 * FBX / BVH / GLB / Unity .anim の中身を読む。clips の start / end で取り込む範囲を変えられる。
 * skeletonBuffer は、骨格を含まない Generic の .anim に組み合わせるFBX。
 */
export async function loadMotion(fileName, buffer, skeletonBuffer) {
  const base = fileName.replace(/\.[^.]*$/, '');
  let root;
  let animations;
  let needsSkeleton = false;
  if (/\.bvh$/i.test(fileName)) {
    const text = new TextDecoder().decode(buffer);
    if (!/^\s*HIERARCHY/.test(text)) throw new Error('BVHとして読めません');
    const { skeleton, clip } = new BVHLoader().parse(text);
    root = skeleton.bones[0];
    // トラックは名前で骨を探すため、両方から使えない文字を除く
    for (const b of skeleton.bones) b.name = sanitizeNodeName(b.name);
    for (const t of clip.tracks) {
      const dot = t.name.lastIndexOf('.');
      t.name = sanitizeNodeName(t.name.slice(0, dot)) + t.name.slice(dot);
    }
    animations = [clip];
  } else if (/\.anim$/i.test(fileName)) {
    const anim = parseUnityAnim(new TextDecoder().decode(buffer));
    if (isHumanoid(anim)) {
      const rig = humanoidRig(anim);
      root = rig.root;
      animations = [rig.clip];
    } else {
      root = skeletonBuffer ? loadFbx(skeletonBuffer) : genericSkeleton(anim);
      animations = [genericClip(anim, root)];
      needsSkeleton = !skeletonBuffer;
    }
  } else if (/\.glb$/i.test(fileName)) {
    const glb = await loadGlb(buffer);
    ({ root, animations } = glb);
    restoreBindPose(root, glb.binds);
  } else {
    root = loadFbx(buffer);
    animations = root.animations;
  }
  const nodes = [];
  root.traverse((n) => n.isBone && nodes.push(n));
  if (!nodes.length) throw new Error('骨(ボーン)が入っていません');
  if (!animations.some((c) => c.tracks.length)) throw new Error('アニメーションが入っていません');

  // 同名の骨が二重に入るFBXがある。動きが付くのは先に見つかる方
  const byName = new Map();
  for (const n of nodes) if (n.name && n.name !== 'ENDSITE' && !byName.has(n.name)) byName.set(n.name, n);
  const roles = humanoidRoles([...byName.keys()].map((name) => ({ name })));
  const known = new Set(Object.values(roles));

  // 向きを Blockbench(上が+Y、正面が-Z、右手が+X)へ揃える
  const world = new THREE.Group().add(root);
  const at = (n) => n.getWorldPosition(vec());
  const node = (role) => byName.get(roles[role]);
  world.updateMatrixWorld(true);
  if (node('Hips') && node('Head')) {
    const up = at(node('Head')).sub(at(node('Hips'))).toArray();
    const axis = up.reduce((m, v, i) => (Math.abs(v) > Math.abs(up[m]) ? i : m), 0);
    if (Math.abs(up[axis]) > 1e-6) world.quaternion.setFromUnitVectors(vec().setComponent(axis, Math.sign(up[axis])), UP);
    world.updateMatrixWorld(true);
  }
  const pair = ['UpperLeg', 'UpperArm', 'Shoulder'].find((r) => node(`Left${r}`) && node(`Right${r}`));
  const right = pair ? at(node(`Right${pair}`)).sub(at(node(`Left${pair}`))) : vec();
  if (Math.hypot(right.x, right.z) < 1e-6) right.set(-1, 0, 0); // 分からなければ +Z が正面とみなす
  world.quaternion.premultiply(quat().setFromAxisAngle(UP, Math.atan2(right.z, right.x)));
  world.updateMatrixWorld(true);

  const rest = new Map(nodes.map((n) => [n, { q: n.getWorldQuaternion(quat()), p: at(n) }]));
  const lowest = () => Math.min(...nodes.map((n) => n.matrixWorld.elements[13]));
  const restGround = lowest();
  const pelvis = node('Hips') ?? nodes[0];

  return {
    needsSkeleton,
    bones: [...byName.keys()].sort((a, b) => known.has(b) - known.has(a)),
    roles,
    clips: animations.filter((c) => c.tracks.length).map((clip, _, all) => ({
      clip, name: all.length > 1 ? clip.name : base, start: 0, end: clip.duration, duration: clip.duration,
    })),

    /** 元の骨組みの長さを対象モデルに合わせる倍率。脚の長さ、無ければ身長で決める。 */
    scaleFor(model, map, modelHeight) {
      for (const role of ['LeftUpperLeg', 'RightUpperLeg']) {
        const b = model.bones.find((x) => x.name === map[roles[role]]);
        const height = b && rest.get(node(role)).p.y - restGround;
        if (height > 0 && b.origin[1] > 0) return b.origin[1] / height;
      }
      const height = Math.max(...[...rest.values()].map((r) => r.p.y)) - restGround;
      return height > 0 ? modelHeight / height : 1;
    },

    /** 対象ボーン名をキーにしたアニメーションへ変換する。移動量は scale を掛ける前の長さで返す。 */
    convert(model, map, eps, inPlace, scale) {
      const sourceOf = new Map();
      for (const [s, t] of Object.entries(map)) if (byName.has(s)) sourceOf.set(t, byName.get(s));
      const links = restLinks(model, sourceOf, rest, roles, eps);
      const feet = footBoxes(model, sourceOf, node);
      return this.clips.map((c) => convertClip(c, { needsSkeleton, feet, scale, world, root, nodes, rest, restGround, lowest, pelvis, model, sourceOf, links, inPlace }));
    },
  };
}

/** スキンの付いた骨は、正しい初期姿勢が boneInverses の側にだけある。 */
function restoreBindPose(root, bind) {
  if (!bind.size) return;
  // bind は上方向を直す前の座標なので、ローダーが最上位に付けた回転を外して計算する
  const turn = root.quaternion.clone();
  if (root.ID === undefined) root.quaternion.identity();
  root.updateMatrixWorld(true);
  root.traverse((n) => {
    if (!bind.has(n)) return;
    n.parent.updateWorldMatrix(true, false);
    n.parent.matrixWorld.clone().invert().multiply(bind.get(n)).decompose(n.position, n.quaternion, n.scale);
    n.updateMatrixWorld(true);
  });
  root.quaternion.copy(turn);
}

/**
 * 初期姿勢の違い(T字と腕下ろしなど)を埋める回転を、対象ボーンごとに求める。
 * 手足は骨の向きを元に揃える。胴・頭・足先は、初期姿勢どうしが同じ向きとみなす。
 */
function restLinks(model, sourceOf, rest, roles, eps) {
  applyPose(model, {});
  const links = new Map();
  const flat = new Set(['LeftFoot', 'RightFoot', 'LeftToes', 'RightToes'].map((r) => roles[r]));
  const mappedChild = (b) => {
    for (const c of b.children) {
      const hit = sourceOf.has(c.name) ? c : mappedChild(c);
      if (hit) return hit;
    }
    return null;
  };
  for (const b of model.bones) {
    b.obj.updateWorldMatrix(true, true);
    const link = { rest: b.obj.getWorldQuaternion(quat()), local: b.obj.quaternion.clone(), align: quat() };
    links.set(b, link);
    const source = sourceOf.get(b.name);
    if (!source || Math.abs(b.origin[0]) <= eps || flat.has(source.name)) continue;
    const from = b.obj.getWorldPosition(vec());
    const child = mappedChild(b);
    let parent = b.parent;
    while (parent && !sourceOf.has(parent.name)) parent = parent.parent;
    let target;
    let wanted;
    if (child) {
      target = child.obj.getWorldPosition(vec());
      wanted = rest.get(sourceOf.get(child.name)).p;
    } else if (parent && Math.abs(parent.origin[0]) > eps) {
      link.align.copy(links.get(parent).align); // 手は前腕と同じだけ回す
      continue;
    } else {
      // 腕や脚が1本の箱だけのモデル
      const next = source.children.filter((n) => n.isBone && rest.has(n));
      if (!next.length) continue;
      target = new THREE.Box3().setFromObject(b.obj).getCenter(vec());
      wanted = next.reduce((s, n) => s.add(rest.get(n).p), vec()).divideScalar(next.length);
    }
    const a = target.sub(from);
    const d = wanted.clone().sub(rest.get(source).p);
    if (a.lengthSq() > 1e-6 && d.lengthSq() > 1e-6) link.align.setFromUnitVectors(a.normalize(), d.normalize());
  }
  return links;
}

/** 対象モデルの足の箱(ボーン座標での8隅)と、対応する元の骨。 */
function footBoxes(model, sourceOf, node) {
  const targetOf = new Map([...sourceOf].map(([name, n]) => [n, model.bones.find((b) => b.name === name)]));
  const feet = [];
  for (const side of ['Left', 'Right']) {
    const source = ['Foot', 'LowerLeg', 'UpperLeg'].map((r) => node(side + r)).find((n) => targetOf.get(n));
    if (!source) continue;
    const bone = targetOf.get(source);
    const box = new THREE.Box3();
    bone.obj.traverse((o) => {
      const p = o.geometry?.attributes.position;
      if (p) for (let i = 0; i < p.count; i++) box.expandByPoint(bone.obj.worldToLocal(o.localToWorld(vec().fromBufferAttribute(p, i))));
    });
    if (box.isEmpty()) continue;
    const corners = [];
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) corners.push(vec().set(x, y, z));
    const nodes = [];
    source.traverse((n) => n.isBone && n !== source && nodes.push(n));
    feet.push({ bone, corners, nodes: nodes.length ? nodes : [source] });
  }
  return feet;
}

function convertClip(c, { needsSkeleton, feet, scale, world, root, nodes, rest, restGround, lowest, pelvis, model, sourceOf, links, inPlace }) {
  const frames = Math.max(1, Math.round((c.end - c.start) / STEP));
  const anim = { ...newAnimation(c.name), length: Math.round(frames * STEP * 1e4) / 1e4 };
  const hasSource = (b) => sourceOf.has(b.name) || b.children.some(hasSource);
  const movers = model.bones.filter((b) => !b.parent && hasSource(b)); // 全身の移動は最上位ボーンで受ける
  const turned = model.bones.filter((b) => sourceOf.has(b.name));
  const rotations = new Map(turned.map((b) => [b, []]));
  const positions = [];
  const footHeights = []; // { source: 元の足の高さ, target: 移動を加える前の対象の足の高さ }
  let ground = Infinity;

  const mixer = new THREE.AnimationMixer(root);
  mixer.clipAction(c.clip).play();
  const worldQ = new Map();
  const worldP = new Map();
  const q = quat();
  const lowestFoot = (rotationOf, positionOf) =>
    Math.min(...feet.flatMap((f) => f.corners.map((p) => p.clone().applyQuaternion(rotationOf(f.bone)).add(positionOf(f.bone)).y)));
  const floor = lowestFoot((b) => links.get(b).rest, (b) => b.obj.getWorldPosition(vec()));
  for (let i = 0; i <= frames; i++) {
    const t = Math.round(i * STEP * 1e4) / 1e4;
    // 終端ちょうどは先頭へ巻き戻るので、わずかに手前を読む
    mixer.setTime(Math.max(0, Math.min(c.start + t, c.end, c.duration - 1e-4)));
    world.updateMatrixWorld(true);
    ground = Math.min(ground, lowest());
    positions.push(pelvis.getWorldPosition(vec()));
    for (const b of model.bones) {
      const link = links.get(b);
      const parentQ = b.parent ? worldQ.get(b.parent) : quat();
      worldP.set(b, vec().fromArray(b.base).applyQuaternion(parentQ).add(b.parent ? worldP.get(b.parent) : vec()));
      const source = sourceOf.get(b.name);
      if (!source) {
        worldQ.set(b, parentQ.clone().multiply(link.local));
        continue;
      }
      // 元の骨が初期姿勢から回った分を、向きを揃えた対象ボーンへそのまま掛ける
      const w = source.getWorldQuaternion(quat()).multiply(q.copy(rest.get(source).q).invert()).multiply(link.align).multiply(link.rest);
      worldQ.set(b, w);
      const keys = rotations.get(b);
      const local = parentQ.clone().invert().multiply(w).normalize();
      keys.push({ t, v: nearestRotation(b.rotation, local, keys.at(-1)?.v ?? [0, 0, 0]), ease: 'linear' });
    }
    footHeights.push({
      // 骨格が無いと元の足の高さは分からないので、常に接地しているとみなす
      source: needsSkeleton ? 0 : Math.min(...feet.flatMap((f) => f.nodes.map((n) => n.matrixWorld.elements[13]))),
      target: lowestFoot((b) => worldQ.get(b), (b) => worldP.get(b)),
    });
  }
  mixer.stopAllAction();
  mixer.uncacheRoot(root);
  world.updateMatrixWorld(true);

  const size = rest.get(pelvis).p.y - restGround || 1;
  const sourceFloor = Math.min(...footHeights.map((h) => h.source));
  // 足があれば、対象の足の一番低い所が元の足の高さに合うように上下させる。無ければ腰の高さで合わせる
  // どちらも「動きの中で一番低い所」を床とみなす
  const height = (i) =>
    feet.length && scale > 0
      ? footHeights[i].source - sourceFloor + (floor - footHeights[i].target) / scale
      : positions[i].y - ground - size;
  const moves = positions.map((p, i) => ({
    t: Math.round(i * STEP * 1e4) / 1e4,
    v: [inPlace ? 0 : p.x - positions[0].x, height(i), inPlace ? 0 : p.z - positions[0].z],
    ease: 'linear',
  }));
  const put = (b, ch, keys, tolerance) => {
    if (keys.some((k) => k.v.some((v) => Math.abs(v) > tolerance))) (anim.tracks[b.name] ??= {})[ch] = simplify(keys, tolerance);
  };
  for (const b of movers) put(b, 'position', structuredClone(moves), size * 0.002);
  for (const b of turned) put(b, 'rotation', rotations.get(b), 1);
  return anim;
}

/** 前後のキーを直線で結んで tolerance 以内に収まるキーを省く。 */
export function simplify(keys, tolerance) {
  const keep = new Set([0, keys.length - 1]);
  const spans = [[0, keys.length - 1]];
  while (spans.length) {
    const [i, j] = spans.pop();
    let worst = tolerance;
    let at = -1;
    for (let k = i + 1; k < j; k++) {
      const f = (keys[k].t - keys[i].t) / (keys[j].t - keys[i].t);
      const off = Math.max(...keys[k].v.map((v, n) => Math.abs(v - keys[i].v[n] - (keys[j].v[n] - keys[i].v[n]) * f)));
      if (off > worst) [worst, at] = [off, k];
    }
    if (at >= 0) {
      keep.add(at);
      spans.push([i, at], [at, j]);
    }
  }
  return keys.filter((_, i) => keep.has(i));
}
