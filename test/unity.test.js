import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseUnityAnim, sampleCurve } from '../src/unity-anim.js';
import { loadMotion } from '../src/motion.js';
import { humanoidMap } from '../src/humanoid.js';
import { parseBBModel, buildRig, applyPose } from '../src/model.js';
import { retarget, samplePose } from '../src/anim.js';

const vector = (v) => (Array.isArray(v) ? `{${['x', 'y', 'z', 'w'].slice(0, v.length).map((k, i) => `${k}: ${v[i]}`).join(', ')}}` : v);
// 新旧の書き方の差(曲線の先頭が serializedVersion か curve か)を newer で切り替える
const curve = ({ path = '', attribute, keys }, newer) => `${newer ? '  - serializedVersion: 2\n    curve:' : '  - curve:'}
      serializedVersion: 2
      m_Curve:
${keys.map(([t, v]) => `      - serializedVersion: 3\n        time: ${t}\n        value: ${vector(v)}\n        inSlope: ${vector(Array.isArray(v) ? v.map(() => 0) : 0)}\n        outSlope: ${vector(Array.isArray(v) ? v.map(() => 0) : 0)}\n        tangentMode: 0`).join('\n')}
      m_PreInfinity: 2
${attribute ? `    attribute: ${attribute}\n` : ''}    path: ${path}`;
const file = (sections, newer) => `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!74 &7400000
AnimationClip:
  m_Name: clip
${['Rotation', 'CompressedRotation', 'Euler', 'Position', 'Scale', 'Float'].map((k) => `  m_${k}Curves:${sections[k] ? `\n${sections[k].map((c) => curve(c, newer)).join('\n')}` : ' []'}`).join('\n')}
  m_SampleRate: 60
  m_EditorCurves:
  - curve:
      m_Curve:
      - time: 99
        value: 1
    attribute: ignored
`;
const bytes = (s) => new TextEncoder().encode(s);

const convert = (motion) => {
  const model = parseBBModel(JSON.parse(readFileSync(new URL('../public/sample.bbmodel', import.meta.url))));
  const rig = buildRig(model);
  const map = humanoidMap(motion.bones, motion.roles, model.bones, 0.6);
  const scale = motion.scaleFor(model, map, 31);
  const same = Object.fromEntries(model.bones.map((b) => [b.name, b.name]));
  const [anim] = retarget(motion.convert(model, map, 0.6, true, scale), { map: same, scale, adjust: {} });
  const direction = (a, b, t) => {
    applyPose(model, samplePose(anim, t));
    rig.updateMatrixWorld(true);
    const at = (n) => model.bones.find((x) => x.name === n).obj.getWorldPosition(new THREE.Vector3());
    return at(b).sub(at(a)).normalize();
  };
  return { anim, direction };
};
const points = (v, want, label) => assert.ok(v.dot(new THREE.Vector3(...want).normalize()) > 0.999, `${label}: ${v.toArray().map((n) => n.toFixed(2))}`);

test('.anim: 新旧どちらの書き方でも曲線を読み、編集用の重複や折り返した path を正しく扱う', () => {
  const sections = { Float: [{ attribute: 'RootT.x', keys: [[0, 0], [2, 1]] }], Rotation: [{ path: 'Root/Left\n      Arm', keys: [[0, [0, 0, 0, 1]], [1, [0, 0, 0, 1]]] }] };
  for (const newer of [false, true]) {
    const a = parseUnityAnim(file(sections, newer));
    assert.deepEqual([a.name, a.length, a.curves.length, a.curves[0].path, a.curves[1].attribute], ['clip', 2, 2, 'Root/Left Arm', 'RootT.x']);
    assert.equal(sampleCurve(a.curves[1].keys, 1)[0], 0.5);
    assert.ok(sampleCurve(a.curves[1].keys, 0.5)[0] < 0.2); // 傾き0どうしなので滑らかに出る
  }
  assert.throws(() => parseUnityAnim('\0\0binary'), /Force Text/);
  assert.throws(() => parseUnityAnim(file({})), /曲線が入っていません/);
});

const TPOSE = Object.fromEntries(['Left', 'Right'].flatMap((s) => [
  [`${s} Upper Leg Front-Back`, 0.6], [`${s} Lower Leg Stretch`, 1], [`${s} Arm Down-Up`, 0.4], [`${s} Arm Front-Back`, 0.3], [`${s} Forearm Stretch`, 1],
]));
const humanoid = async (...poses) => {
  const names = [...new Set(poses.flatMap(Object.keys))];
  const Float = names.map((attribute) => ({ attribute, keys: poses.map((p, i) => [i, p[attribute] ?? 0]) }));
  Float.push({ attribute: 'RootQ.w', keys: [[0, 1], [poses.length - 1, 1]] });
  return convert(await loadMotion('h.anim', bytes(file({ Float }, true))));
};

test('Humanoid の .anim: 筋肉の値がT字姿勢になり、曲げる向きも合う', async () => {
  const { direction } = await humanoid(TPOSE, {
    ...TPOSE,
    'Left Arm Down-Up': -0.6, // 下げる
    'Right Forearm Stretch': 1 - 90 / 80, // 肘を90度曲げる
    'Left Lower Leg Stretch': 1 - 90 / 80, // 膝を90度曲げる
    'Right Upper Leg Front-Back': 0.6 - 60 / 50 + 0.0, // 脚を前へ上げる
  });
  points(direction('left_arm', 'left_forearm', 0), [-1, 0, 0], '左腕');
  points(direction('right_forearm', 'right_hand', 0), [1, 0, 0], '右前腕');
  points(direction('right_leg', 'right_shin', 0), [0, -1, 0], '右脚');
  points(direction('left_shin', 'left_foot', 0), [0, -1, 0], '左すね');

  const arm = direction('left_arm', 'left_forearm', 1);
  assert.ok(arm.y < -0.5, `腕が下がる: ${arm.toArray()}`);
  const forearm = direction('right_forearm', 'right_hand', 1);
  points(forearm, [0, 0, -1], '右前腕は前(-Z)へ');
  points(direction('left_shin', 'left_foot', 1), [0, 0, 1], '左すねは後ろへ');
  const leg = direction('right_leg', 'right_shin', 1);
  assert.ok(leg.z < -0.5, `脚が前へ上がる: ${leg.toArray()}`);
});

test('Generic の .anim: 骨格が無ければ最初のコマを初期姿勢とし、そこからの動きを移す', async () => {
  const half = Math.SQRT1_2;
  const still = (path) => ({ path, keys: [[0, [0, 0, 0, 1]], [1, [0, 0, 0, 1]]] });
  const Rotation = ['Hips', 'Hips/Spine', 'Hips/Spine/Head', 'Hips/LeftUpperLeg/LeftLowerLeg', 'Hips/RightUpperLeg'].map(still);
  // Unity で X まわり +90度 = 下を向いた脚が後ろへ
  Rotation.push({ path: 'Hips/LeftUpperLeg', keys: [[0, [0, 0, 0, 1]], [1, [half, 0, 0, half]]] });
  const motion = await loadMotion('g.anim', bytes(file({ Rotation })));
  assert.equal(motion.needsSkeleton, true);
  const { direction } = convert(motion);
  points(direction('left_leg', 'left_shin', 0), [0, -1, 0], '最初は初期姿勢');
  points(direction('left_leg', 'left_shin', 1), [0, 0, 1], '後ろへ90度');
  points(direction('right_leg', 'right_shin', 1), [0, -1, 0], '反対の脚は動かない');
});
