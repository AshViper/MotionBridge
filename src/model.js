import * as THREE from 'three';

const { degToRad, radToDeg } = THREE.MathUtils;

/** .bbmodel(4.x / 5.x)を、親が必ず先に並ぶボーン配列へ変換する。 */
export function parseBBModel(json) {
  if (!Array.isArray(json?.outliner) || !Array.isArray(json?.elements))
    throw new Error('.bbmodelとして読めません(outliner / elements がありません)');

  // 5.x はボーンの中身が groups に、4.x は outliner に直接入っている
  const groups = new Map((json.groups ?? []).map((g) => [g.uuid, g]));
  const elements = new Map(json.elements.map((e) => [e.uuid, e]));
  const bones = [];
  const looseCubes = [];
  let skipped = 0;

  const walk = (nodes, parent) => {
    for (const node of nodes) {
      if (typeof node === 'string') {
        const el = elements.get(node);
        if (!el || el.visibility === false) continue;
        if ((el.type ?? 'cube') !== 'cube') skipped++;
        else (parent ? parent.cubes : looseCubes).push(el);
        continue;
      }
      const g = { ...groups.get(node.uuid), ...node };
      const bone = {
        name: String(g.name),
        parent,
        origin: g.origin ?? [0, 0, 0],
        rotation: g.rotation ?? [0, 0, 0],
        cubes: [],
        children: [],
      };
      parent?.children.push(bone);
      bones.push(bone);
      walk(g.children ?? [], bone);
    }
  };
  walk(json.outliner, null);
  if (!bones.length) throw new Error('このモデルにはボーン(グループ)がありません');

  const res = json.resolution ?? { width: 16, height: 16 };
  const textures = (json.textures ?? []).map((t) => ({
    uuid: t.uuid,
    // 外部URLは読まない(ファイルの中身から通信を発生させない)
    source: /^data:image\//.test(t.source ?? '') ? t.source : null,
    width: t.uv_width || res.width,
    height: t.uv_height || res.height,
  }));
  return { name: json.name || 'model', bones, looseCubes, textures, skipped };
}

// 各面の4隅を外から見て 左上, 右上, 右下, 左下 の順に [x,y,z] の from(0)/to(1) で表す
const FACES = {
  north: [[1, 1, 0], [0, 1, 0], [0, 0, 0], [1, 0, 0]],
  south: [[0, 1, 1], [1, 1, 1], [1, 0, 1], [0, 0, 1]],
  east: [[1, 1, 1], [1, 1, 0], [1, 0, 0], [1, 0, 1]],
  west: [[0, 1, 0], [0, 1, 1], [0, 0, 1], [0, 0, 0]],
  up: [[0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1]],
  down: [[0, 0, 1], [1, 0, 1], [1, 0, 0], [0, 0, 0]],
};

function cubeGeometries(cubes, pivot, textures) {
  const byTexture = new Map();
  const p = new THREE.Vector3();
  const euler = new THREE.Euler();
  for (const cube of cubes) {
    const inflate = cube.inflate ?? 0;
    const ends = [cube.from.map((v) => v - inflate), cube.to.map((v) => v + inflate)];
    const origin = new THREE.Vector3(...(cube.origin ?? [0, 0, 0]));
    euler.set(...(cube.rotation ?? [0, 0, 0]).map(degToRad), 'ZYX');
    for (const [side, corners] of Object.entries(FACES)) {
      const face = cube.faces?.[side];
      if (face?.texture === null) continue;
      let ti = typeof face?.texture === 'string' ? textures.findIndex((t) => t.uuid === face.texture) : face?.texture;
      if (!textures[ti]?.source || !face.uv) ti = -1;
      if (!byTexture.has(ti)) byTexture.set(ti, { pos: [], uv: [], index: [] });
      const out = byTexture.get(ti);
      const base = out.pos.length / 3;
      for (const c of corners) {
        p.set(ends[c[0]][0], ends[c[1]][1], ends[c[2]][2]).sub(origin).applyEuler(euler).add(origin);
        out.pos.push(p.x - pivot[0], p.y - pivot[1], p.z - pivot[2]);
      }
      const [u0, v0, u1, v1] = face?.uv ?? [0, 0, 0, 0];
      let uv = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
      const turns = ((face?.rotation ?? 0) / 90) % 4;
      uv = uv.map((_, i) => uv[(i + 4 - turns) % 4]);
      const { width, height } = textures[ti] ?? { width: 1, height: 1 };
      for (const [u, v] of uv) out.uv.push(u / width, 1 - v / height);
      out.index.push(base, base + 3, base + 2, base, base + 2, base + 1);
    }
  }
  return [...byTexture].map(([ti, d]) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(d.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(d.uv, 2));
    g.setIndex(d.index);
    g.computeVertexNormals();
    return [ti, g];
  });
}

/** ボーン階層を Three.js のオブジェクトにする。bone.obj に対応する Object3D が入る。 */
export function buildRig(model, makeMaterial = () => new THREE.MeshLambertMaterial()) {
  const root = new THREE.Group();
  const addMeshes = (target, cubes, pivot, bone) => {
    for (const [ti, geo] of cubeGeometries(cubes, pivot, model.textures)) {
      const mesh = new THREE.Mesh(geo, makeMaterial(ti));
      mesh.userData.bone = bone;
      target.add(mesh);
    }
  };
  addMeshes(root, model.looseCubes, [0, 0, 0], null);
  for (const bone of model.bones) {
    bone.obj = new THREE.Object3D();
    const from = bone.parent?.origin ?? [0, 0, 0];
    bone.base = bone.origin.map((v, i) => v - from[i]);
    addMeshes(bone.obj, bone.cubes, bone.origin, bone);
    (bone.parent?.obj ?? root).add(bone.obj);
  }
  applyPose(model, {});
  root.updateMatrixWorld(true);
  return root;
}

export const restPose = () => ({ rotation: [0, 0, 0], position: [0, 0, 0], scale: [1, 1, 1] });

export const applyRotation = (bone, rotation) =>
  bone.obj.rotation.set(...rotation.map((v, i) => degToRad(v + bone.rotation[i])), 'ZYX');

/** GeckoLib と同じく、初期角度へアニメーション角度を軸ごとに足す。 */
export function applyPose(model, pose) {
  for (const b of model.bones) {
    const p = pose[b.name] ?? restPose();
    applyRotation(b, p.rotation);
    b.obj.position.set(...p.position.map((v, i) => v + b.base[i]));
    b.obj.scale.set(...p.scale);
  }
}

/** bone.limits([[最小, 最大] | null] を X, Y, Z の順)の範囲へ角度を収める。 */
export const clampRotation = (bone, rotation) =>
  rotation.map((v, i) => {
    const range = bone.limits?.[i];
    return range ? Math.min(range[1], Math.max(range[0], v)) : v;
  });

/** 向きを、初期角度 rest からの角度で表す。制限に収まり、前の値 prev に最も近い表し方を選ぶ。 */
export function nearestRotation(rest, quaternion, prev, limits) {
  const e = new THREE.Euler().setFromQuaternion(quaternion, 'ZYX');
  const [x, y, z] = [e.x, e.y, e.z].map(radToDeg);
  const candidates = [[x, y, z], [x + 180, 180 - y, z + 180]].map((c) => {
    const rotation = c.map((v, i) => {
      const d = v - rest[i];
      const near = (ref) => d + 360 * Math.round((ref - d) / 360);
      const range = limits?.[i];
      const r = near(prev[i]);
      return range && (r < range[0] || r > range[1]) ? near((range[0] + range[1]) / 2) : r;
    });
    const clamped = clampRotation({ limits }, rotation);
    const sum = (f) => rotation.reduce((s, v, i) => s + f(v, i) ** 2, 0);
    // 制限からはみ出す量を優先して小さくする
    return { rotation: clamped, cost: sum((v, i) => v - clamped[i]) * 1e4 + sum((v, i) => v - prev[i]) };
  });
  return (candidates[0].cost <= candidates[1].cost ? candidates[0] : candidates[1]).rotation.map(round);
}

/** Object3D の現在の向き・位置をポーズの値へ戻す。 */
export const readPose = (bone, prev = restPose()) => ({
  rotation: nearestRotation(bone.rotation, bone.obj.quaternion, prev.rotation, bone.limits),
  position: bone.obj.position.toArray().map((v, i) => round(v - bone.base[i])),
  scale: [...prev.scale],
});

const round = (v) => Math.round(v * 1000) / 1000 || 0;
