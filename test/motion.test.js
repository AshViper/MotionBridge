import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { BVHLoader } from 'three/addons/loaders/BVHLoader.js';
import { loadMotion, simplify } from '../src/motion.js';
import { humanoidMap, humanoidRoles } from '../src/humanoid.js';
import { parseBBModel, buildRig, applyPose } from '../src/model.js';
import { retarget, samplePose } from '../src/anim.js';

// 両腕を横へ広げ +Z を向いた人型(Blockbench とは正面が逆で、腕の初期姿勢も違う)
const joint = (name, offset, ...children) => ({ name, offset, children });
const side = (s, S) => [
  joint(`${S}Arm`, [18 * s, 25, 0], joint(`${S}ForeArm`, [26 * s, 0, 0], joint(`${S}Hand`, [25 * s, 0, 0]))),
  joint(`${S}UpLeg`, [9 * s, -5, 0], joint(`${S}Leg`, [0, -43, 0], joint(`${S}Foot`, [0, -42, 0]))),
];
const [lArm, lLeg] = side(1, 'Left');
const [rArm, rLeg] = side(-1, 'Right');
const skeleton = joint('Hips', [0, 0, 0], joint('Spine', [0, 15, 0], joint('Head', [0, 45, 0]), lArm, rArm), lLeg, rLeg);

function bvh(frames) {
  const order = [];
  const block = (j, pad, isRoot) => {
    order.push(j.name);
    const channels = `CHANNELS ${isRoot ? '6 Xposition Yposition Zposition' : '3'} Zrotation Xrotation Yrotation`;
    const inner = j.children.length ? j.children.map((c) => block(c, `${pad}  `)).join('\n') : `${pad}  End Site\n${pad}  {\n${pad}    OFFSET 0 -5 0\n${pad}  }`;
    return `${pad}${isRoot ? 'ROOT' : 'JOINT'} ${j.name}\n${pad}{\n${pad}  OFFSET ${j.offset.join(' ')}\n${pad}  ${channels}\n${inner}\n${pad}}`;
  };
  const hierarchy = block(skeleton, '', true);
  const rows = frames.map(({ hips, ...rot }) => [...hips, ...order.flatMap((n) => rot[n] ?? [0, 0, 0])].join(' '));
  return `HIERARCHY\n${hierarchy}\nMOTION\nFrames: ${frames.length}\nFrame Time: 0.5\n${rows.join('\n')}\n`;
}

const frames = [
  { hips: [0, 95, 0] },
  // 片腕を下ろし、もう片腕は肘を曲げ、体を横へ向けて膝を曲げる
  { hips: [30, 80, 10], Hips: [0, 0, 50], LeftArm: [-70, 0, 0], RightForeArm: [0, 0, 80], RightUpLeg: [0, -60, 0], RightLeg: [0, 90, 0], Spine: [0, 20, 0] },
  { hips: [60, 95, 20] },
];

const setup = async (inPlace) => {
  const text = bvh(frames);
  const motion = await loadMotion('walk.bvh', new TextEncoder().encode(text));
  const model = parseBBModel(JSON.parse(readFileSync(new URL('../public/sample.bbmodel', import.meta.url))));
  const rig = buildRig(model);
  const map = humanoidMap(motion.bones, motion.roles, model.bones, 0.6);
  const scale = motion.scaleFor(model, map, 31);
  const same = Object.fromEntries(model.bones.map((b) => [b.name, b.name]));
  const [anim] = retarget(motion.convert(model, map, 0.6, inPlace, scale), { map: same, scale, adjust: {} });
  return { text, motion, model, rig, map, scale, anim };
};

test('BVH: 初期姿勢と正面の向きが違っても、手足の向きが元と一致する', async () => {
  const { text, model, rig, map, anim } = await setup(true);
  assert.equal(map.LeftUpLeg, 'left_leg');
  assert.equal(map.LeftLeg, 'left_shin');
  assert.equal(anim.name, 'walk');
  assert.equal(anim.length, 1);

  const { skeleton: s, clip } = new BVHLoader().parse(text);
  const world = new THREE.Group().add(s.bones[0]);
  world.rotation.y = Math.PI;
  const mixer = new THREE.AnimationMixer(s.bones[0]);
  mixer.clipAction(clip).play();
  const at = (n) => n.getWorldPosition(new THREE.Vector3());
  for (const t of [0, 0.25, 0.5, 0.75]) {
    mixer.setTime(t);
    world.updateMatrixWorld(true);
    applyPose(model, samplePose(anim, t));
    rig.updateMatrixWorld(true);
    for (const S of ['Left', 'Right'])
      for (const [a, b] of [['Arm', 'ForeArm'], ['ForeArm', 'Hand'], ['UpLeg', 'Leg'], ['Leg', 'Foot']]) {
        const find = (n) => (n === null ? null : model.bones.find((x) => x.name === map[S + n]).obj);
        const got = at(find(b)).sub(at(find(a)));
        const want = at(world.getObjectByName(S + b)).sub(at(world.getObjectByName(S + a)));
        const degrees = THREE.MathUtils.radToDeg(got.angleTo(want));
        assert.ok(degrees < 2, `${S}${a} ${t}秒: ${degrees}度ずれ`);
      }
  }
});

test('BVH: 移動は最上位ボーンに入り、脚の長さの比で縮み、その場再生では前後左右が消える', async () => {
  const { scale, anim } = await setup(false);
  const last = anim.tracks.root.position.at(-1).v;
  // +60(元の左)は、正面を揃えた後の -X
  assert.ok(Math.abs(last[0] + 60 * scale) < 0.1 && Math.abs(last[2] + 20 * scale) < 0.1, String(last));
  assert.ok(Math.abs(scale - 12 / 90) < 0.01, String(scale));
  for (const k of (await setup(true)).anim.tracks.root.position) assert.ok(k.v[0] === 0 && k.v[2] === 0);
});

test('BVH: 足の高さの動きが、縮めた大きさで残る', async () => {
  const { model, rig, anim } = await setup(true);
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    applyPose(model, samplePose(anim, t));
    rig.updateMatrixWorld(true);
    const low = Math.min(...model.bones.filter((b) => /foot/.test(b.name)).map((b) => new THREE.Box3().setFromObject(b.obj, true).min.y));
    // 元の足の高さの動き(腰が95→80→95で脚は伸びたまま)がそのまま縮んで残る
    const source = t <= 0.5 ? 2 - 4 * t : 4 * t - 2;
    assert.ok(Math.abs(low - source) < 0.25, `${t}秒: ${low} / ${source}`);
  }
});

test('取り込む範囲を変えられる。モーションでないファイルは断る', async () => {
  const { motion, model, map } = await setup(true);
  Object.assign(motion.clips[0], { start: 0.5, end: 0.75 });
  const [anim] = motion.convert(model, map, 0.6, true, 0.13);
  assert.equal(anim.length, 0.25);
  assert.ok(Math.abs(anim.tracks.right_shin.rotation[0].v[0]) > 45);
  await assert.rejects(() => loadMotion('x.bvh', new TextEncoder().encode('hello')));
});

test('人型の部位名: 主な命名規則を読み分ける', () => {
  const roles = (names) => humanoidRoles(names.map((name) => ({ name })));
  const mixamo = roles(['mixamorigHips', 'mixamorigSpine', 'mixamorigSpine1', 'mixamorigSpine2', 'mixamorigHeadTop_End', 'mixamorigHead', 'mixamorigLeftShoulder', 'mixamorigLeftArm', 'mixamorigLeftForeArm', 'mixamorigLeftHandIndex1', 'mixamorigLeftHand', 'mixamorigLeftUpLeg', 'mixamorigLeftLeg']);
  assert.deepEqual([mixamo.UpperChest, mixamo.Head, mixamo.LeftUpperArm, mixamo.LeftHand, mixamo.LeftUpperLeg, mixamo.LeftLowerLeg], ['mixamorigSpine2', 'mixamorigHead', 'mixamorigLeftArm', 'mixamorigLeftHand', 'mixamorigLeftUpLeg', 'mixamorigLeftLeg']);
  const unreal = roles(['pelvis', 'spine_01', 'upperarm_r', 'lowerarm_r', 'thigh_r', 'calf_r', 'ball_r']);
  assert.deepEqual([unreal.Hips, unreal.RightUpperArm, unreal.RightLowerLeg, unreal.RightToes], ['pelvis', 'upperarm_r', 'calf_r', 'ball_r']);
  const joints = roles(['LeftHip', 'LeftKnee', 'LeftAnkle', 'LeftShoulder', 'LeftElbow', 'LeftWrist']);
  assert.deepEqual(joints, { LeftFoot: 'LeftAnkle', LeftHand: 'LeftWrist', LeftLowerArm: 'LeftElbow', LeftLowerLeg: 'LeftKnee', LeftUpperLeg: 'LeftHip', LeftUpperArm: 'LeftShoulder' });
});

test('間引き: 直線上のキーだけを省く', () => {
  const keys = [0, 1, 2, 3, 2].map((v, t) => ({ t, v: [v, 0, 0] }));
  assert.deepEqual(simplify(keys, 0.1).map((k) => k.t), [0, 3, 4]);
});
