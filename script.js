import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

/* =====================================================================
   НАСТРОЙКИ
   ===================================================================== */
const CONFIG = {
  models: {
    female: 'assets/models/female.glb',
    male: null, // когда будет готова мужская модель: 'assets/models/male.glb'
  },
  // Необязательные готовые анимации (например, из Mixamo, формат .glb).
  // Если файла нет — персонаж ходит и бегает на встроенной процедурной анимации.
  // Пример: { walk: 'assets/animations/walk.glb', run: 'assets/animations/run.glb' }
  externalAnims: {},

  walkSpeed: 1.6,   // м/с
  runSpeed: 3.8,    // м/с
  playerRadius: 0.3,
  minutesPerSecond: 1,  // 1 реальная секунда = 1 игровая минута (сутки ≈ 24 мин)
  sleepTimeScale: 30,   // во сне время идёт быстрее
  startHour: 8,
};

/* =====================================================================
   БАЗОВЫЕ ОБЪЕКТЫ
   ===================================================================== */
const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const damp = (a, b, k, dt) => lerp(a, b, 1 - Math.exp(-k * dt));
const angDiff = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));

const canvas = $('#game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.05, 300);

const pmrem = new THREE.PMREMGenerator(renderer);
const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

const menuScene = new THREE.Scene();
const gameScene = new THREE.Scene();

const state = {
  mode: 'loading',          // loading | menu | game
  gender: 'female',
  name: '',
  gameMinutes: CONFIG.startHour * 60,
  money: 50,
  needs: { hunger: 80, energy: 90, hygiene: 85, mood: 75 },
  activity: null,
  timeScale: 1,
};

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

/* =====================================================================
   ВВОД
   ===================================================================== */
const keys = {};
const cam = { yaw: 0, pitch: 0.35, dist: 4.2, targetDist: 4.2 };
let pointerLocked = false;
let dragging = false;

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  keys[e.code] = true;
  if (e.code === 'KeyE' && !e.repeat) onInteractPressed();
  if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
});
window.addEventListener('keyup', (e) => { keys[e.code] = false; });
window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; });

canvas.addEventListener('mousedown', () => {
  if (state.mode !== 'game') return;
  dragging = true;
  if (!pointerLocked && canvas.requestPointerLock) canvas.requestPointerLock();
});
window.addEventListener('mouseup', () => { dragging = false; });
document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === canvas;
  $('#click-hint').classList.toggle('hidden', pointerLocked || state.mode !== 'game');
});
window.addEventListener('mousemove', (e) => {
  if (state.mode !== 'game') return;
  if (pointerLocked || dragging) {
    cam.yaw -= e.movementX * 0.0035;
    cam.pitch = clamp(cam.pitch + e.movementY * 0.003, -0.15, 1.3);
  }
});
window.addEventListener('wheel', (e) => {
  if (state.mode !== 'game') return;
  cam.targetDist = clamp(cam.targetDist + e.deltaY * 0.003, 1.6, 8);
}, { passive: true });

/* =====================================================================
   ПЕРСОНАЖ: загрузка, кости, процедурная анимация
   ===================================================================== */
const loader = new GLTFLoader();

// Кости, которыми управляет процедурная анимация (имена как в Mixamo-скелете)
const BONE_ORDER = [
  'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head',
  'LeftUpLeg', 'LeftLeg', 'LeftFoot',
  'RightUpLeg', 'RightLeg', 'RightFoot',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand',
];

class Player {
  constructor(gltf) {
    this.root = new THREE.Group();           // позиция и поворот персонажа в мире
    this.model = gltf.scene;
    this.root.add(this.model);

    this.bones = {};
    this.meshes = [];
    this.model.traverse((o) => {
      if (o.isBone) this.bones[o.name] = o;
      if (o.isSkinnedMesh) {
        this.meshes.push(o);
        o.castShadow = true;
        o.receiveShadow = true;
        o.frustumCulled = false;
        this.fixMaterial(o);
      }
    });

    // Ставим ступни на землю
    this.model.updateMatrixWorld(true);
    const p = new THREE.Vector3();
    const feet = ['LeftToe_End', 'RightToe_End'].map((n) => this.bones[n]?.getWorldPosition(p.clone()).y ?? 0);
    this.model.position.y = -Math.min(...feet) + 0.015;
    this.model.updateMatrixWorld(true);

    // Запоминаем позу покоя в системе координат персонажа
    this.restQ = {};
    const q = new THREE.Quaternion();
    for (const n of BONE_ORDER) {
      if (this.bones[n]) this.restQ[n] = this.bones[n].getWorldQuaternion(q.clone());
    }
    this.restHips = this.root.worldToLocal(this.bones.Hips.getWorldPosition(new THREE.Vector3()));

    // Анимации
    this.mixer = new THREE.AnimationMixer(this.model);
    const idleClip = gltf.animations.find((a) => /idle/i.test(a.name)) || gltf.animations[0];
    this.idle = idleClip ? this.mixer.clipAction(idleClip) : null;
    this.idle?.play();
    this.ext = {};          // внешние клипы (walk/run) — если заданы
    this.extActions = {};

    // Параметры позы (плавно меняются)
    this.pose = { swing: 0, knee: 0, armSwing: 0, elbow: 0, lean: 0, twist: 0, bob: 0, sit: 0, armsFwd: 0 };
    this.procW = 0;         // вес процедурной анимации поверх Idle
    this.phase = 0;
    this.speed = 0;
    this.heading = 0;
    this.locomotion = 'idle';
    this.posture = 'stand'; // stand | sit | lie
    this.blinkT = 2;
    this.legIn = -0.3;        // подведение ног к центру (рад)
    this.foreIn = -0.5;       // подведение предплечий (рад)
    this.armIn = 0.72;      // насколько прижимать руки к телу (рад)
    this.time = 0;
    this.morph = {};
  }

  fixMaterial(mesh) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      m.envMap = envTex;
      m.envMapIntensity = 0.45;
      m.side = THREE.DoubleSide;
      const n = (m.name || '').toLowerCase();
      if (n.includes('hair')) { m.transparent = false; m.alphaTest = 0.45; m.depthWrite = true; }
      else if (n.includes('eyebrow') || n.includes('eyelash')) { m.transparent = true; m.depthWrite = false; }
      else if (n.includes('details')) { m.transparent = true; m.depthWrite = false; m.polygonOffset = true; m.polygonOffsetFactor = -2; }
      else if (n === 'eyes') { m.transparent = false; m.alphaTest = 0.1; }
      else if (n.includes('skin') || n.includes('outfit') || n.includes('shoes')) { m.roughness = Math.max(m.roughness, 0.6); }
      m.needsUpdate = true;
    }
  }

  async loadExternalAnimations(map) {
    for (const [key, url] of Object.entries(map)) {
      try {
        const g = await loader.loadAsync(url);
        const clip = g.animations[0];
        if (!clip) continue;
        // оставляем только повороты, имена костей приводим к виду без "mixamorig:"
        clip.tracks = clip.tracks
          .filter((t) => t.name.endsWith('.quaternion'))
          .map((t) => { t.name = t.name.replace(/^mixamorig[:_]?/, ''); return t; });
        this.ext[key] = clip;
        const a = this.mixer.clipAction(clip);
        a.play(); a.setEffectiveWeight(0);
        this.extActions[key] = a;
      } catch (err) {
        console.warn('Не удалось загрузить анимацию', key, url, err);
      }
    }
  }

  /** Задаёт целевое состояние движения: idle / walk / run */
  setLocomotion(kind) {
    this.locomotion = kind;
  }

  update(dt, moving, speed, mode) {
    this.time += dt;
    this.speed = speed;
    const loco = mode; // idle | walk | run
    const P = this.pose;
    const k = 9;

    // ---- целевые параметры позы
    const T = { swing: 0, knee: 0, armSwing: 0, elbow: 0.08, lean: 0, twist: 0, bob: 0, sit: 0, armsFwd: 0 };
    let useProc = false;

    if (this.posture === 'sit') {
      useProc = true;
      T.sit = 1;
      T.armsFwd = this.armsMode === 'work' ? 1 : 0.35;
    } else if (this.posture === 'stand' && loco !== 'idle') {
      const run = loco === 'run';
      const hasExt = !!this.ext[loco];
      if (!hasExt) {
        useProc = true;
        T.swing = run ? 0.85 : 0.42;
        T.knee = run ? 1.25 : 0.55;
        T.armSwing = run ? 0.7 : 0.3;
        T.elbow = run ? 1.25 : 0.22;
        T.lean = run ? 0.16 : 0.03;
        T.twist = run ? 0.2 : 0.05;
        T.bob = run ? 0.05 : 0.022;
        const half = run ? 1.25 : 0.72; // длина шага
        this.phase += (speed / half) * Math.PI * dt;
      }
    }
    for (const key in T) P[key] = damp(P[key], T[key], k, dt);

    // ---- внешние клипы
    for (const key in this.extActions) {
      const target = this.posture === 'stand' && loco === key ? 1 : 0;
      const a = this.extActions[key];
      a.setEffectiveWeight(damp(a.getEffectiveWeight(), target, 10, dt));
    }
    const anyExt = Object.values(this.extActions).some((a) => a.getEffectiveWeight() > 0.05);
    if (this.idle) this.idle.setEffectiveWeight(anyExt ? 0 : 1);

    this.mixer.update(dt);

    this.procW = damp(this.procW, useProc ? 1 : 0, 10, dt);
    if (this.procW > 0.002) this.applyProcedural();

    this.updateFace(dt);
  }

  applyProcedural() {
    const P = this.pose;
    const w = this.procW;
    if (this.debugPhase !== undefined) this.phase = this.debugPhase;
    const phase = this.phase;
    const sitK = P.sit;

    this.root.updateMatrixWorld(true);
    const rootQ = this.root.getWorldQuaternion(new THREE.Quaternion());

    // Дельты поворотов в системе координат персонажа (лицом к +Z, вверх +Y).
    // Для свисающих конечностей «вперёд» = отрицательный поворот вокруг X.
    const limb = (a, y = 0, z = 0) => new THREE.Quaternion().setFromEuler(new THREE.Euler(-a, y, z, 'YXZ'));
    const spineQ = (a, y = 0) => new THREE.Quaternion().setFromEuler(new THREE.Euler(a, y, 0, 'YXZ'));

    const breathe = Math.sin(this.time * 1.6) * 0.012;
    const s = Math.sin(phase);
    const D = {};

    // Ноги
    for (const [side, ph] of [['Left', phase], ['Right', phase + Math.PI]]) {
      const sw = Math.sin(ph);
      const swingFwd = sw * P.swing;
      const bend = Math.max(0, Math.cos(ph - 0.35)) * P.knee + Math.max(0, -sw) * 0.12 * P.knee;
      const thigh = swingFwd + 1.5 * sitK;
      const shin = (swingFwd - bend) * (1 - sitK) + 0.02 * sitK;
      const foot = (-swingFwd * 0.35 + bend * 0.25) * (1 - sitK);
      const sg = side === 'Left' ? 1 : -1;
      const spread = sitK * -0.06 * sg + sg * this.legIn * (1 - sitK);
      D[side + 'UpLeg'] = limb(thigh, 0, spread);
      D[side + 'Leg'] = limb(shin);
      D[side + 'Foot'] = limb(foot);
    }

    // Руки (противофаза с ногами)
    // Модель в А-позе: руки в покое отведены от тела, поэтому прижимаем их (inward)
    for (const [side, ph, sign] of [['Left', phase + Math.PI, 1], ['Right', phase, -1]]) {
      const sw = Math.sin(ph);
      const armFwd = sw * P.armSwing + P.armsFwd * 0.55;
      // локоть сгибается сильнее, когда рука идёт вперёд
      const elbow = P.elbow * (0.55 + 0.45 * Math.max(0, sw)) + P.armsFwd * 0.75;
      const inward = -sign * (this.armIn - P.armsFwd * 0.12 - P.elbow * 0.04);
      D[side + 'Arm'] = limb(armFwd, 0, inward);
      D[side + 'ForeArm'] = limb(armFwd + elbow, 0, sign * this.foreIn);
      D[side + 'Hand'] = limb(armFwd + elbow * 0.8, 0, 0);
      D[side + 'Shoulder'] = limb(0, 0, sign * 0.05);
    }

    // Корпус
    const lean = P.lean;
    D.Hips = spineQ(lean * 0.4, -s * P.twist * 0.55);
    D.Spine = spineQ(lean * 0.7 + breathe, s * P.twist * 0.4);
    D.Spine1 = spineQ(lean * 0.9 + breathe, s * P.twist * 0.5);
    D.Spine2 = spineQ(lean + breathe * 1.5, s * P.twist * 0.6);
    D.Neck = spineQ(lean * 0.4 - 0.02 * P.armsFwd);
    D.Head = spineQ(-0.02 + P.armsFwd * 0.12);

    // Применяем сверху вниз по иерархии
    const tmpQ = new THREE.Quaternion();
    const parentQ = new THREE.Quaternion();
    const wantW = new THREE.Quaternion();
    for (const name of BONE_ORDER) {
      const bone = this.bones[name];
      const delta = D[name];
      if (!bone || !delta) continue;
      bone.parent.getWorldQuaternion(parentQ);
      wantW.copy(rootQ).multiply(delta).multiply(this.restQ[name]);
      tmpQ.copy(parentQ).invert().multiply(wantW);
      bone.quaternion.slerp(tmpQ, w);
      bone.updateMatrixWorld(true);
    }

    // Высота таза: покачивание при ходьбе / посадка
    const hips = this.bones.Hips;
    const bob = Math.abs(Math.cos(phase)) * P.bob - P.bob * 0.5;
    const target = this.restHips.clone();
    target.y += bob - 0.43 * sitK;
    target.z -= 0.04 * sitK;
    const local = hips.parent.worldToLocal(this.root.localToWorld(target));
    hips.position.lerp(local, w);
    hips.updateMatrixWorld(true);
  }

  updateFace(dt) {
    this.blinkT -= dt;
    let blink = 0;
    if (this.blinkT < 0.16) blink = Math.sin(clamp(1 - this.blinkT / 0.16, 0, 1) * Math.PI);
    if (this.blinkT < 0) this.blinkT = 2 + Math.random() * 3.5;
    const smile = clamp((state.needs.mood - 45) / 100, 0, 0.45);
    for (const m of this.meshes) {
      const d = m.morphTargetDictionary;
      if (!d) continue;
      const inf = m.morphTargetInfluences;
      if (d.eyeBlinkLeft !== undefined) inf[d.eyeBlinkLeft] = blink;
      if (d.eyeBlinkRight !== undefined) inf[d.eyeBlinkRight] = blink;
      if (d.mouthSmile !== undefined) inf[d.mouthSmile] = this.smileOverride ?? smile;
      if (d.jawOpen !== undefined) inf[d.jawOpen] = this.jawOpen || 0;
    }
  }
}

/* =====================================================================
   МИР
   ===================================================================== */
const world = {
  colliders: [],     // [minX, maxX, minZ, maxZ]
  occluders: [],     // меши, которые не должны закрывать камеру
  interactables: [],
  lamps: [],
  windows: [],
  sun: null,
  hemi: null,
  shower: null,
  rings: [],
};

const mats = {};
const mat = (color, opts = {}) => {
  const key = color + JSON.stringify(opts);
  return (mats[key] ??= new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0, ...opts }));
};

function box(w, h, d, color, x, y, z, o = {}) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), o.material || mat(color, o.mat));
  m.position.set(x, y, z);
  m.castShadow = o.cast !== false;
  m.receiveShadow = o.receive !== false;
  gameScene.add(m);
  if (o.collide) world.colliders.push([x - w / 2, x + w / 2, z - d / 2, z + d / 2]);
  if (o.occlude) world.occluders.push(m);
  return m;
}
function cyl(rt, rb, h, color, x, y, z, seg = 16, o = {}) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), mat(color, o.mat));
  m.position.set(x, y, z);
  m.castShadow = true; m.receiveShadow = true;
  gameScene.add(m);
  return m;
}

function addInteractable(def) {
  def.stand = new THREE.Vector3(def.stand[0], 0, def.stand[1]);
  world.interactables.push(def);
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.28, 0.36, 32).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.6, depthWrite: false })
  );
  ring.position.set(def.stand.x, 0.045, def.stand.z);
  gameScene.add(ring);
  world.rings.push({ ring, def });
}

function buildWorld() {
  const scene = gameScene;
  scene.background = new THREE.Color(0x9ccfff);
  scene.fog = new THREE.Fog(0x9ccfff, 40, 120);

  world.hemi = new THREE.HemisphereLight(0xcfe6ff, 0x6b6a55, 0.6);
  scene.add(world.hemi);

  world.sun = new THREE.DirectionalLight(0xfff1d6, 2.2);
  world.sun.castShadow = true;
  world.sun.shadow.mapSize.set(2048, 2048);
  const sc = world.sun.shadow.camera;
  sc.left = -22; sc.right = 22; sc.top = 22; sc.bottom = -22; sc.near = 1; sc.far = 120;
  world.sun.shadow.bias = -0.0004;
  world.sun.shadow.normalBias = 0.03;
  scene.add(world.sun, world.sun.target);

  // --- Земля
  const grass = new THREE.Mesh(new THREE.PlaneGeometry(300, 300), mat(0x5d9c4a, { roughness: 1 }));
  grass.rotation.x = -Math.PI / 2;
  grass.receiveShadow = true;
  scene.add(grass);

  // --- Дом: пол, стены
  const HX = 6, HZ = 4.5, WH = 2.9, T = 0.2;
  box(HX * 2 + T * 2, 0.1, HZ * 2 + T * 2, 0xb98b5e, 0, -0.03, 0, { cast: false }); // деревянный пол (верх на y=0.02)
  const wallC = 0xeee6da;
  box(HX * 2 + T * 2, WH, T, wallC, 0, WH / 2, -HZ - T / 2, { collide: true, occlude: true });         // задняя
  box(T, WH, HZ * 2 + T * 2, wallC, -HX - T / 2, WH / 2, 0, { collide: true, occlude: true });         // левая
  box(T, WH, HZ * 2 + T * 2, wallC, HX + T / 2, WH / 2, 0, { collide: true, occlude: true });          // правая
  // передняя стена с дверным проёмом (x ∈ [-1, 1])
  box(HX - 1 + T, WH, T, wallC, -(HX + 1) / 2 - T / 2, WH / 2, HZ + T / 2, { collide: true, occlude: true });
  box(HX - 1 + T, WH, T, wallC, (HX + 1) / 2 + T / 2, WH / 2, HZ + T / 2, { collide: true, occlude: true });
  box(2, WH - 2.2, T, wallC, 0, 2.2 + (WH - 2.2) / 2, HZ + T / 2, { occlude: true });
  // плинтус
  box(HX * 2, 0.1, 0.03, 0xffffff, 0, 0.05, -HZ + 0.015, { cast: false });
  box(0.03, 0.1, HZ * 2, 0xffffff, -HX + 0.015, 0.05, 0, { cast: false });
  box(0.03, 0.1, HZ * 2, 0xffffff, HX - 0.015, 0.05, 0, { cast: false });
  // крыльцо и дорожка
  box(3, 0.1, 1.2, 0xbdbdbd, 0, 0.0, HZ + 0.7, { cast: false });
  box(1.6, 0.04, 8, 0xc9c1b4, 0, 0.0, HZ + 5.2, { cast: false });
  // окна (стекло, ночью светятся)
  const winMat = new THREE.MeshStandardMaterial({ color: 0xaad4ff, roughness: 0.1, metalness: 0.2, emissive: 0x000000, transparent: true, opacity: 0.55 });
  world.windows.push(winMat);
  const addWindow = (x, y, z, w, h, ry) => {
    const g = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.05), winMat);
    g.position.set(x, y, z); g.rotation.y = ry; scene.add(g);
    const f = new THREE.Mesh(new THREE.BoxGeometry(w + 0.12, h + 0.12, 0.04), mat(0xffffff));
    f.position.copy(g.position); f.rotation.y = ry; scene.add(f);
    f.position.add(new THREE.Vector3(Math.sin(ry), 0, Math.cos(ry)).multiplyScalar(-0.01));
  };
  addWindow(-3.6, 1.6, HZ - 0.01, 1.8, 1.1, Math.PI);
  addWindow(3.6, 1.6, HZ - 0.01, 1.8, 1.1, Math.PI);
  addWindow(-2.5, 1.6, -HZ + 0.01, 1.4, 1.0, 0);
  addWindow(-HX + 0.01, 1.6, 2.2, 1.6, 1.1, Math.PI / 2);
  addWindow(HX - 0.01, 1.6, -0.4, 1.6, 1.1, -Math.PI / 2);

  // ---- Ковёр
  box(4, 0.02, 3, 0x7d5a82, -0.5, 0.03, 0.6, { cast: false });

  // ---- Кухня (задняя стена слева)
  box(0.9, 1.95, 0.75, 0xf2f4f7, -5.45, 0.975, -4.0, { collide: true });        // холодильник
  box(0.05, 0.6, 0.05, 0x999999, -5.0, 1.3, -3.6, { cast: false });
  box(3.2, 0.9, 0.65, 0xd9d2c6, -3.1, 0.45, -4.08, { collide: true });          // тумба
  box(3.3, 0.05, 0.7, 0x4b4b52, -3.1, 0.92, -4.06, { cast: false });            // столешница
  box(0.6, 0.02, 0.45, 0x2a2a2e, -2.4, 0.95, -4.05, { cast: false });           // плита
  box(3.2, 0.7, 0.35, 0xc8bfae, -3.1, 1.95, -4.25);                             // верхние шкафы
  // стол с едой
  box(1.4, 0.06, 0.9, 0x9b6b43, -4.0, 0.75, -1.9, { collide: false });
  for (const [dx, dz] of [[-0.6, -0.38], [0.6, -0.38], [-0.6, 0.38], [0.6, 0.38]]) box(0.06, 0.75, 0.06, 0x6e4a2c, -4.0 + dx, 0.375, -1.9 + dz);
  world.colliders.push([-4.75, -3.25, -2.4, -1.4]);
  cyl(0.14, 0.14, 0.03, 0xffffff, -4.0, 0.79, -1.9, 20);
  cyl(0.05, 0.05, 0.08, 0xff6b4d, -4.0, 0.83, -1.9, 14);

  // ---- Кровать (правый верхний угол)
  box(2.1, 0.3, 2.3, 0x7a5236, 4.7, 0.15, -3.2, { collide: true });
  box(2.0, 0.22, 2.2, 0xf0f0f5, 4.7, 0.41, -3.2);
  box(2.1, 0.9, 0.12, 0x7a5236, 4.7, 0.65, -4.38);
  box(0.8, 0.14, 0.45, 0xffffff, 4.2, 0.59, -3.95);
  box(0.8, 0.14, 0.45, 0xffffff, 5.2, 0.59, -3.95);
  box(2.0, 0.08, 0.45, 0xe86f8c, 4.7, 0.56, -2.3);   // одеяло (только у ног)
  box(0.5, 0.55, 0.45, 0x6e4a2c, 3.25, 0.28, -4.05, { collide: true }); // тумбочка

  // ---- Диван и ТВ (левая стена)
  box(1.0, 0.45, 2.2, 0x4d6fa8, -2.7, 0.225, 0.6, { collide: true });
  box(0.28, 0.5, 2.2, 0x4d6fa8, -2.2, 0.62, 0.6);
  box(1.0, 0.65, 0.28, 0x4d6fa8, -2.7, 0.55, -0.4);
  box(1.0, 0.65, 0.28, 0x4d6fa8, -2.7, 0.55, 1.6);
  box(0.5, 0.35, 1.6, 0x365784, -4.2, 0.18, 0.6, { cast: true }).position.y = 0.2;       // журнальный столик
  world.colliders.push([-4.5, -3.9, -0.3, 1.5]);
  box(0.4, 0.55, 2.0, 0x3b3b40, -5.7, 0.28, 0.6, { collide: true });                       // тумба ТВ
  const tvScreen = box(0.06, 0.8, 1.4, 0x0b0b10, -5.7, 1.0, 0.6, {
    material: new THREE.MeshStandardMaterial({ color: 0x0b0b10, emissive: 0x2a5fff, emissiveIntensity: 0.0, roughness: 0.3 }),
  });
  world.tv = tvScreen;

  // ---- Рабочий стол и компьютер (задняя стена, центр)
  box(2.0, 0.06, 0.85, 0xc9a77a, 0.8, 0.75, -4.0, { collide: false });
  box(0.06, 0.75, 0.8, 0x8c6c44, -0.15, 0.375, -4.0);
  box(0.06, 0.75, 0.8, 0x8c6c44, 1.75, 0.375, -4.0);
  world.colliders.push([-0.2, 1.8, -4.4, -3.55]);
  box(0.9, 0.5, 0.04, 0x15151a, 0.8, 1.1, -4.15, {
    material: new THREE.MeshStandardMaterial({ color: 0x101018, emissive: 0x3a7bd5, emissiveIntensity: 0.35, roughness: 0.3 }),
  });
  box(0.1, 0.2, 0.1, 0x333333, 0.8, 0.88, -4.15);
  box(0.45, 0.02, 0.15, 0x222228, 0.8, 0.79, -3.8);
  // стул
  box(0.5, 0.06, 0.5, 0x2e2e36, 0.8, 0.43, -3.05);
  box(0.5, 0.55, 0.06, 0x2e2e36, 0.8, 0.75, -2.8);
  cyl(0.04, 0.04, 0.4, 0x555555, 0.8, 0.2, -3.05, 8);

  // ---- Душ (правый нижний угол)
  box(1.5, 0.08, 1.9, 0xcfd8dc, 5.2, 0.06, 3.4, { cast: false });
  const glass = new THREE.MeshStandardMaterial({ color: 0xbfe6ff, transparent: true, opacity: 0.28, roughness: 0.05, metalness: 0.1 });
  box(1.5, 2.1, 0.04, 0, 5.2, 1.05, 2.42, { material: glass, cast: false });
  world.colliders.push([4.45, 5.95, 2.38, 2.46]);
  box(0.04, 2.1, 1.9, 0, 4.47, 1.05, 3.4, { material: glass, cast: false });
  world.colliders.push([4.45, 4.5, 2.45, 4.4]);
  cyl(0.02, 0.02, 0.5, 0xb0b0b0, 5.85, 2.0, 3.4, 8);
  cyl(0.14, 0.14, 0.03, 0xc8c8c8, 5.7, 2.25, 3.4, 16);
  // раковина/зеркало рядом с душем
  box(0.9, 0.85, 0.5, 0xf4f4f4, 3.0, 0.43, 4.1, { collide: true });
  box(0.8, 0.8, 0.03, 0xb8e0ff, 3.0, 1.55, 4.38, { cast: false });

  // капли воды
  {
    const N = 160;
    const g = new THREE.BufferGeometry();
    const pos = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = 5.7 - Math.random() * 0.9 - 0.1;
      pos[i * 3 + 1] = Math.random() * 2.2;
      pos[i * 3 + 2] = 3.4 + (Math.random() - 0.5) * 0.7;
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xaee3ff, size: 0.035, transparent: true, opacity: 0.85 }));
    pts.visible = false;
    pts.frustumCulled = false;
    scene.add(pts);
    world.shower = pts;
  }

  // ---- Декор
  cyl(0.18, 0.14, 0.3, 0xb5651d, 5.5, 0.15, -0.8);
  cyl(0.02, 0.02, 0.6, 0x3a7d34, 5.5, 0.6, -0.8, 6);
  const leaves = new THREE.Mesh(new THREE.SphereGeometry(0.4, 12, 10), mat(0x3d8b37));
  leaves.position.set(5.5, 1.0, -0.8); leaves.castShadow = true; scene.add(leaves);
  box(0.8, 0.6, 0.03, 0xe8c36a, 0.8, 1.9, -4.38, { cast: false });  // картина
  box(0.6, 0.8, 0.03, 0x6aa9e8, -2.3, 2.0, -4.38, { cast: false });
  // торшер
  cyl(0.02, 0.02, 1.5, 0x333333, -5.4, 0.75, 3.8, 6);
  const shade = cyl(0.22, 0.3, 0.3, 0xfff0cf, -5.4, 1.6, 3.8, 16, { mat: { emissive: 0xffd9a0, emissiveIntensity: 0.0 } });
  world.lampShade = shade;

  // ---- Освещение внутри дома (ночью)
  for (const [x, y, z] of [[-3, 2.5, 0], [3, 2.5, 0], [0, 2.5, -2.5], [-5.2, 1.7, 3.6]]) {
    const l = new THREE.PointLight(0xffd9a8, 0, 9, 1.6);
    l.position.set(x, y, z);
    scene.add(l);
    world.lamps.push(l);
  }

  // ---- Участок: забор
  const FX = 15, FZ0 = -11, FZ1 = 14;
  const fenceMat = 0xf2efe6;
  const fenceSeg = (x0, z0, x1, z1) => {
    const len = Math.hypot(x1 - x0, z1 - z0);
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const horiz = Math.abs(z1 - z0) < 0.01;
    box(horiz ? len : 0.08, 0.9, horiz ? 0.08 : len, fenceMat, cx, 0.5, cz, { collide: true, cast: true });
    for (let i = 0; i <= len; i += 1.2) {
      const px = horiz ? x0 + i : x0, pz = horiz ? z0 : z0 + i;
      box(0.12, 1.1, 0.12, 0xd9d4c5, px, 0.55, pz, { cast: false });
    }
  };
  fenceSeg(-FX, FZ0, FX, FZ0);
  fenceSeg(-FX, FZ0, -FX, FZ1);
  fenceSeg(FX, FZ0, FX, FZ1);
  fenceSeg(-FX, FZ1, -1.2, FZ1);
  fenceSeg(1.2, FZ1, FX, FZ1);

  // ---- Дорога
  box(300, 0.03, 8, 0x3a3b40, 0, 0.0, 19, { cast: false });
  box(300, 0.04, 2, 0xb5b5b0, 0, 0.0, 14.8 + 0.2, { cast: false });
  for (let x = -60; x < 60; x += 4) box(1.8, 0.04, 0.16, 0xf5f5f5, x, 0.02, 19, { cast: false });
  box(1.6, 0.04, 2.0, 0xc9c1b4, 0, 0.0, 15.2, { cast: false });
  // машина
  const car = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.7, 1.8), mat(0xc0392b, { roughness: 0.4, metalness: 0.3 }));
  body.position.y = 0.55; body.castShadow = true;
  const cab = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.6, 1.6), mat(0xa93226, { roughness: 0.4, metalness: 0.3 }));
  cab.position.set(-0.2, 1.15, 0); cab.castShadow = true;
  car.add(body, cab);
  for (const [x, z] of [[-1.3, 0.9], [1.3, 0.9], [-1.3, -0.9], [1.3, -0.9]]) {
    const wh = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.25, 16), mat(0x111111));
    wh.rotation.x = Math.PI / 2; wh.position.set(x, 0.32, z); wh.castShadow = true; car.add(wh);
  }
  car.position.set(8, 0, 21);
  scene.add(car);
  world.colliders.push([5.9, 10.1, 20.1, 21.9]);

  // ---- Деревья
  const tree = (x, z, s = 1) => {
    cyl(0.18 * s, 0.25 * s, 1.8 * s, 0x6b4a2b, x, 0.9 * s, z, 8);
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.5 * s, 1), mat(0x3f8f3a, { flatShading: true }));
    crown.position.set(x, 2.8 * s, z); crown.castShadow = true; crown.receiveShadow = true; scene.add(crown);
    world.colliders.push([x - 0.3 * s, x + 0.3 * s, z - 0.3 * s, z + 0.3 * s]);
  };
  [[-10, 6], [11, 8], [-11, -6], [12, -7], [-8, 11], [9, 12], [-13, 1], [13, 2]].forEach(([x, z]) => tree(x, z, 0.9 + Math.random() * 0.4));
  for (let i = 0; i < 60; i++) {
    const a = Math.random() * Math.PI * 2, r = 30 + Math.random() * 40;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (z > 12 && z < 26) continue;
    tree(x, z, 1 + Math.random() * 0.8);
  }

  // ---- Соседние дома
  const neighbor = (x, z, c, w = 9, d = 7) => {
    box(w, 3.4, d, c, x, 1.7, z, { collide: true });
    const roof = new THREE.Mesh(new THREE.ConeGeometry(Math.max(w, d) * 0.78, 2.4, 4), mat(0x7a3b2e));
    roof.rotation.y = Math.PI / 4; roof.position.set(x, 4.6, z); roof.scale.set(w / Math.max(w, d), 1, d / Math.max(w, d));
    roof.castShadow = true; scene.add(roof);
  };
  neighbor(-34, -4, 0xd9c7a1); neighbor(34, 2, 0xa7c0cf); neighbor(-34, 36, 0xe0b9a8); neighbor(30, 38, 0xc8d6a8);

  // почтовый ящик
  cyl(0.04, 0.04, 1.0, 0x555555, 1.8, 0.5, 13.2, 6);
  box(0.4, 0.25, 0.25, 0x2e6fd1, 1.8, 1.1, 13.2);

  // ---- Интерактивные объекты
  addInteractable({
    id: 'fridge', label: 'Поесть', stand: [-5.45, -3.0], yaw: Math.PI,
    activity: { kind: 'eat', title: 'Ест…', duration: 6, posture: 'stand', total: { hunger: 55, mood: 6 }, cost: 0 },
  });
  addInteractable({
    id: 'shower', label: 'Принять душ', stand: [5.15, 3.4], yaw: Math.PI / 2,
    activity: { kind: 'shower', title: 'Принимает душ…', duration: 6, posture: 'stand', total: { hygiene: 100, mood: 8 } },
  });
  addInteractable({
    id: 'sofa', label: 'Посмотреть телевизор', stand: [-2.75, 0.6], yaw: -Math.PI / 2,
    activity: { kind: 'tv', title: 'Смотрит телевизор', posture: 'sit', arms: 'relax', seat: [-2.78, 0.6], seatY: 0.0, rates: { mood: 0.55, energy: 0.0, hunger: -0.02 } },
  });
  addInteractable({
    id: 'desk', label: 'Поработать за компьютером', stand: [0.8, -3.05], yaw: Math.PI,
    activity: { kind: 'work', title: 'Работает', posture: 'sit', arms: 'work', seat: [0.8, -3.08], seatY: 0.0, rates: { money: 0.5, energy: -0.14, mood: -0.1, hunger: -0.03 } },
  });
  addInteractable({
    id: 'bed', label: 'Лечь спать', stand: [3.4, -2.2], yaw: 0,
    activity: { kind: 'sleep', title: 'Спит…', posture: 'lie', seat: [4.7, -3.0], timeScale: CONFIG.sleepTimeScale, rates: { energy: 0.4, hunger: -0.03, hygiene: -0.01, mood: 0.03 } },
  });
}

/* =====================================================================
   КОЛЛИЗИИ
   ===================================================================== */
function resolveCollisions(pos, r) {
  for (const [x0, x1, z0, z1] of world.colliders) {
    const cx = clamp(pos.x, x0, x1), cz = clamp(pos.z, z0, z1);
    let dx = pos.x - cx, dz = pos.z - cz;
    const d2 = dx * dx + dz * dz;
    if (d2 >= r * r) continue;
    if (d2 > 1e-8) {
      const d = Math.sqrt(d2), push = (r - d) / d;
      pos.x += dx * push; pos.z += dz * push;
    } else {
      // центр внутри коробки — выталкиваем по ближайшей стороне
      const opts = [[pos.x - x0 + r, -1, 0], [x1 - pos.x + r, 1, 0], [pos.z - z0 + r, 0, -1], [z1 - pos.z + r, 0, 1]];
      opts.sort((a, b) => a[0] - b[0]);
      pos.x += opts[0][1] * opts[0][0]; pos.z += opts[0][2] * opts[0][0];
    }
  }
  pos.x = clamp(pos.x, -95, 95);
  pos.z = clamp(pos.z, -95, 95);
}

/* =====================================================================
   ИГРОВАЯ ЛОГИКА
   ===================================================================== */
let player = null;
const camTarget = new THREE.Vector3();
const raycaster = new THREE.Raycaster();
let nearest = null;

function startGame() {
  state.name = ($('#name-input').value || '').trim() || 'Алиса';
  state.mode = 'game';
  $('#menu').classList.add('hidden');
  $('#hud').classList.remove('hidden');
  $('#hud-name').textContent = state.name;
  $('#click-hint').classList.remove('hidden');

  menuScene.remove(player.root);
  gameScene.add(player.root);
  player.root.position.set(0, 0, 2.2);
  player.root.rotation.set(0, Math.PI, 0);
  player.heading = Math.PI;
  cam.yaw = 0;       // камера сзади, смотрит на спину персонажа (персонаж смотрит на -Z)
  cam.pitch = 0.3;
  cam.dist = cam.targetDist = 4.2;
  toast('Добро пожаловать, ' + state.name + '! Загляни на кухню и в спальню.');
}

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function timeString() {
  const total = Math.floor(state.gameMinutes);
  const day = Math.floor(total / 1440) + 1;
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  return `День ${day} · ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
const hourOfDay = () => (state.gameMinutes % 1440) / 60;

function onInteractPressed() {
  if (state.mode !== 'game' || !player) return;
  const act = state.activity;
  if (act) {
    // Прервать продолжительные действия (сон, ТВ, работа); еда и душ идут до конца
    if (!act.def.activity.duration && act.phase === 'run') endActivity();
    return;
  }
  if (nearest) beginActivity(nearest);
}

function beginActivity(def) {
  const a = def.activity;
  const to = a.seat ? new THREE.Vector3(a.seat[0], 0, a.seat[1]) : def.stand.clone();
  state.activity = {
    def, phase: 'approach', t: 0, elapsed: 0,
    from: player.root.position.clone(), to,
    fromYaw: player.root.rotation.y, toYaw: def.yaw,
    applied: {},
  };
}

function endActivity() {
  const act = state.activity;
  if (!act) return;
  const a = act.def.activity;
  state.activity = { ...act, phase: 'leave', t: 0, from: player.root.position.clone(), to: act.def.stand.clone().add(new THREE.Vector3(Math.sin(act.def.yaw) * -0.6, 0, Math.cos(act.def.yaw) * -0.6)) };
  if (a.kind === 'sleep') toast('Ты проснулась');
}

function updateActivity(dt) {
  const act = state.activity;
  if (!act) { state.timeScale = 1; return false; }
  const a = act.def.activity;
  const root = player.root;
  act.t += dt;

  if (act.phase === 'approach') {
    const k = clamp(act.t / 0.7, 0, 1), e = k * k * (3 - 2 * k);
    root.position.lerpVectors(act.from, act.to, e);
    root.rotation.y = act.fromYaw + angDiff(act.fromYaw, act.toYaw) * e;
    player.heading = root.rotation.y;
    player.update(dt, k < 1, k < 1 ? 1.4 : 0, k < 1 ? 'walk' : 'idle');
    if (k >= 1) {
      act.phase = 'run'; act.t = 0;
      player.posture = a.posture;
      player.armsMode = a.arms;
      if (a.posture === 'lie') {
        root.rotation.set(-Math.PI / 2, act.toYaw, 0, 'YXZ');
        root.position.set(a.seat[0], 0.66, a.seat[1] + 0.55);
        player.idle?.setEffectiveWeight(1);
      }
      if (a.kind === 'tv') world.tv.material.emissiveIntensity = 0.9;
      if (a.kind === 'shower') world.shower.visible = true;
      if (a.kind === 'sleep') toast('Спокойной ночи…  (E — проснуться)');
    }
    return true;
  }

  if (act.phase === 'run') {
    state.timeScale = a.timeScale || 1;
    act.elapsed += dt;
    const dtMin = dt * CONFIG.minutesPerSecond * state.timeScale;
    if (a.duration) {
      // разовое действие: распределяем эффект по времени
      const frac = clamp(act.elapsed / a.duration, 0, 1);
      for (const [n, total] of Object.entries(a.total)) {
        const part = total * frac - (act.applied[n] || 0);
        act.applied[n] = (act.applied[n] || 0) + part;
        state.needs[n] = clamp(state.needs[n] + part, 0, 100);
      }
      $('#activity-fill').style.width = (frac * 100) + '%';
      if (a.kind === 'eat') player.jawOpen = 0.12 + 0.12 * Math.abs(Math.sin(act.elapsed * 7));
      if (frac >= 1) endActivity();
    } else {
      for (const [n, r] of Object.entries(a.rates || {})) {
        if (n === 'money') state.money += r * dtMin;
        else state.needs[n] = clamp(state.needs[n] + r * dtMin, 0, 100);
      }
      $('#activity-fill').style.width = '100%';
      if (a.kind === 'sleep' && state.needs.energy >= 100) endActivity();
      if (a.kind === 'work' && state.needs.energy <= 3) { toast('Слишком устала, чтобы работать'); endActivity(); }
    }
    player.update(dt, false, 0, 'idle');
    return true;
  }

  if (act.phase === 'leave') {
    state.timeScale = 1;
    if (act.t === dt) {
      // первый кадр фазы: выпрямляемся
      player.posture = 'stand';
      player.jawOpen = 0;
      world.tv.material.emissiveIntensity = 0;
      world.shower.visible = false;
      root.rotation.set(0, act.def.yaw, 0);
      root.position.copy(act.from);
      if (a.posture === 'lie') { act.from = act.to.clone(); root.position.copy(act.to); }
    }
    const k = clamp(act.t / 0.5, 0, 1);
    root.position.lerpVectors(act.from, act.to, k);
    player.update(dt, false, 0, 'idle');
    if (k >= 1) { state.activity = null; player.posture = 'stand'; }
    return true;
  }
  return false;
}

let lowWarned = {};
const WARN = { hunger: 'Ты проголодалась', energy: 'Ты очень устала', hygiene: 'Нужно принять душ', mood: 'У тебя плохое настроение' };

function tickNeeds(dt) {
  const act = state.activity;
  const sleeping = act?.def.activity.kind === 'sleep' && act.phase === 'run';
  const dtMin = dt * CONFIG.minutesPerSecond * (sleeping ? CONFIG.sleepTimeScale : 1);
  state.gameMinutes += dtMin;

  if (!(act && act.phase === 'run')) {
    const n = state.needs;
    n.hunger -= 0.07 * dtMin;
    n.energy -= 0.05 * dtMin;
    n.hygiene -= 0.04 * dtMin;
    n.mood -= 0.03 * dtMin;
    if (n.hunger < 20 || n.energy < 20 || n.hygiene < 20) n.mood -= 0.05 * dtMin;
  }
  for (const k in state.needs) {
    state.needs[k] = clamp(state.needs[k], 0, 100);
    if (state.needs[k] < 20 && !lowWarned[k]) { lowWarned[k] = true; toast('⚠ ' + WARN[k]); }
    if (state.needs[k] > 35) lowWarned[k] = false;
  }
}

function updateHud() {
  $('#hud-time').textContent = timeString();
  $('#hud-money').textContent = Math.floor(state.money);
  document.querySelectorAll('.need').forEach((el) => {
    const v = state.needs[el.dataset.need];
    el.querySelector('.need-fill').style.width = v + '%';
    el.classList.toggle('low', v < 20);
  });

  const act = state.activity;
  const running = act && act.phase === 'run';
  $('#activity').classList.toggle('hidden', !running);
  if (running) {
    $('#activity-title').textContent = act.def.activity.title;
    $('#activity-hint').textContent = act.def.activity.duration ? '' : 'E — закончить';
  }
  const showPrompt = !act && nearest;
  $('#prompt').classList.toggle('hidden', !showPrompt);
  if (showPrompt) $('#prompt-text').textContent = nearest.label;
}

/* ---------- День и ночь ---------- */
const skyDay = new THREE.Color(0x9ccfff), skyNight = new THREE.Color(0x0a1226), skyDusk = new THREE.Color(0xff9a6b);
const tmpC = new THREE.Color();
function updateSky() {
  const h = hourOfDay();
  const a = ((h - 6) / 12) * Math.PI;           // 6:00 восход, 18:00 закат
  const el = Math.sin(a);
  const day = clamp((el + 0.08) / 0.35, 0, 1);
  const dusk = clamp(1 - Math.abs(el) / 0.25, 0, 1) * (el > -0.2 ? 1 : 0);

  tmpC.copy(skyNight).lerp(skyDay, day).lerp(skyDusk, dusk * 0.55);
  gameScene.background.copy(tmpC);
  gameScene.fog.color.copy(tmpC);

  const pp = player.root.position;
  const sunDir = new THREE.Vector3(Math.cos(a) * 0.9, Math.max(el, 0.05) + 0.0, 0.5).normalize();
  if (el < 0) sunDir.set(-0.3, 0.8, 0.3).normalize(); // ночью — «луна» сверху
  world.sun.position.copy(pp).addScaledVector(sunDir, 45);
  world.sun.target.position.copy(pp);
  world.sun.intensity = el > 0 ? 3.0 * clamp(el * 2.0 + 0.35, 0.35, 1) : 0.28;
  world.sun.color.set(el > 0 ? (dusk > 0.3 ? 0xffb37a : 0xfff1d6) : 0x7d96ff);
  world.hemi.intensity = 0.12 + 0.9 * day;
  renderer.toneMappingExposure = 0.8 + 0.25 * day;

  const night = 1 - day;
  world.lamps.forEach((l) => { l.intensity = night * 14; });
  world.windows.forEach((m) => { m.emissive.set(0xffd27a); m.emissiveIntensity = night * 0.9; });
  world.lampShade.material.emissiveIntensity = night * 1.4;
}

/* ---------- Камера ---------- */
function updateCamera(dt) {
  cam.dist = damp(cam.dist, cam.targetDist, 8, dt);
  const target = player.root.position.clone();
  target.y += player.posture === 'lie' ? 0.9 : 1.35;
  camTarget.lerp(target, 1 - Math.exp(-14 * dt));

  const dir = new THREE.Vector3(
    Math.sin(cam.yaw) * Math.cos(cam.pitch),
    Math.sin(cam.pitch),
    Math.cos(cam.yaw) * Math.cos(cam.pitch)
  );
  // не даём стенам и деревьям закрывать обзор
  raycaster.set(camTarget, dir);
  raycaster.far = cam.dist + 0.3;
  const hit = raycaster.intersectObjects(world.occluders, false)[0];
  const d = hit ? Math.max(0.6, hit.distance - 0.25) : cam.dist;
  camera.position.copy(camTarget).addScaledVector(dir, d);
  if (camera.position.y < 0.15) camera.position.y = 0.15;
  camera.lookAt(camTarget);
}

/* ---------- Движение ---------- */
const moveDir = new THREE.Vector3();
function updatePlayer(dt) {
  if (updateActivity(dt)) return;

  const fx = -Math.sin(cam.yaw), fz = -Math.cos(cam.yaw);   // вперёд относительно камеры
  const rx = Math.cos(cam.yaw), rz = -Math.sin(cam.yaw);    // вправо
  let ix = 0, iz = 0;
  if (keys.KeyW || keys.ArrowUp) iz += 1;
  if (keys.KeyS || keys.ArrowDown) iz -= 1;
  if (keys.KeyD || keys.ArrowRight) ix += 1;
  if (keys.KeyA || keys.ArrowLeft) ix -= 1;

  moveDir.set(fx * iz + rx * ix, 0, fz * iz + rz * ix);
  const moving = moveDir.lengthSq() > 0.001;
  let mode = 'idle', speed = 0;
  if (moving) {
    moveDir.normalize();
    const tired = state.needs.energy < 8;
    const run = (keys.ShiftLeft || keys.ShiftRight) && !tired;
    mode = run ? 'run' : 'walk';
    speed = run ? CONFIG.runSpeed : CONFIG.walkSpeed * (tired ? 0.7 : 1);

    const targetHeading = Math.atan2(moveDir.x, moveDir.z);
    player.heading += angDiff(player.heading, targetHeading) * (1 - Math.exp(-12 * dt));
    player.root.rotation.y = player.heading;

    const p = player.root.position;
    p.x += moveDir.x * speed * dt;
    p.z += moveDir.z * speed * dt;
    resolveCollisions(p, CONFIG.playerRadius);
  }
  player.update(dt, moving, speed, mode);

  // ближайший объект для взаимодействия
  nearest = null;
  let best = 1.5;
  for (const it of world.interactables) {
    const d = Math.hypot(it.stand.x - player.root.position.x, it.stand.z - player.root.position.z);
    if (d < best) { best = d; nearest = it; }
  }
}

/* =====================================================================
   МЕНЮ
   ===================================================================== */
function buildMenuScene() {
  menuScene.add(new THREE.HemisphereLight(0xdde6ff, 0x3a2f4f, 0.7));
  const key = new THREE.DirectionalLight(0xfff0e0, 2.4);
  key.position.set(2.5, 3.5, 3.5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  menuScene.add(key);
  const rim = new THREE.DirectionalLight(0xff9ab0, 1.6);
  rim.position.set(-3, 2.5, -3);
  menuScene.add(rim);

  const floor = new THREE.Mesh(new THREE.CircleGeometry(1.4, 64), new THREE.MeshStandardMaterial({ color: 0x2a2540, roughness: 0.6, metalness: 0.2 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  menuScene.add(floor);
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.4, 1.46, 64).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xff7a8a }));
  ring.position.y = 0.002;
  menuScene.add(ring);
}

/* =====================================================================
   ЦИКЛ
   ===================================================================== */
const clock = new THREE.Clock();
let menuSpin = 0.4;

function frame() {
  requestAnimationFrame(frame);
  const dt = Math.min(clock.getDelta(), 0.05);

  if (state.mode === 'menu' && player) {
    menuSpin += dt * 0.35;
    player.root.rotation.y = 0.35 + Math.sin(menuSpin) * 0.5;
    player.update(dt, false, 0, 'idle');
    const aspect = window.innerWidth / window.innerHeight;
    const shift = window.innerWidth < 760 ? 0 : 0.9;
    camera.position.set(shift * 0.35, 1.15, aspect < 1 ? 5.2 : 3.4);
    camera.lookAt(-shift * (aspect < 1 ? 0.1 : 0.55), 0.95, 0);
    renderer.render(menuScene, camera);
  } else if (state.mode === 'game' && player) {
    updatePlayer(dt);
    tickNeeds(dt);
    updateSky();
    updateCamera(dt);
    updateHud();

    // кольца-маркеры
    const t = performance.now() / 1000;
    for (const { ring, def } of world.rings) {
      const near = nearest === def && !state.activity;
      ring.visible = !state.activity;
      ring.material.opacity = near ? 0.95 : 0.35 + 0.15 * Math.sin(t * 2.5);
      ring.scale.setScalar(near ? 1.15 + 0.08 * Math.sin(t * 6) : 1);
    }
    // капли душа
    if (world.shower.visible) {
      const arr = world.shower.geometry.attributes.position;
      for (let i = 0; i < arr.count; i++) {
        let y = arr.getY(i) - dt * 3.2;
        if (y < 0.05) y = 2.2;
        arr.setY(i, y);
      }
      arr.needsUpdate = true;
    }
    renderer.render(gameScene, camera);
  }
}

/* =====================================================================
   ЗАПУСК
   ===================================================================== */
function setLoading(p, text) {
  $('#loading-fill').style.width = Math.round(p * 100) + '%';
  if (text) $('#loading-text').textContent = text;
}

async function init() {
  buildMenuScene();
  buildWorld();

  const url = CONFIG.models.female;
  let fake = 0;
  const fakeTimer = setInterval(() => { fake = Math.min(0.9, fake + 0.02); setLoading(fake); }, 120);

  let gltf;
  try {
    gltf = await loader.loadAsync(url, (e) => {
      if (e.lengthComputable) { clearInterval(fakeTimer); setLoading((e.loaded / e.total) * 0.95); }
    });
  } catch (err) {
    clearInterval(fakeTimer);
    setLoading(0, 'Не удалось загрузить модель: ' + url + '. Открой игру через сервер (GitHub Pages), а не двойным кликом по файлу.');
    console.error(err);
    return;
  }
  clearInterval(fakeTimer);

  player = new Player(gltf);
  await player.loadExternalAnimations(CONFIG.externalAnims);
  menuScene.add(player.root);
  camTarget.set(0, 1.3, 0);

  setLoading(1, 'Готово');
  state.mode = 'menu';
  $('#loading').classList.add('hidden');
  $('#menu').classList.remove('hidden');

  frame();
}

$('#start-btn').addEventListener('click', startGame);
$('#name-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') startGame(); });
$('#card-female').addEventListener('click', () => { state.gender = 'female'; });

init();

// Для отладки из консоли браузера
window.__game = { state, cam, CONFIG, world, get player() { return player; }, THREE, startGame };
