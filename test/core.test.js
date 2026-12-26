import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseBBModel, buildRig, applyPose, readPose, restPose } from '../src/model.js';
import { limbChain, solveIK, isTorso } from '../src/ik.js';
import * as A from '../src/anim.js';

const sample = () => JSON.parse(readFileSync(new URL('../public/sample.bbmodel', import.meta.url)));
const load = () => {
  const model = parseBBModel(sample());
  const root = buildRig(model);
  return { model, root, bone: (n) => model.bones.find((b) => b.name === n) };
};
const near = (a, b, eps = 1e-2) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${a} != ${b}`));

test('4.x と 5.x の階層を同じように読む', () => {
  const v4 = sample();
  const v5 = structuredClone(v4);
  v5.groups = [];
  const strip = (nodes) => nodes.map((n) => {
    if (typeof n === 'string') return n;
    const { children, ...g } = n;
    v5.groups.push({ ...g, children: [] });
    return { uuid: g.uuid, isOpen: true, children: strip(children) };
  });
  v5.outliner = strip(v5.outliner);
  const shape = (j) => parseBBModel(j).bones.map((b) => [b.name, b.parent?.name, b.origin, b.cubes.length]);
  assert.deepEqual(shape(v5), shape(v4));
  assert.throws(() => parseBBModel({}));
});

test('面の向きが外向きで、関節の位置が origin と一致する', () => {
  const { model, root, bone } = load();
  for (const b of model.bones) near(b.obj.getWorldPosition(new THREE.Vector3()).toArray(), b.origin);
  const hit = new THREE.Raycaster(new THREE.Vector3(0, 20, -50), new THREE.Vector3(0, 0, 1)).intersectObject(root)[0];
  assert.equal(hit.object.userData.bone, bone('chest'));
  near(hit.face.normal.toArray(), [0, 0, -1]);
});

test('IK: 届く位置へ手足の先が着き、膝は後ろ・肘は前へ曲がる', () => {
  for (const [name, target, joint, sign] of [
    ['right_hand', [6, 16, -4], 'right_forearm', 1],
    ['left_foot', [-2, 4, 0], 'left_shin', -1],
  ]) {
    const { bone } = load();
    const b = bone(name);
    const chain = limbChain(b, 1);
    assert.equal(chain.length, 2);
    solveIK(chain, b, new THREE.Vector3(), new THREE.Vector3(...target));
    near(b.obj.getWorldPosition(new THREE.Vector3()).toArray(), target);
    assert.ok(readPose(bone(joint)).rotation[0] * sign > 10, joint);
  }
  const { bone } = load();
  assert.ok(isTorso(bone('chest'), 1) && isTorso(bone('root'), 1) && !isTorso(bone('head'), 1));
});

test('回転の制限: IKでも範囲を越えず、範囲内で届く所へは着く', () => {
  const setup = (limits) => {
    const { model, bone } = load();
    bone('right_forearm').limits = limits;
    const hand = bone('right_hand');
    const reach = (target) => {
      solveIK(limbChain(hand, 1), hand, new THREE.Vector3(), new THREE.Vector3(...target));
      return { rotation: readPose(bone('right_forearm')).rotation, at: hand.obj.getWorldPosition(new THREE.Vector3()).toArray() };
    };
    return { reach, model };
  };
  // X だけで曲がる肘(蝶番)
  for (const range of [[0, 140], [-140, 0]]) {
    const { rotation, at } = setup([range, [0, 0], [0, 0]]).reach([6, 17, -5]);
    near(at, [6, 17, -5], 0.05);
    near(rotation.slice(1), [0, 0]);
    assert.ok(rotation[0] >= range[0] && rotation[0] <= range[1] && Math.abs(rotation[0]) > 10);
  }
  // 20度までしか曲がらない肘は、届かなくても越えない
  assert.ok(setup([[0, 20], [0, 0], [0, 0]]).reach([5, 21, -2]).rotation[0] <= 20.001);
  assert.deepEqual(A.mirrorLimits([[0, 90], [-10, 30], null]), [[0, 90], [-30, 10], null]);
});

test('readPose は applyPose の逆で、180度を越えても値が飛ばない', () => {
  const { model, bone } = load();
  const b = bone('right_arm');
  b.rotation = [10, 20, -30];
  const pose = { ...restPose(), rotation: [200, 40, -170], position: [1, 2, 3] };
  applyPose(model, { right_arm: pose });
  const back = readPose(b, { ...pose, rotation: [195, 42, -168] });
  near(back.rotation, pose.rotation);
  near(back.position, pose.position);
});

test('後から動かしたボーンが、前のポーズを変えない', () => {
  const a = A.newAnimation('x');
  A.addPoseKey(a, 0, {}, 'linear', 'root');
  assert.deepEqual(A.keyTimes(a), [0]);
  A.addPoseKey(a, 1, { arm: { ...restPose(), rotation: [90, 0, 0] } }, 'linear', 'root');
  assert.deepEqual(A.samplePose(a, 0).arm.rotation, [0, 0, 0]);
  assert.deepEqual(A.samplePose(a, 0.5).arm.rotation, [45, 0, 0]);
  A.moveKeys(a, null, 1, 0.5);
  assert.deepEqual(A.keyTimes(a), [0, 0.5]);
  A.deleteKeys(a, null, 0.5);
  A.deleteKeys(a, null, 0);
  assert.deepEqual(a.tracks, {});
});

test('GeckoLib JSON: 符号・時刻順・往復', () => {
  const a = { ...A.newAnimation('walk'), length: 2, extra: { sound_effects: { '0.0': { effect: 'step' } } } };
  const pose = { arm: { rotation: [10, 20, 30], position: [1, 2, 3], scale: [1, 1, 1] } };
  A.addPoseKey(a, 0.5, pose, 'linear', 'arm');
  A.addPoseKey(a, 1, pose, 'easeInOutSine', 'arm');
  A.addPoseKey(a, 0, pose, 'linear', 'arm');
  const text = JSON.stringify(A.toGecko([a]));
  const { arm } = JSON.parse(text).animations.walk.bones;
  assert.deepEqual(Object.keys(arm.rotation), ['0.0', '0.5', '1.0']);
  assert.deepEqual(arm.rotation['1.0'], { vector: [-10, -20, 30], easing: 'easeInOutSine' });
  assert.deepEqual(arm.position['0.0'].vector, [-1, 2, 3]);
  assert.deepEqual(A.fromGecko(JSON.parse(text)), { anims: [a], warnings: [] });
});

test('GeckoLib JSON: 省略形を読み、扱えない値は警告する', () => {
  const { anims, warnings } = A.fromGecko({ animations: { a: { bones: {
    b1: { rotation: [1, 2, 3], scale: 2, position: { vector: [1, 0, 0] } },
    b2: { rotation: { '0.0': { post: [0, 0, 5], lerp_mode: 'catmullrom' }, 1: { pre: { vector: [0, 0, 1] }, post: { vector: [0, 0, 2] } } } },
    b3: { rotation: ['math.sin(q.anim_time)', 0, 0] },
  } } } });
  assert.deepEqual(anims[0].tracks.b1.scale[0].v, [2, 2, 2]);
  assert.deepEqual(anims[0].tracks.b2.rotation.map((k) => k.t), [0, 0.999, 1]);
  assert.equal(anims[0].tracks.b3, undefined);
  assert.equal(warnings.length, 2);
});

test('自動対応は同名を優先し、書き方の違いも拾うが、曖昧なら対応させない', () => {
  assert.deepEqual(
    A.autoMap(['head', 'arm_right', 'LLeg', 'Rarm', 'tail'], ['RightArm', 'head', 'Head', 'left_leg', 'hand']),
    { head: 'head', arm_right: 'RightArm', LLeg: 'left_leg' },
  );
  assert.deepEqual(A.autoMap(['Tail'], ['tail', 'TAIL']), {});
});

test('リターゲット: 強さ・補正・移動倍率を掛け、対応の無いボーンは移さず、元は変えない', () => {
  const src = A.newAnimation('a');
  src.tracks = {
    arm: { rotation: [{ t: 0, v: [10, 20, 30], ease: 'linear' }], position: [{ t: 0, v: [2, 0, 4], ease: 'linear' }], scale: [{ t: 0, v: [3, 1, 1], ease: 'linear' }] },
    hat: { position: [{ t: 0, v: [1, 1, 1], ease: 'linear' }] },
    tail: { rotation: [{ t: 0, v: [1, 1, 1], ease: 'linear' }] },
  };
  const before = structuredClone(src);
  const [out] = A.retarget([src], { map: { arm: 'RightArm', hat: 'Hat' }, scale: 2, adjust: { RightArm: { strength: 0.5, offset: [0, 0, 5] }, Hat: { strength: 1, offset: [9, 0, 0] } } });
  assert.deepEqual(Object.keys(out.tracks), ['RightArm', 'Hat']);
  const { rotation, position, scale } = out.tracks.RightArm;
  assert.deepEqual([rotation[0].v, position[0].v, scale[0].v], [[5, 10, 20], [2, 0, 4], [2, 1, 1]]);
  assert.deepEqual(out.tracks.Hat.rotation[0].v, [9, 0, 0]);
  assert.deepEqual(src, before);
});

test('検証: 無いボーン・重複・範囲外', () => {
  const { model } = load();
  const a = A.newAnimation('a');
  A.addPoseKey(a, 3, { ghost: { ...restPose(), rotation: [1, 0, 0] } }, 'linear', 'root');
  const r = A.validate([a, a], [...model.bones, model.bones[0]]);
  assert.equal(r.errors.length, 2);
  assert.ok(r.warnings.some((w) => w.includes('ghost')) && r.warnings.some((w) => w.includes('後ろ')));
});

test('左右の対応は名前、無ければ鏡の位置で決まる', () => {
  const { model } = load();
  assert.equal(A.mirrorMap(model.bones, 1).right_hand, 'left_hand');
  assert.equal(A.mirrorMap(model.bones, 1).chest, 'chest');
  model.bones.forEach((b, i) => (b.name = `bone${i}`));
  const map = A.mirrorMap(model.bones, 0.6);
  const [r, l] = [5, 0].map((x) => model.bones.find((b) => b.origin[1] === 23 && Math.sign(b.origin[0]) === (x ? 1 : -1)));
  assert.equal(map[r.name], l.name);
});

test('検証: 版によって動きが変わる easeInQuint を警告する', () => {
  const a = { ...A.newAnimation('a'), tracks: { x: { rotation: [{ t: 0, v: [0, 0, 0], ease: 'linear' }, { t: 1, v: [9, 0, 0], ease: 'easeInQuint' }] } } };
  assert.match(A.validate([a], [{ name: 'x' }]).warnings.join(), /easeInQuint/);
  a.tracks.x.rotation[1].ease = 'easeInQuart';
  assert.deepEqual(A.validate([a], [{ name: 'x' }]).warnings, []);
});
