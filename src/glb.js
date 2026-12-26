import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const JSON_CHUNK = 0x4e4f534a;

function readGlb(buffer) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) throw new Error('GLBとして読めません');
  if (view.getUint32(4, true) !== 2 || view.getUint32(16, true) !== JSON_CHUNK) throw new Error('対応していない版のGLBです(glTF 2.0 だけ読めます)');
  const end = 20 + view.getUint32(12, true);
  return { json: JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, end - 20))), rest: new Uint8Array(buffer, end) };
}

function writeGlb(json, rest) {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const size = Math.ceil(text.length / 4) * 4;
  const out = new Uint8Array(20 + size + rest.length).fill(0x20);
  const view = new DataView(out.buffer);
  [0x46546c67, 2, out.length, size, JSON_CHUNK].forEach((v, i) => view.setUint32(i * 4, v, true));
  out.set(text, 20);
  out.set(rest, 20 + size);
  return out.buffer;
}

/** GLB から骨格と動きだけを読む。binds は骨ごとの正しい初期姿勢(スキンが無ければ空)。 */
export async function loadGlb(buffer) {
  const { json, rest } = readGlb(buffer);
  if (json.extensionsRequired?.some((e) => /meshopt/.test(e))) throw new Error('meshopt で圧縮されたGLBは読めません。圧縮せずに書き出してください');
  const drawn = new Set();
  const moved = new Set((json.animations ?? []).flatMap((a) => a.channels.map((c) => c.target.node)));
  // 見た目は使わない。画像の取得や圧縮メッシュの解凍が起きないように外す
  json.nodes?.forEach((n, i) => {
    if (n.mesh !== undefined) drawn.add(i);
    delete n.mesh;
    delete n.extensions;
  });
  for (const key of ['meshes', 'materials', 'textures', 'images', 'extensions', 'extensionsUsed', 'extensionsRequired']) delete json[key];
  for (const a of json.animations ?? []) a.channels = a.channels.filter((c) => c.target.path !== 'weights');

  // GLB の外に置かれたデータを取りに行かせない
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => (/^(data|blob):/.test(url) ? url : 'data:,'));
  const { scene, animations, parser } = await new GLTFLoader(manager).parseAsync(writeGlb(json, rest), '');
  const binds = new Map();
  scene.updateMatrixWorld(true);
  if (json.skins?.length) {
    for (const { bones, boneInverses } of await parser.getDependencies('skin')) {
      // 初期姿勢の基準は書き出し側で違うため、一番上の骨に合わせる
      const top = bones.findIndex((b) => !bones.includes(b.parent));
      const base = bones[top].matrixWorld.clone().multiply(boneInverses[top]);
      bones.forEach((b, i) => binds.has(b) || binds.set(b, base.clone().multiply(boneInverses[i].clone().invert())));
    }
  } else {
    // Blockbench などの、骨を使わずに部品ごと動かすGLB
    scene.traverse((n) => {
      const i = parser.associations.get(n)?.nodes;
      if (i !== undefined && (!drawn.has(i) || moved.has(i))) n.isBone = true;
    });
  }
  return { root: scene, animations, binds };
}
