import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { loadMotion } from '../src/motion.js';
import { humanoidMap } from '../src/humanoid.js';
import { parseBBModel, buildRig, applyPose } from '../src/model.js';
import { retarget, samplePose } from '../src/anim.js';

// 名前, 親の番号, 親からの位置。腕はT字、正面は+Z
const joints = [
  ['Hips', -1, [0, 0.95, 0]], ['Spine', 0, [0, 0.15, 0]], ['Head', 1, [0, 0.45, 0]],
  ...[['Left', 1], ['Right', -1]].flatMap(([S, s], i) => [
    [`${S}UpLeg`, 0, [0.09 * s, -0.05, 0]], [`${S}Leg`, 3 + i * 6, [0, -0.43, 0]], [`${S}Foot`, 4 + i * 6, [0, -0.42, 0]],
    [`${S}Arm`, 1, [0.18 * s, 0.25, 0]], [`${S}ForeArm`, 6 + i * 6, [0.26 * s, 0, 0]], [`${S}Hand`, 7 + i * 6, [0.25 * s, 0, 0]],
  ]),
];
const half = Math.SQRT1_2;

function glb({ skin, change = () => {} }) {
  const at = [];
  for (const [, p, o] of joints) at.push(p < 0 ? o : o.map((v, i) => v + at[p][i]));
  const floats = [0, 1, 0, 0, 0, 1, half, 0, 0, half, ...at.flatMap((p) => new THREE.Matrix4().makeTranslation(...p.map((v) => -v)).elements)];
  const bin = Buffer.from(new Float32Array(floats).buffer);
  const view = (byteOffset, byteLength) => ({ buffer: 0, byteOffset, byteLength });
  const n = joints.length;
  const json = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_draco_mesh_compression'],
    extensionsRequired: ['KHR_draco_mesh_compression'],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [view(0, 8), view(8, 32), view(40, n * 64)],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: 1, componentType: 5126, count: 2, type: 'VEC4' },
      { bufferView: 2, componentType: 5126, count: n, type: 'MAT4' },
    ],
    images: [{ uri: 'https://example.invalid/skin.png' }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: {}, material: 0, extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: {} } } }] }],
    nodes: [
      ...joints.map(([name, , translation], i) => {
        const children = joints.flatMap(([, p], c) => (p === i ? [c] : []));
        return { name, translation, ...(children.length && { children }) };
      }),
      { name: 'body', mesh: 0, ...(skin && { skin: 0 }) },
    ],
    scenes: [{ nodes: [0, n] }],
    scene: 0,
    animations: [{ name: 'kick', samplers: [{ input: 0, output: 1 }], channels: [{ sampler: 0, target: { node: 3, path: 'rotation' } }] }],
    ...(skin && { skins: [{ joints: joints.map((_, i) => i), inverseBindMatrices: 2 }] }),
  };
  change(json);
  const text = Buffer.from(JSON.stringify(json));
  const pad = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const u32 = (...v) => Buffer.from(new Uint32Array(v).buffer);
  const all = Buffer.concat([u32(0x46546c67, 2, 28 + pad.length + bin.length, pad.length, 0x4e4f534a), pad, u32(bin.length, 0x004e4942), bin]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.length);
}

async function convert(buffer) {
  const motion = await loadMotion('move.glb', buffer);
  const model = parseBBModel(JSON.parse(readFileSync(new URL('../public/sample.bbmodel', import.meta.url))));
  const rig = buildRig(model);
  const map = humanoidMap(motion.bones, motion.roles, model.bones, 0.6);
  const scale = motion.scaleFor(model, map, 31);
  const same = Object.fromEntries(model.bones.map((b) => [b.name, b.name]));
  const [anim] = retarget(motion.convert(model, map, 0.6, true, scale), { map: same, scale, adjust: {} });
  return (a, b, t, want) => {
    applyPose(model, samplePose(anim, t));
    rig.updateMatrixWorld(true);
    const at = (n) => model.bones.find((x) => x.name === n).obj.getWorldPosition(new THREE.Vector3());
    const v = at(b).sub(at(a)).normalize();
    assert.ok(v.dot(new THREE.Vector3(...want)) > 0.999, `${a} ${t}秒: ${v.toArray().map((x) => x.toFixed(2))}`);
  };
}

test('GLB: 見た目を読まずに動きを移す。保存時のポーズが崩れていても、スキンの初期姿勢を使う', async () => {
  // 左脚を曲げた状態で保存されたGLB
  const points = await convert(glb({ skin: true, change: (j) => { j.nodes[3].rotation = [-half, 0, 0, half]; } }));
  points('left_leg', 'left_shin', 0, [0, -1, 0]);
  points('left_leg', 'left_shin', 1, [0, 0, 1]); // +Z が正面の元で後ろ = Blockbench の +Z
  points('right_leg', 'right_shin', 1, [0, -1, 0]);
  points('right_arm', 'right_forearm', 1, [1, 0, 0]);
});

test('GLB: スキンの無い、部品ごと動かすファイルも読む', async () => {
  const points = await convert(glb({ skin: false }));
  points('left_leg', 'left_shin', 1, [0, 0, 1]);
  points('right_leg', 'right_shin', 1, [0, -1, 0]);
});

test('GLB: 読めないファイルは理由を付けて断る', async () => {
  await assert.rejects(loadMotion('x.glb', new TextEncoder().encode('hello').buffer), /GLBとして読めません/);
  await assert.rejects(loadMotion('x.glb', glb({ change: (j) => { delete j.animations; } })), /アニメーションが入っていません/);
  await assert.rejects(loadMotion('x.glb', glb({ change: (j) => { j.extensionsRequired = ['EXT_meshopt_compression']; } })), /meshopt/);
});
