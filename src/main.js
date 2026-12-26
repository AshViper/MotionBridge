import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { parseBBModel, buildRig, applyPose, clampRotation, readPose, restPose } from './model.js';
import { isTorso, limbChain, solveIK } from './ik.js';
import * as A from './anim.js';
import { humanoidMap } from './humanoid.js';

const $ = (id) => document.getElementById(id);
const SNAP = 0.05; // Minecraft の1tick
const snap = (t) => Math.round(Math.round(t / SNAP) * SNAP * 1e4) / 1e4;

// ---- 状態 ----
let model = null;
let rig = null;
let size = 32; // モデルの大きさ。中心線の許容幅やギズモの大きさの基準
let anims = [A.newAnimation('animation')];
let current = 0;
let time = 0;
let pose = {}; // 今見えているポーズ
let poseDirty = false; // キーに記録していない変更があるか
let unsaved = false; // 書き出していない変更があるか
let selected = null;
let selectedKey = null; // { bone: 名前 | null(全体), t }
let mode = 'ik';
let playing = false;
let retarget = null; // 移し替えの調整中だけ入る { before, base, source, bones, map, scale, adjust, motion?, inPlace }
const undoStack = [];
const redoStack = [];

const anim = () => anims[current];
const centreEps = () => size * 0.02;
const poseOf = (name) => (pose[name] ??= restPose());

const snapshot = () => structuredClone({ anims, current, time, pose, poseDirty });
function record() {
  undoStack.push(snapshot());
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
  unsaved = true;
}
function timeTravel(from, to) {
  if (!from.length || locked()) return;
  to.push(snapshot());
  ({ anims, current, time, pose, poseDirty } = from.pop());
  playing = false;
  selectedKey = null;
  unsaved = true;
  refresh();
}

function toast(text, isError = false) {
  $('toast').textContent = text;
  $('toast').classList.toggle('error', isError);
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($('toast').textContent = ''), isError || text.length > 80 ? 15000 : 4000);
}

// ---- 3D ----
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
view.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1d2024);
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 10000);
const orbit = new OrbitControls(camera, renderer.domElement);
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f98, 2.2));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(-2, 4, -3);
scene.add(sun);
const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.setSpace('local');
gizmo.setSize(0.8);
scene.add(gizmo.getHelper());
let grid = null;

const overlay = new THREE.Group();
scene.add(overlay);
const jointGeo = new THREE.SphereGeometry(1, 12, 8);
let links = null;

const fit = () => {
  const { clientWidth: w, clientHeight: h } = view;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
};
new ResizeObserver(fit).observe(view);

function setView(name) {
  const box = new THREE.Box3().setFromObject(rig ?? scene);
  const c = box.getCenter(new THREE.Vector3());
  const dir = { front: [0, 0, -1], side: [1, 0, 0], free: [0.6, 0.35, -1] }[name]; // Blockbench は -Z が正面
  orbit.target.copy(c);
  camera.position.copy(c).addScaledVector(new THREE.Vector3(...dir).normalize(), size * 2.6);
  orbit.update();
}

function showModel(next, materials) {
  if (rig) {
    rig.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    scene.remove(rig, grid);
    links.geometry.dispose();
    overlay.clear();
  }
  model = next;
  rig = buildRig(model, materials);
  scene.add(rig);
  size = Math.max(...new THREE.Box3().setFromObject(rig).getSize(new THREE.Vector3()).toArray()) || 16;
  if (!Number.isFinite(size)) size = 16;
  grid = new THREE.GridHelper(Math.ceil(size / 16) * 32, Math.ceil(size / 16) * 2, 0x6a727b, 0x343a41);
  scene.add(grid);
  camera.near = size / 100;
  camera.far = size * 50;
  camera.updateProjectionMatrix();

  for (const bone of model.bones) {
    const joint = new THREE.Mesh(jointGeo, new THREE.MeshBasicMaterial({ depthTest: false, transparent: true, opacity: 0.85 }));
    joint.renderOrder = 2;
    joint.scale.setScalar(size * 0.011);
    joint.userData = { bone, joint: true };
    bone.joint = joint;
    overlay.add(joint);
  }
  const linked = model.bones.filter((b) => b.parent);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(linked.length * 6), 3));
  links = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x8fb8d8, depthTest: false, transparent: true, opacity: 0.7 }));
  links.renderOrder = 1;
  links.frustumCulled = false;
  links.userData.bones = linked;
  overlay.add(links);
  setView('free');
}

function updateOverlay() {
  if (!model || !overlay.visible) return;
  for (const b of model.bones) b.obj.getWorldPosition(b.joint.position);
  const p = links.geometry.attributes.position;
  links.userData.bones.forEach((b, i) => {
    p.setXYZ(i * 2, ...b.parent.joint.position);
    p.setXYZ(i * 2 + 1, ...b.joint.position);
  });
  p.needsUpdate = true;
}

const clock = new THREE.Timer();
renderer.setAnimationLoop(() => {
  clock.update();
  if (playing) {
    const { length, loop } = anim();
    let t = time + clock.getDelta() * Number($('speed').value);
    if (t >= length) {
      if (loop === true) t %= length;
      else { t = length; playing = false; }
    }
    showTime(t);
    if (!playing) refresh();
  }
  updateOverlay();
  renderer.render(scene, camera);
});

// ---- ドラッグでポーズを付ける ----
const ray = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const plane = new THREE.Plane();
const hitPoint = new THREE.Vector3();
let drag = null;

function aim(e) {
  const r = renderer.domElement.getBoundingClientRect();
  pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
  ray.setFromCamera(pointer, camera);
}

// OrbitControls より先に受け取るため capture で登録する
renderer.domElement.addEventListener('pointerdown', (e) => {
  if (!model || e.button !== 0 || drag) return;
  if (gizmo.object && gizmo.axis) return void (orbit.enabled = false);
  aim(e);
  const hit = (overlay.visible && ray.intersectObjects(model.bones.map((b) => b.joint), false)[0]) || ray.intersectObject(rig)[0];
  const bone = hit?.object.userData.bone;
  if (!bone) return;
  orbit.enabled = false;
  stop();
  select(bone);
  if (mode === 'move' || retarget) return;
  const point = hit.object.userData.joint ? bone.obj.getWorldPosition(new THREE.Vector3()) : hit.point.clone();
  const whole = mode === 'ik' && isTorso(bone, centreEps());
  const chain = whole ? [] : mode === 'fk' ? [bone] : limbChain(bone, centreEps(), hit.object.userData.joint);
  plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), point);
  drag = {
    id: e.pointerId, x: e.clientX, y: e.clientY, bone, chain, whole, point, moved: false,
    local: bone.obj.worldToLocal(point.clone()),
    start: structuredClone(pose),
  };
  renderer.domElement.setPointerCapture(e.pointerId);
}, { capture: true });

renderer.domElement.addEventListener('pointermove', (e) => {
  if (e.pointerId !== drag?.id) return;
  if (!drag.moved) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3) return;
    drag.moved = true;
    record();
    poseDirty = true;
  }
  aim(e);
  if (!ray.ray.intersectPlane(plane, hitPoint)) return;
  // 毎回ドラッグ開始時のポーズから解く。行き来してもねじれが溜まらない
  pose = structuredClone(drag.start);
  applyPose(model, pose);
  if (drag.whole) {
    const d = hitPoint.clone().sub(drag.point);
    for (const b of model.bones) if (!b.parent) { b.obj.position.add(d); poseOf(b.name).position = readPose(b).position; }
  } else {
    solveIK(drag.chain, drag.bone, drag.local, hitPoint, pose);
    for (const b of drag.chain) pose[b.name] = readPose(b, poseOf(b.name));
  }
  showPose();
});
const endDrag = () => { drag = null; orbit.enabled = true; };
addEventListener('pointerup', endDrag);
addEventListener('pointercancel', endDrag);

gizmo.addEventListener('mouseDown', () => { stop(); record(); poseDirty = true; });
gizmo.addEventListener('objectChange', () => {
  const prev = poseOf(selected.name);
  const next = readPose(selected, prev);
  // 移動だけの時は、制限の外にある角度を勝手に変えない
  pose[selected.name] = mode === 'move' ? { ...prev, position: next.position } : next;
  showPose();
});

// ---- 表示の更新 ----
function showPose() {
  if (model) applyPose(model, pose);
  $('dirty').hidden = !poseDirty;
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  if (!selected) return;
  const p = pose[selected.name] ?? restPose();
  for (const input of $('numbers').querySelectorAll('input'))
    if (input !== document.activeElement) input.value = +p[input.dataset.ch][input.dataset.i].toFixed(2);
}

function showTime(t) {
  time = t;
  pose = A.samplePose(anim(), t);
  poseDirty = false;
  showPose();
  placePlayhead();
}

function placePlayhead() {
  $('time').textContent = `${time.toFixed(2)} / ${anim().length.toFixed(2)}`;
  const track = document.querySelector('.ruler .track');
  $('playhead').style.left = `${track.offsetLeft + track.offsetWidth * Math.min(1, time / anim().length)}px`;
  $('playhead').style.height = `${$('rows').offsetHeight}px`;
}
new ResizeObserver(placePlayhead).observe($('rows'));

/** 人が時刻を変えた時。記録していないポーズは消えるので、元に戻せるようにして知らせる。 */
function seek(t) {
  playing = false;
  if (poseDirty) {
    record();
    toast('記録していないポーズを破棄しました。「元に戻す」で戻せます。');
  }
  showTime(t);
  $('play').textContent = '再生';
}
function stop() {
  if (!playing) return;
  playing = false;
  $('play').textContent = '再生';
}

function select(bone) {
  selected = bone;
  $('selName').textContent = bone?.name ?? 'なし';
  $('numbers').disabled = $('limits').disabled = !bone;
  if (model)
    for (const b of model.bones) {
      b.joint.material.color.set(b === bone ? 0xf0a63c : b.limits ? 0xec5fd0 : 0x3fd0c0);
      for (const m of b.obj.children) if (m.isMesh) m.material.emissive.set(b === bone ? 0x4a3008 : 0);
    }
  for (const el of $('bones').children) {
    el.setAttribute('aria-pressed', el.bone === bone);
    el.classList.toggle('limited-bone', !!el.bone.limits);
  }
  showLimits();
  showAdjust();
  if (bone && mode !== 'ik' && !retarget) gizmo.attach(bone.obj);
  else gizmo.detach();
  gizmo.setMode(mode === 'move' ? 'translate' : 'rotate');
  gizmo.setSpace(mode === 'move' ? 'world' : 'local');
  showPose();
}

function setMode(next) {
  mode = next;
  for (const b of $('modes').children) b.setAttribute('aria-pressed', b.dataset.mode === mode);
  select(selected);
}

function refresh() {
  $('animSelect').replaceChildren(...anims.map((a, i) => new Option(a.name || '(名前なし)', i, false, i === current)));
  $('animName').value = anim().name;
  $('animLength').value = anim().length;
  $('animLoop').value = String(anim().loop);
  $('animDelete').disabled = anims.length < 2;
  $('play').textContent = playing ? '一時停止' : '再生';
  $('export').disabled = !model;
  for (const el of document.querySelectorAll('.needsModel')) el.disabled = !model;
  $('retarget').hidden = !retarget;
  $('retargetOpen').hidden = !!retarget;
  $('adjust').hidden = !retarget;
  const clip = retarget?.motion?.clips[current - retarget.base.length];
  $('clipStart').disabled = $('clipEnd').disabled = !clip;
  if (clip) {
    $('clipStart').value = +clip.start.toFixed(2);
    $('clipEnd').value = +clip.end.toFixed(2);
  }
  drawTimeline();
  showKeyInfo();
  showPose();
}

function showKeyInfo() {
  $('keyDelete').disabled = !selectedKey;
  $('keyInfo').textContent = selectedKey ? `選択キー: ${selectedKey.bone ?? '全体'} ${+selectedKey.t.toFixed(3)}秒` : '';
  if (selectedKey) $('ease').value = A.easeAt(anim(), selectedKey.bone, selectedKey.t) ?? 'linear';
  for (const d of document.querySelectorAll('.diamond'))
    d.classList.toggle('sel', !!selectedKey && d.bone === selectedKey.bone && Math.abs(d.t - selectedKey.t) < 1e-4);
}

// ---- タイムライン ----
function drawTimeline() {
  const { length, tracks } = anim();
  const row = (cls, label, children) => {
    const el = Object.assign(document.createElement('div'), { className: `tl ${cls}` });
    const name = Object.assign(document.createElement('span'), { textContent: label, title: label });
    const track = Object.assign(document.createElement('div'), { className: 'track' });
    track.append(...children);
    el.append(name, track);
    return el;
  };
  const at = (t) => `${(t / length) * 100}%`;
  const step = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60].find((s) => length / s <= 12) ?? length / 10;
  const marks = [];
  for (let i = 0; i * step <= length + 1e-6; i++) {
    const m = Object.assign(document.createElement('i'), { textContent: +(i * step).toFixed(2) });
    m.style.left = at(i * step);
    marks.push(m);
  }
  const diamonds = (bone) =>
    A.keyTimes(anim(), bone).filter((t) => t <= length + 1e-4).map((t) => {
      const d = Object.assign(document.createElement('button'), { className: 'diamond', bone, t });
      d.setAttribute('aria-label', `${bone ?? '全体'} ${+t.toFixed(3)}秒のキー`);
      d.style.left = at(t);
      return d;
    });
  $('rows').replaceChildren(
    row('ruler', '秒', marks),
    row('all', '全体のポーズ', diamonds(null)),
    ...Object.keys(tracks).map((b) => row('', b, diamonds(b))),
  );
  placePlayhead();
}

const timeAt = (e) => {
  const r = document.querySelector('.ruler .track').getBoundingClientRect();
  return Math.min(anim().length, Math.max(0, snap(((e.clientX - r.left) / r.width) * anim().length)));
};

$('rows').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const d = e.target.closest('.diamond');
  if (d) return dragKey(d, e);
  if (!e.target.closest('.ruler')) return;
  const move = (ev) => seek(timeAt(ev));
  move(e);
  addEventListener('pointermove', move);
  const end = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
  };
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
});

function dragKey(d, e) {
  if (retarget) return; // 選ぶだけなら click が受ける
  const from = d.t;
  let to = from;
  let moved = false;
  const move = (ev) => {
    if (!moved && Math.abs(ev.clientX - e.clientX) < 4) return;
    moved = true;
    to = timeAt(ev);
    d.style.left = `${(to / anim().length) * 100}%`;
  };
  const end = (ev) => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    if (ev.type === 'pointercancel' || Math.abs(to - from) < 1e-4) return refresh();
    record();
    A.moveKeys(anim(), d.bone, from, to);
    selectedKey = { bone: d.bone, t: to };
    showTime(to);
    refresh();
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
}

// click はキーボードの Enter でも来る。ドラッグ後は要素が作り直されるので来ない
$('rows').addEventListener('click', (e) => {
  const d = e.target.closest('.diamond');
  if (!d) return;
  selectedKey = { bone: d.bone, t: d.t };
  seek(d.t);
  showKeyInfo();
});

function addKey() {
  if (!model || locked()) return;
  stop();
  record();
  const t = A.keyTimes(anim()).find((x) => Math.abs(x - time) < SNAP / 2) ?? Math.min(snap(time), anim().length);
  A.addPoseKey(anim(), t, pose, $('ease').value, model.bones[0].name);
  selectedKey = { bone: null, t };
  showTime(t);
  refresh();
}

function removeKey() {
  if (!selectedKey || locked()) return;
  record();
  A.deleteKeys(anim(), selectedKey.bone, selectedKey.t);
  selectedKey = null;
  showTime(time);
  refresh();
}

function togglePlay() {
  if (!model) return;
  if (playing) return stop();
  if (poseDirty || time >= anim().length) seek(poseDirty ? time : 0);
  playing = true;
  $('play').textContent = '一時停止';
}

// ---- ファイル ----
async function openFiles(files) {
  // モデルを先に読む(アニメーションの検証に使う)
  for (const f of [...files].sort((a, b) => b.name.endsWith('.bbmodel') - a.name.endsWith('.bbmodel'))) {
    try {
      if (/\.(fbx|bvh|anim|glb)$/i.test(f.name)) {
        if (!model) throw new Error('先に .bbmodel を開いてください');
        if (locked()) return;
        await startRetarget(f);
        continue;
      }
      const json = JSON.parse(await f.text());
      if (f.name.endsWith('.bbmodel')) await openModel(json, f.name.replace(/\.bbmodel$/, ''));
      else openAnimation(json);
    } catch (err) {
      toast(`${f.name}: ${err instanceof SyntaxError ? 'JSONとして読めません' : err.message}`, true);
      return;
    }
  }
}

const mayDiscard = () => !unsaved || confirm('書き出していない変更があります。破棄して開きますか?');

async function openModel(json, name) {
  const next = parseBBModel(json);
  if (!mayDiscard()) return;
  const maps = await Promise.all(next.textures.map(async (t) => {
    if (!t.source) return null;
    try {
      const map = await new THREE.TextureLoader().loadAsync(t.source);
      map.magFilter = map.minFilter = THREE.NearestFilter;
      map.generateMipmaps = false;
      map.colorSpace = THREE.SRGBColorSpace;
      return map;
    } catch {
      t.source = null; // 壊れた画像は無地で表示する
      return null;
    }
  }));
  for (const old of showModel.maps ?? []) old?.dispose();
  showModel.maps = maps;
  gizmo.detach();
  selected = null;
  next.name = name;
  const limits = readLimits()[name] ?? {};
  for (const b of next.bones) if (validLimits(limits[b.name])) b.limits = limits[b.name];
  showModel(next, (ti) => new THREE.MeshLambertMaterial({ map: maps[ti] ?? null, color: maps[ti] ? 0xffffff : 0xb4bcc4, side: THREE.DoubleSide, alphaTest: 0.1 }));
  $('drop').hidden = true;
  $('modelName').textContent = name;
  $('bones').replaceChildren(...model.bones.map((bone) => {
    let depth = 0;
    for (let p = bone.parent; p; p = p.parent) depth++;
    const el = Object.assign(document.createElement('button'), { textContent: bone.name, bone });
    el.style.paddingLeft = `${8 + depth * 12}px`;
    el.onclick = () => select(bone);
    return el;
  }));
  setAnims([A.newAnimation('animation')]);
  select(null);
  if (next.skipped) toast(`キューブ以外の要素 ${next.skipped} 個は表示していません。`);
}

function openAnimation(json) {
  if (!model) throw new Error('先に .bbmodel を開いてください');
  const { anims: loaded, warnings } = A.fromGecko(json);
  if (locked() || !mayDiscard()) return;
  setAnims(loaded);
  const foreign = A.trackedBones(loaded).some((n) => !model.bones.some((b) => b.name === n));
  if (foreign) warnings.unshift('このモデルに無いボーンの動きがあります。別モデル用なら「別モデルの動きを移す…」から開き直してください。');
  const all = [...warnings, ...A.validate(loaded, model.bones).warnings];
  toast(all.length ? `読み込みました。確認が必要な点:\n${all.join('\n')}` : `${loaded.length}個のアニメーションを読み込みました。`);
}

function setAnims(next) {
  retarget = null;
  anims = next;
  current = 0;
  undoStack.length = redoStack.length = 0;
  unsaved = false;
  switchAnim(0);
}

function switchAnim(i) {
  current = i;
  playing = false;
  selectedKey = null;
  showTime(0);
  refresh();
}

function exportJson() {
  if (locked()) return;
  if (poseDirty) return toast('記録していないポーズがあります。「今のポーズを打つ」か「元に戻す」をしてから書き出してください。', true);
  const { errors, warnings } = A.validate(anims, model.bones);
  if (errors.length) return toast(`書き出せません:\n${errors.join('\n')}`, true);
  const url = URL.createObjectURL(new Blob([JSON.stringify(A.toGecko(anims), null, '\t')], { type: 'application/json' }));
  Object.assign(document.createElement('a'), { href: url, download: `${model.name}.animation.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  unsaved = false;
  toast(warnings.length ? `書き出しました。確認が必要な点:\n${warnings.join('\n')}` : '書き出しました。');
}

// ---- ポーズ操作 ----
function editPose(fn) {
  if (locked()) return showPose();
  stop();
  record();
  fn();
  poseDirty = true;
  showPose();
}

function setBonePose(name, p) {
  const bone = model.bones.find((b) => b.name === name);
  pose[name] = { ...p, rotation: clampRotation(bone, p.rotation) };
}

function mirrorPose(bones) {
  const map = A.mirrorMap(model.bones, centreEps());
  const source = structuredClone(pose);
  const lost = bones.filter((b) => !map[b.name]).map((b) => b.name);
  editPose(() => {
    for (const b of bones) if (map[b.name]) setBonePose(map[b.name], A.mirrorBonePose(source[b.name] ?? restPose()));
  });
  if (lost.length) toast(`反対側が見つからないボーンはそのままです: ${lost.join('、')}`);
}

// ---- 回転の制限(モデル名ごとにブラウザへ保存。書き出すJSONには含めない) ----
const LIMITS = 'motionbridge.limits';
const readLimits = () => {
  try { return JSON.parse(localStorage.getItem(LIMITS)) ?? {}; } catch { return {}; }
};
const validLimits = (l) => Array.isArray(l) && l.length === 3 && l.some(Boolean)
  && l.every((r) => r === null || (Array.isArray(r) && r.length === 2 && r.every(Number.isFinite) && r[0] <= r[1]));

function setLimits(bone, limits) {
  bone.limits = limits.some(Boolean) ? limits : undefined;
  const own = Object.fromEntries(model.bones.filter((b) => b.limits).map((b) => [b.name, b.limits]));
  try { localStorage.setItem(LIMITS, JSON.stringify({ ...readLimits(), [model.name]: own })); }
  catch { toast('制限を保存できませんでした。このページを閉じると消えます。', true); }
  const p = pose[bone.name];
  if (p && !retarget && clampRotation(bone, p.rotation).some((v, i) => v !== p.rotation[i])) editPose(() => setBonePose(bone.name, p));
  select(selected);
}

function showLimits() {
  for (const row of $('limits').querySelectorAll('.limit')) {
    const range = selected?.limits?.[row.dataset.i];
    const [kind, min, max] = row.querySelectorAll('select, input');
    kind.value = !range ? 'free' : range[0] === 0 && range[1] === 0 ? 'lock' : 'range';
    min.hidden = max.hidden = kind.value !== 'range';
    min.value = range?.[0] ?? '';
    max.value = range?.[1] ?? '';
  }
}

['X', 'Y', 'Z'].forEach((axis, i) => {
  const row = Object.assign(document.createElement('div'), { className: 'limit' });
  row.dataset.i = i;
  const kind = document.createElement('select');
  kind.append(new Option('自由', 'free'), new Option('範囲', 'range'), new Option('固定', 'lock'));
  kind.setAttribute('aria-label', `${axis}軸の制限`);
  const [min, max] = ['最小', '最大'].map((label) => {
    const input = Object.assign(document.createElement('input'), { type: 'number', step: 5, title: `${label}角度` });
    input.setAttribute('aria-label', `${axis}軸の${label}角度`);
    return input;
  });
  const change = (range) => setLimits(selected, [0, 1, 2].map((n) => (n === i ? range : selected.limits?.[n] ?? null)));
  kind.onchange = () => change({ free: null, range: [-90, 90], lock: [0, 0] }[kind.value]);
  min.onchange = max.onchange = () => {
    const values = [min.valueAsNumber, max.valueAsNumber];
    if (values.every(Number.isFinite)) change(values.sort((a, b) => a - b));
    else showLimits();
  };
  row.append(axis, kind, min, max);
  $('limitMirror').before(row);
});
$('limitMirror').onclick = () => {
  const other = A.mirrorMap(model.bones, centreEps())[selected.name];
  if (!other || other === selected.name) return toast('このボーンの反対側が見つかりません。', true);
  setLimits(model.bones.find((b) => b.name === other), A.mirrorLimits(selected.limits ?? [null, null, null]));
  toast(`「${other}」にも同じ制限を設定しました。`);
};

// ---- 名前を付けてブラウザに保存(ポーズと対応表で共用) ----
function namedStore(prefix, label, capture, apply) {
  const key = `motionbridge.${prefix}s`;
  const read = () => {
    try { return JSON.parse(localStorage.getItem(key)) ?? {}; } catch { return {}; }
  };
  const list = (pick) => $(`${prefix}Select`).replaceChildren(...Object.keys(read()).map((n) => new Option(n, n, false, n === pick)));
  const write = (all, pick) => {
    try { localStorage.setItem(key, JSON.stringify(all)); }
    catch { toast(`${label}を保存できませんでした(ブラウザの保存領域が使えません)。`, true); return false; }
    list(pick);
    return true;
  };
  $(`${prefix}Save`).onclick = () => {
    const name = $(`${prefix}Name`).value.trim();
    if (!name) return toast(`${label}の名前を入れてください。`, true);
    const all = read();
    const existed = name in all;
    if (write({ ...all, [name]: capture() }, name)) toast(`${label}「${name}」を${existed ? '上書き' : '保存'}しました。`);
  };
  $(`${prefix}Load`).onclick = () => {
    const saved = read()[$(`${prefix}Select`).value];
    if (saved) apply(saved);
  };
  $(`${prefix}Delete`).onclick = () => {
    const { [$(`${prefix}Select`).value]: _, ...rest } = read();
    write(rest);
  };
  list();
}
namedStore('pose', 'ポーズ',
  () => Object.fromEntries(Object.entries(pose).filter(([, p]) => JSON.stringify(p) !== JSON.stringify(restPose()))),
  (saved) => editPose(() => { for (const b of model.bones) setBonePose(b.name, structuredClone(saved[b.name] ?? restPose())); }));

// ---- リターゲット ----
// 調整中は anims を source から毎回作り直す。手の編集が上書きされないよう、確定まで編集を止める
function locked() {
  if (retarget) toast('移し替えの調整中です。「確定して編集へ」か「取り消し」を選ぶと編集できます。');
  return !!retarget;
}

async function startRetarget(file, skeleton) {
  let motion = null;
  let source;
  let warnings = [];
  if (/\.(fbx|bvh|anim|glb)$/i.test(file.name)) {
    toast(`${file.name} を読み込んでいます…`);
    const [{ loadMotion }, ...data] = await Promise.all([import('./motion.js'), file.arrayBuffer(), skeleton?.arrayBuffer()]);
    motion = await loadMotion(file.name, ...data);
    motion.file = file;
  } else ({ anims: source, warnings } = A.fromGecko(JSON.parse(await file.text())));
  if (retarget) return;
  const bones = motion ? motion.bones : A.trackedBones(source);
  if (!bones.length) throw new Error('移せるキーフレームがありません');
  const before = snapshot();
  const base = anims.filter((a) => Object.keys(a.tracks).length);
  const named = motion ? motion.clips : source; // 変換後のアニメーション名になる
  for (const a of named) {
    const taken = (n) => base.some((x) => x.name === n) || named.some((x) => x !== a && x.name === n);
    if (!base.some((x) => x.name === a.name)) continue;
    let n = 2;
    while (taken(`${a.name}_${n}`)) n++;
    a.name += `_${n}`;
  }
  const map = motion ? humanoidMap(bones, motion.roles, model.bones, centreEps()) : A.autoMap(bones, model.bones.map((b) => b.name));
  retarget = { before, base, source, bones, map, scale: 1, adjust: {}, motion, inPlace: true };
  if (motion) {
    applyPose(model, {});
    retarget.scale = motion.scaleFor(model, map, heightOf(rig));
  }
  $('motionOptions').hidden = !motion;
  $('skeletonNeeded').hidden = !motion?.needsSkeleton;
  $('sourceModel').hidden = !!motion;
  $('inPlace').checked = true;
  current = base.length;
  time = 0;
  playing = false;
  selectedKey = null;
  drawMap();
  updateRetarget();
  setMode(mode);
  const n = Object.keys(retarget.map).length;
  toast([`${bones.length}本中${n}本のボーンを名前で対応させました。残りは対応表で選んでください。`, ...warnings].join('\n'));
}

/** 強さ・補正だけの変更なら reconvert は不要。 */
function updateRetarget(reconvert = true) {
  const { map, bones, motion } = retarget;
  if (motion) {
    if (reconvert) retarget.source = motion.convert(model, map, centreEps(), retarget.inPlace, retarget.scale);
    // 変換済みの動きは、もう対象ボーンの名前になっている
    const same = Object.fromEntries(model.bones.map((b) => [b.name, b.name]));
    anims = [...retarget.base, ...A.retarget(retarget.source, { ...retarget, map: same })];
  } else anims = [...retarget.base, ...A.retarget(retarget.source, retarget)];
  $('mapCount').textContent = `${bones.filter((b) => map[b]).length} / ${bones.length}`;
  for (const row of $('map').children) {
    row.querySelector('select').value = map[row.source] ?? '';
    row.classList.toggle('none', !map[row.source]);
  }
  $('moveScale').value = +retarget.scale.toFixed(3);
  const t = Math.min(time, anim().length);
  const wasPlaying = playing;
  showTime(t);
  playing = wasPlaying;
  refresh();
  showAdjust();
}

function drawMap() {
  $('map').replaceChildren(...retarget.bones.map((source) => {
    const row = Object.assign(document.createElement('label'), { className: 'pair', source });
    const pick = document.createElement('select');
    pick.append(new Option('なし', ''), ...model.bones.map((b) => new Option(b.name, b.name)));
    pick.onchange = () => {
      const { map } = retarget;
      // 1本の対象ボーンに入れられる動きは1つだけ
      for (const s of Object.keys(map)) if (map[s] === pick.value) delete map[s];
      if (pick.value) map[source] = pick.value;
      else delete map[source];
      updateRetarget();
      if (pick.value) select(model.bones.find((b) => b.name === pick.value));
    };
    row.append(Object.assign(document.createElement('span'), { textContent: source, title: source }), pick);
    return row;
  }));
}

function showAdjust() {
  $('adjust').hidden = !retarget;
  if (!retarget) return;
  $('adjust').disabled = !selected || !Object.values(retarget.map).includes(selected.name);
  const { strength, offset } = retarget.adjust[selected?.name] ?? { strength: 1, offset: [0, 0, 0] };
  $('strength').value = strength * 100;
  $('strengthValue').textContent = `${Math.round(strength * 100)}%`;
  $('offset').querySelectorAll('input').forEach((input, i) => { if (input !== document.activeElement) input.value = offset[i]; });
  for (const row of $('map').children) row.classList.toggle('current', !!selected && retarget.map[row.source] === selected.name);
}

function changeAdjust(change) {
  Object.assign((retarget.adjust[selected.name] ??= { strength: 1, offset: [0, 0, 0] }), change);
  updateRetarget(false);
}

function endRetarget(keep) {
  const { before } = retarget;
  retarget = null;
  if (keep) {
    undoStack.push(before);
    redoStack.length = 0;
    unsaved = true;
  } else ({ anims, current, time, pose, poseDirty } = before);
  playing = false;
  selectedKey = null;
  refresh();
  setMode(mode);
  if (keep) toast('確定しました。続けてポーズやキーを直せます。');
}

const pickFile = (input, use) => async () => {
  const [f] = input.files;
  input.value = '';
  if (!f) return;
  try { await use(f); }
  catch (err) { toast(`${f.name}: ${err instanceof SyntaxError ? 'JSONとして読めません' : err.message}`, true); }
};
const heightOf = (object) => new THREE.Box3().setFromObject(object).getSize(new THREE.Vector3()).y;
$('retargetOpen').onclick = () => { if (!locked()) $('retargetFile').click(); };
$('retargetFile').onchange = pickFile($('retargetFile'), startRetarget);
$('skeletonOpen').onclick = () => $('skeletonFile').click();
$('skeletonFile').onchange = pickFile($('skeletonFile'), async (skeleton) => {
  const { file } = retarget.motion;
  // 読めないFBXなら今の状態を残すため、先に試してから入れ替える
  const { loadMotion } = await import('./motion.js');
  await loadMotion(file.name, ...await Promise.all([file.arrayBuffer(), skeleton.arrayBuffer()]));
  if (retarget) endRetarget(false);
  await startRetarget(file, skeleton);
});
$('sourceModel').onclick = () => $('sourceFile').click();
$('sourceFile').onchange = pickFile($('sourceFile'), async (file) => {
  const sourceHeight = heightOf(buildRig(parseBBModel(JSON.parse(await file.text()))));
  if (!retarget) return;
  applyPose(model, {}); // 高さは初期姿勢どうしで比べる
  const ratio = heightOf(rig) / sourceHeight;
  showPose();
  if (!(ratio > 0 && Number.isFinite(ratio))) throw new Error('モデルの高さを測れません');
  retarget.scale = ratio;
  updateRetarget();
  toast(`高さの比から、移動量を${ratio.toFixed(2)}倍にしました。`);
});
$('moveScale').onchange = (e) => {
  if (e.target.valueAsNumber >= 0) retarget.scale = e.target.valueAsNumber;
  updateRetarget();
};
$('inPlace').onchange = (e) => { retarget.inPlace = e.target.checked; updateRetarget(); };
$('clipStart').onchange = $('clipEnd').onchange = () => {
  const clip = retarget.motion.clips[current - retarget.base.length];
  const [start, end] = [$('clipStart').valueAsNumber, $('clipEnd').valueAsNumber];
  if (clip && start >= 0 && end > start) Object.assign(clip, { start: Math.min(start, clip.duration), end: Math.min(end, clip.duration) });
  else toast('終了は開始より後にしてください。', true);
  updateRetarget();
};
$('strength').oninput = (e) => changeAdjust({ strength: e.target.valueAsNumber / 100 });
['X', 'Y', 'Z'].forEach((axis, i) => {
  const input = Object.assign(document.createElement('input'), { type: 'number', step: 5 });
  input.setAttribute('aria-label', `角度の補正 ${axis}`);
  input.onchange = () => {
    const offset = [...(retarget.adjust[selected.name]?.offset ?? [0, 0, 0])];
    if (Number.isFinite(input.valueAsNumber)) offset[i] = input.valueAsNumber;
    changeAdjust({ offset });
  };
  $('offset').append(input);
});
$('retargetDone').onclick = () => endRetarget(true);
$('retargetCancel').onclick = () => endRetarget(false);
namedStore('map', '対応表',
  () => ({ map: retarget.map, scale: retarget.scale, adjust: retarget.adjust }),
  (saved) => {
    // 保存した時と違うモデル・違う動きでも、当てはまる分だけ使う
    const has = (name) => model.bones.some((b) => b.name === name);
    const pick = (o, ok) => Object.fromEntries(Object.entries(o).filter(ok));
    retarget.map = pick(saved.map, ([s, t]) => retarget.bones.includes(s) && has(t));
    retarget.adjust = structuredClone(pick(saved.adjust, ([t]) => has(t)));
    retarget.scale = saved.scale;
    updateRetarget();
  });

// ---- 画面部品の配線 ----
for (const box of $('numbers').querySelectorAll('.xyz'))
  ['X', 'Y', 'Z'].forEach((axis, i) => {
    const input = Object.assign(document.createElement('input'), { type: 'number', step: box.dataset.ch === 'rotation' ? 5 : 0.5 });
    Object.assign(input.dataset, { ch: box.dataset.ch, i });
    input.setAttribute('aria-label', `${box.firstElementChild.textContent} ${axis}`);
    input.onchange = () => {
      const v = input.valueAsNumber;
      if (Number.isFinite(v)) editPose(() => {
        const p = structuredClone(poseOf(selected.name));
        p[input.dataset.ch][i] = v;
        setBonePose(selected.name, p);
      });
      else showPose();
    };
    box.append(input);
  });
$('ease').append(...Object.keys(A.EASINGS).map((e) => new Option(e === 'linear' ? '直線 (linear)' : e, e)));
$('ease').value = 'easeInOutSine';
$('ease').onchange = () => {
  if (!selectedKey || locked()) return;
  record();
  A.setEase(anim(), selectedKey.bone, selectedKey.t, $('ease').value);
  showTime(time);
};

$('open').onclick = () => $('file').click();
$('file').onchange = async (e) => { await openFiles(e.target.files); e.target.value = ''; };
$('sample').onclick = async () => {
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}sample.bbmodel`);
    if (!r.ok) throw new Error(r.status);
    await openModel(await r.json(), 'sample_doll');
  } catch (err) { toast(`サンプルを読めませんでした: ${err.message}`, true); }
};
view.ondragover = (e) => e.preventDefault();
view.ondrop = (e) => { e.preventDefault(); openFiles(e.dataTransfer.files); };
$('export').onclick = exportJson;
$('undo').onclick = () => timeTravel(undoStack, redoStack);
$('redo').onclick = () => timeTravel(redoStack, undoStack);

$('animSelect').onchange = (e) => { const i = +e.target.value; if (poseDirty) seek(time); switchAnim(i); };
$('animAdd').onclick = () => {
  if (locked()) return;
  record();
  let n = anims.length + 1;
  while (anims.some((a) => a.name === `animation${n}`)) n++;
  anims.push(A.newAnimation(`animation${n}`));
  switchAnim(anims.length - 1);
};
$('animDelete').onclick = () => { if (locked()) return; record(); anims.splice(current, 1); switchAnim(Math.max(0, current - 1)); };
$('animName').onchange = (e) => { if (locked()) return refresh(); record(); anim().name = e.target.value.trim(); refresh(); };
$('animLength').onchange = (e) => {
  const v = e.target.valueAsNumber;
  if (v > 0 && !locked()) {
    record();
    anim().length = v;
    if (time > v) showTime(v);
  }
  refresh();
};
$('animLoop').onchange = (e) => { if (locked()) return refresh(); record(); anim().loop = { true: true, false: false }[e.target.value] ?? e.target.value; refresh(); };

$('modes').onclick = (e) => e.target.dataset.mode && setMode(e.target.dataset.mode);
$('views').onclick = (e) => e.target.dataset.view && setView(e.target.dataset.view);
$('showBones').onchange = (e) => (overlay.visible = e.target.checked);
$('resetBone').onclick = () => editPose(() => (pose[selected.name] = restPose()));
$('reset').onclick = () => editPose(() => { for (const b of model.bones) pose[b.name] = restPose(); });
$('mirror').onclick = () => mirrorPose(model.bones);
$('mirrorCopy').onclick = () => {
  const branch = [];
  (function add(b) { branch.push(b); b.children.forEach(add); })(selected);
  mirrorPose(branch);
};
$('play').onclick = togglePlay;
$('key').onclick = addKey;
$('keyDelete').onclick = removeKey;

$('speed').onchange = () => $('speed').blur(); // 直後のスペースキーを再生に使えるようにする
addEventListener('keydown', (e) => {
  const typing = e.target.matches('input:not([type=checkbox]), select');
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !typing && (key === 'z' || key === 'y')) {
    e.preventDefault();
    return key === 'y' || e.shiftKey ? timeTravel(redoStack, undoStack) : timeTravel(undoStack, redoStack);
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (key === ' ' && !e.target.matches('button')) { e.preventDefault(); togglePlay(); }
  else if (key === 'k') addKey();
  else if (key === 'delete') removeKey();
  else if ('123'.includes(key)) setMode(['ik', 'fk', 'move'][key - 1]);
});
addEventListener('beforeunload', (e) => { if (unsaved) e.preventDefault(); });

setMode('ik');
refresh();
