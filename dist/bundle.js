// src/main.ts
import * as THREE6 from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}
function mirrorAutoSaveToLocalStorage(data, options) {
  if (data === void 0 || data === null) return;
  if (options.key) {
    writeLocalStorage(options.key, data);
  } else if (typeof data === "object" && !Array.isArray(data)) {
    for (const [k, v] of Object.entries(data)) {
      if (v !== void 0) writeLocalStorage(k, v);
    }
  }
}
async function persistAutoSaveResult(data, options) {
  if (data === void 0 || data === null) return;
  if (options.key) {
    await saveState(options.key, data);
  } else if (typeof data === "object" && !Array.isArray(data)) {
    await Promise.all(
      Object.entries(data).filter(([, v]) => v !== void 0).map(([k, v]) => saveState(k, v))
    );
  }
}
function registerAutoSave(callback, options = {}) {
  const storage = getPillowfort()?.storage;
  if (storage?.onAutoSave && !timedOutStorages.has(storage)) {
    return storage.onAutoSave(async (reason) => {
      const data = await callback(reason);
      if (timedOutStorages.has(storage)) {
        await persistAutoSaveResult(data, options);
        return void 0;
      }
      mirrorAutoSaveToLocalStorage(data, options);
      return data;
    }, options);
  }
  let disposed = false;
  const run = async (reason) => {
    if (disposed) return;
    try {
      const data = await callback(reason);
      await persistAutoSaveResult(data, options);
    } catch (error) {
      console.error("[web-kit] auto-save:", error);
    }
  };
  const abort = new AbortController();
  const listenerOpts = { signal: abort.signal };
  const doc = globalThis.document;
  const win = globalThis.window;
  doc?.addEventListener(
    "visibilitychange",
    () => {
      if (doc?.visibilityState === "hidden") void run("visibilitychange");
    },
    listenerOpts
  );
  win?.addEventListener("pagehide", () => void run("pagehide"), listenerOpts);
  const rawInterval = options.intervalMs ?? 1e4;
  let timer = null;
  if (Number.isFinite(rawInterval) && rawInterval > 0) {
    const clampedMs = Math.max(1e3, rawInterval);
    timer = setInterval(() => void run("interval"), clampedMs);
  }
  return () => {
    disposed = true;
    abort.abort();
    if (timer !== null) clearInterval(timer);
  };
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/scene.ts
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
var WATER_Y = 0;
var LEDGE_Y = 3.2;
var LEDGE_FRONT_Z = 5;
var PENGUIN_POS = new THREE.Vector3(0, LEDGE_Y, 7.6);
var AIM_BOUNDS = {
  minX: -18,
  maxX: 18,
  minZ: -34,
  maxZ: 2.2
};
function createWorldScene(canvas, icePropsScene) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: "high-performance"
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(9167615, 85e-4);
  const camera = new THREE.PerspectiveCamera(
    52,
    window.innerWidth / Math.max(1, window.innerHeight),
    0.5,
    240
  );
  const baseCamPos = new THREE.Vector3(0, 9.4, 15.2);
  const baseCamTarget = new THREE.Vector3(0, 1.4, -10.5);
  camera.position.copy(baseCamPos);
  camera.lookAt(baseCamTarget);
  const composer = new EffectComposer(renderer);
  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);
  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(Math.floor(window.innerWidth * 0.5), Math.floor(window.innerHeight * 0.5)),
    0.34,
    0.42,
    0.88
  );
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());
  const skyGeo = new THREE.SphereGeometry(160, 24, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color("#1374d6") },
      uMid: { value: new THREE.Color("#47c4ff") },
      uHorizon: { value: new THREE.Color("#c4f4ff") },
      uGround: { value: new THREE.Color("#0c4c8a") },
      uSunDir: { value: new THREE.Vector3(0.45, 0.42, -0.78).normalize() }
    },
    vertexShader: `
      varying vec3 vWorldDir;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 uZenith;
      uniform vec3 uMid;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      uniform vec3 uSunDir;
      varying vec3 vWorldDir;
      void main() {
        vec3 d = normalize(vWorldDir);
        float h = clamp(d.y, -1.0, 1.0);
        vec3 col;
        if (h >= 0.0) {
          vec3 low = mix(uHorizon, uMid, smoothstep(0.0, 0.28, h));
          col = mix(low, uZenith, pow(smoothstep(0.18, 0.95, h), 0.85));
        } else {
          col = mix(uHorizon, uGround, pow(max(-h, 1e-4), 0.45));
        }
        // Crisp polar sun halo
        float sunAmt = max(dot(d, uSunDir), 0.0);
        col += vec3(1.0, 0.96, 0.82) * pow(sunAmt, 48.0) * 0.55;
        col += vec3(1.0, 0.94, 0.80) * pow(sunAmt, 6.0) * 0.14;
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
  const skyDome = new THREE.Mesh(skyGeo, skyMat);
  scene.add(skyDome);
  const hemiLight = new THREE.HemisphereLight(14218751, 1797288, 1.35);
  scene.add(hemiLight);
  const sunLight = new THREE.DirectionalLight(16774885, 2.55);
  sunLight.position.set(18, 28, 16);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  sunLight.shadow.camera.near = 4;
  sunLight.shadow.camera.far = 70;
  sunLight.shadow.camera.left = -22;
  sunLight.shadow.camera.right = 22;
  sunLight.shadow.camera.top = 22;
  sunLight.shadow.camera.bottom = -22;
  sunLight.shadow.bias = -8e-4;
  scene.add(sunLight);
  const rimLight = new THREE.DirectionalLight(7071999, 0.75);
  rimLight.position.set(-16, 10, -24);
  scene.add(rimLight);
  const waterGeo = new THREE.PlaneGeometry(180, 150, 72, 64);
  waterGeo.rotateX(-Math.PI / 2);
  const waterMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uShallowColor: { value: new THREE.Color("#13c4f5") },
      uDeepColor: { value: new THREE.Color("#0758a8") },
      uFoamColor: { value: new THREE.Color("#e6fbff") },
      uSunDir: { value: new THREE.Vector3(0.45, 0.55, 0.45).normalize() },
      uFogColor: { value: new THREE.Color(9167615) },
      uFogDensity: { value: 85e-4 }
    },
    vertexShader: `
      uniform float uTime;
      varying vec3 vWorldPos;
      varying float vWave;
      void main() {
        vec3 p = position;
        float w1 = sin(p.x * 0.28 + uTime * 1.9 + p.z * 0.16) * 0.16;
        float w2 = cos(p.z * 0.34 - uTime * 1.45 - p.x * 0.12) * 0.12;
        float w3 = sin((p.x + p.z) * 0.52 + uTime * 2.5) * 0.06;
        p.y += w1 + w2 + w3;
        vWave = w1 + w2 + w3;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uShallowColor;
      uniform vec3 uDeepColor;
      uniform vec3 uFoamColor;
      uniform vec3 uSunDir;
      uniform vec3 uFogColor;
      uniform float uFogDensity;
      varying vec3 vWorldPos;
      varying float vWave;

      void main() {
        // Faceted low-poly water normal via screen-space derivatives
        vec3 dx = dFdx(vWorldPos);
        vec3 dy = dFdy(vWorldPos);
        vec3 N = normalize(cross(dx, dy));

        float distFactor = clamp((-vWorldPos.z + 4.0) / 48.0, 0.0, 1.0);
        vec3 baseCol = mix(uShallowColor, uDeepColor, distFactor);

        // Specular sun sparkle
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 H = normalize(uSunDir + V);
        float diff = max(dot(N, uSunDir), 0.0) * 0.45 + 0.55;
        float spec = pow(max(dot(N, H), 0.0), 36.0) * 0.55;

        // Wave crest + shoreline foam near glacier ledge (z ~ 5.0)
        float crest = smoothstep(0.18, 0.32, vWave);
        float shoreWave = sin(vWorldPos.x * 0.7 + uTime * 3.0) * 0.35;
        float shoreFoam = smoothstep(3.2, 4.9, vWorldPos.z + shoreWave) * 0.85;
        float sparkleLine = smoothstep(0.86, 0.98, sin(vWorldPos.x * 0.9 + uTime * 1.3) * cos(vWorldPos.z * 0.9 - uTime * 1.1));

        vec3 col = baseCol * diff + vec3(0.85, 0.97, 1.0) * spec;
        col = mix(col, uFoamColor, clamp(crest * 0.38 + shoreFoam + sparkleLine * 0.25, 0.0, 0.92));

        // Exponential squared fog matching scene.fog
        float depth = length(cameraPosition - vWorldPos);
        float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * depth * depth);
        col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
  const waterMesh = new THREE.Mesh(waterGeo, waterMaterial);
  waterMesh.position.set(0, WATER_Y, -34);
  waterMesh.receiveShadow = true;
  scene.add(waterMesh);
  const ledgeGroup = new THREE.Group();
  scene.add(ledgeGroup);
  const snowMat = new THREE.MeshStandardMaterial({
    color: 12575736,
    roughness: 0.8,
    metalness: 0,
    flatShading: true
  });
  const glacierIceMat = new THREE.MeshStandardMaterial({
    color: 6476279,
    roughness: 0.28,
    metalness: 0.05,
    flatShading: true
  });
  const deepIceMat = new THREE.MeshStandardMaterial({
    color: 2524607,
    roughness: 0.35,
    metalness: 0.05,
    flatShading: true
  });
  const cliffGeo = new THREE.BoxGeometry(36, 4.2, 11.5, 14, 3, 5);
  const cliffPos = cliffGeo.attributes.position;
  for (let i = 0; i < cliffPos.count; i++) {
    const x = cliffPos.getX(i);
    const y = cliffPos.getY(i);
    const z = cliffPos.getZ(i);
    if (z < -4.5) {
      const jag = Math.sin(x * 0.55) * 0.65 + Math.cos(x * 1.15) * 0.35;
      cliffPos.setZ(i, z + jag - (y < 0 ? 0.5 : 0));
    }
    if (y > 1.5 && Math.abs(x) > 3.5) {
      cliffPos.setY(i, y + Math.sin(x * 0.4 + z * 0.3) * 0.32);
    }
  }
  cliffGeo.computeVertexNormals();
  const glacierEdgeMesh = new THREE.Mesh(cliffGeo, glacierIceMat);
  glacierEdgeMesh.position.set(0, LEDGE_Y - 2.15, LEDGE_FRONT_Z + 5.75);
  glacierEdgeMesh.receiveShadow = true;
  glacierEdgeMesh.castShadow = true;
  ledgeGroup.add(glacierEdgeMesh);
  const snowCapGeo = new THREE.BoxGeometry(36.2, 0.55, 11.4, 14, 1, 5);
  const capPos = snowCapGeo.attributes.position;
  for (let i = 0; i < capPos.count; i++) {
    const x = capPos.getX(i);
    const z = capPos.getZ(i);
    if (z < -4.5) {
      const jag = Math.sin(x * 0.55) * 0.65 + Math.cos(x * 1.15) * 0.35;
      capPos.setZ(i, z + jag);
    }
  }
  snowCapGeo.computeVertexNormals();
  const snowCapMesh = new THREE.Mesh(snowCapGeo, snowMat);
  snowCapMesh.position.set(0, LEDGE_Y - 0.25, LEDGE_FRONT_Z + 5.75);
  snowCapMesh.receiveShadow = true;
  ledgeGroup.add(snowCapMesh);
  const ridgeGeo = new THREE.ConeGeometry(4.8, 6.2, 6);
  const leftRidge = new THREE.Mesh(ridgeGeo, deepIceMat);
  leftRidge.position.set(-14.5, LEDGE_Y + 1.8, 9.5);
  leftRidge.rotation.y = 0.4;
  leftRidge.receiveShadow = true;
  ledgeGroup.add(leftRidge);
  const rightRidge = new THREE.Mesh(ridgeGeo, deepIceMat);
  rightRidge.position.set(14.8, LEDGE_Y + 2.2, 10.2);
  rightRidge.rotation.y = -0.7;
  rightRidge.receiveShadow = true;
  ledgeGroup.add(rightRidge);
  const bergTemplate = icePropsScene.getObjectByName("Iceberg");
  const floeTemplate = icePropsScene.getObjectByName("IceFloe");
  const crateTemplate = icePropsScene.getObjectByName("GrenadeCrate");
  const floatingFloes = [];
  if (bergTemplate) {
    const bergPlacements = [
      { x: -34, z: -56, s: 3.1, ry: 0.4 },
      { x: -12, z: -64, s: 3.8, ry: 1.9 },
      { x: 16, z: -60, s: 3.4, ry: -0.8 },
      { x: 38, z: -52, s: 2.9, ry: 2.3 },
      { x: -46, z: -34, s: 2.4, ry: 1.1 },
      { x: 46, z: -32, s: 2.5, ry: -1.4 },
      { x: 0, z: -76, s: 4.6, ry: 0.2 }
    ];
    for (const bp of bergPlacements) {
      const b = bergTemplate.clone(true);
      b.position.set(bp.x, -0.35, bp.z);
      b.scale.setScalar(bp.s);
      b.rotation.y = bp.ry;
      scene.add(b);
    }
  }
  if (floeTemplate) {
    const floePlacements = [
      { x: -17.5, z: -8.5, s: 0.95 },
      { x: 18.2, z: -11, s: 1.05 },
      { x: -22, z: -24.5, s: 1.35 },
      { x: 23, z: -26, s: 1.25 },
      { x: -14, z: -37, s: 1.4 },
      { x: 13.5, z: -39, s: 1.3 },
      { x: 0.5, z: -44, s: 1.55 }
    ];
    floePlacements.forEach((fp, idx) => {
      const f = floeTemplate.clone(true);
      f.position.set(fp.x, -0.18, fp.z);
      f.scale.setScalar(fp.s);
      f.rotation.y = idx * 1.15;
      f.traverse((c) => {
        if (c.isMesh) {
          c.receiveShadow = true;
        }
      });
      scene.add(f);
      floatingFloes.push({
        mesh: f,
        baseY: -0.18,
        phase: idx * 1.3,
        speed: 1.4 + idx % 3 * 0.25,
        rotSpeed: (idx % 2 === 0 ? 1 : -1) * 0.06
      });
    });
  }
  if (crateTemplate) {
    const crate1 = crateTemplate.clone(true);
    crate1.position.set(2.35, LEDGE_Y, 8.2);
    crate1.rotation.y = -0.38;
    crate1.scale.setScalar(1.05);
    crate1.traverse((c) => {
      if (c.isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    scene.add(crate1);
    const crate2 = crateTemplate.clone(true);
    crate2.position.set(-2.65, LEDGE_Y, 8.6);
    crate2.rotation.y = 0.52;
    crate2.scale.setScalar(0.95);
    crate2.traverse((c) => {
      if (c.isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    scene.add(crate2);
  }
  const reticleGroup = new THREE.Group();
  reticleGroup.position.set(0, WATER_Y + 0.12, -14);
  scene.add(reticleGroup);
  const ringGeo = new THREE.RingGeometry(1.05, 1.42, 28);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 16771899,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    side: THREE.DoubleSide
  });
  const reticleRing = new THREE.Mesh(ringGeo, ringMat);
  reticleGroup.add(reticleRing);
  const outerGeo = new THREE.RingGeometry(2.15, 2.38, 32);
  outerGeo.rotateX(-Math.PI / 2);
  const outerMat = new THREE.MeshBasicMaterial({
    color: 16734751,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    side: THREE.DoubleSide
  });
  const reticleOuter = new THREE.Mesh(outerGeo, outerMat);
  reticleGroup.add(reticleOuter);
  const centerDotGeo = new THREE.CircleGeometry(0.32, 16);
  centerDotGeo.rotateX(-Math.PI / 2);
  const centerDot = new THREE.Mesh(
    centerDotGeo,
    new THREE.MeshBasicMaterial({
      color: 16777215,
      transparent: true,
      opacity: 0.95,
      depthWrite: false
    })
  );
  centerDot.position.y = 0.02;
  reticleGroup.add(centerDot);
  const ARC_DOT_COUNT = 12;
  const dotGeo = new THREE.IcosahedronGeometry(0.16, 0);
  const dotMat = new THREE.MeshBasicMaterial({
    color: 16773242,
    transparent: true,
    opacity: 0.85
  });
  const arcDots = new THREE.InstancedMesh(dotGeo, dotMat, ARC_DOT_COUNT);
  arcDots.frustumCulled = false;
  const tmpMat = new THREE.Matrix4();
  const tmpColor = new THREE.Color(16773242);
  for (let i = 0; i < ARC_DOT_COUNT; i++) {
    tmpMat.makeTranslation(0, -100, 0);
    arcDots.setMatrixAt(i, tmpMat);
    arcDots.setColorAt(i, tmpColor);
  }
  arcDots.instanceMatrix.needsUpdate = true;
  if (arcDots.instanceColor) arcDots.instanceColor.needsUpdate = true;
  scene.add(arcDots);
  const dummy = new THREE.Object3D();
  function updateCameraFraming() {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    const aspect = w / h;
    camera.aspect = aspect;
    camera.fov = aspect < 0.85 ? 64 : aspect < 1.15 ? 57 : 50;
    camera.updateProjectionMatrix();
  }
  updateCameraFraming();
  function resize() {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.setSize(w, h, false);
    composer.setSize(w, h);
    bloomPass.setSize(Math.floor(w * 0.5), Math.floor(h * 0.5));
    updateCameraFraming();
  }
  function update(dt, elapsed, shakeIntensity, fovKick) {
    waterMaterial.uniforms.uTime.value = elapsed;
    for (const f of floatingFloes) {
      f.mesh.position.y = f.baseY + Math.sin(elapsed * f.speed + f.phase) * 0.14;
      f.mesh.rotation.z = Math.sin(elapsed * f.speed * 0.7 + f.phase) * 0.035;
      f.mesh.rotation.y += f.rotSpeed * dt;
    }
    const pulse = 1 + Math.sin(elapsed * 7.5) * 0.08;
    reticleRing.scale.setScalar(pulse);
    reticleOuter.rotation.y = elapsed * 1.1;
    const sx = (Math.sin(elapsed * 63) * 0.65 + Math.cos(elapsed * 41) * 0.35) * shakeIntensity;
    const sy = (Math.cos(elapsed * 57) * 0.65 + Math.sin(elapsed * 37) * 0.35) * shakeIntensity;
    camera.position.set(baseCamPos.x + sx, baseCamPos.y + sy, baseCamPos.z);
    camera.lookAt(baseCamTarget.x + sx * 0.35, baseCamTarget.y + sy * 0.35, baseCamTarget.z);
    const aspect = window.innerWidth / Math.max(1, window.innerHeight);
    const baseFov = aspect < 0.85 ? 64 : aspect < 1.15 ? 57 : 50;
    const targetFov = baseFov + fovKick;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov = targetFov;
      camera.updateProjectionMatrix();
    }
  }
  function updateAimVisuals(start, target, flightTime, gravity, readyRatio) {
    reticleGroup.position.set(target.x, WATER_Y + 0.14, target.z);
    const ringMatRef = reticleRing.material;
    ringMatRef.color.setHex(readyRatio >= 1 ? 16771899 : 9300735);
    const vx = (target.x - start.x) / flightTime;
    const vz = (target.z - start.z) / flightTime;
    const vy = (target.y - start.y + 0.5 * gravity * flightTime * flightTime) / flightTime;
    for (let i = 0; i < ARC_DOT_COUNT; i++) {
      const frac = (i + 1) / (ARC_DOT_COUNT + 1);
      const t = frac * flightTime;
      const px = start.x + vx * t;
      const py = start.y + vy * t - 0.5 * gravity * t * t;
      const pz = start.z + vz * t;
      const s = 0.65 + Math.sin(frac * Math.PI) * 0.65;
      dummy.position.set(px, py, pz);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      arcDots.setMatrixAt(i, dummy.matrix);
    }
    arcDots.instanceMatrix.needsUpdate = true;
  }
  function dispose() {
    composer.dispose();
    renderer.dispose();
  }
  return {
    renderer,
    composer,
    bloomPass,
    scene,
    camera,
    baseCamPos,
    baseCamTarget,
    waterMaterial,
    reticleGroup,
    reticleRing,
    reticleOuter,
    arcDots,
    floatingFloes,
    glacierEdgeMesh,
    update,
    updateAimVisuals,
    resize,
    dispose
  };
}

// src/vfx.ts
import * as THREE2 from "three";
var VfxSystem = class {
  firePool = [];
  smokePool = [];
  splashPool = [];
  fireInstanced;
  smokeInstanced;
  splashInstanced;
  rings = [];
  flashLights = [];
  snowPoints;
  snowPositions;
  dummy = new THREE2.Object3D();
  colorFireA = new THREE2.Color(16774507);
  colorFireB = new THREE2.Color(16734994);
  colorSmokeA = new THREE2.Color(4078408);
  colorSmokeB = new THREE2.Color(10265779);
  colorSplashA = new THREE2.Color(15269119);
  colorSplashB = new THREE2.Color(2672639);
  tmpColor = new THREE2.Color();
  fireCursor = 0;
  smokeCursor = 0;
  splashCursor = 0;
  ringCursor = 0;
  lightCursor = 0;
  constructor(scene) {
    const FIRE_CAP = 180;
    const fireGeo = new THREE2.IcosahedronGeometry(0.55, 0);
    const fireMat = new THREE2.MeshBasicMaterial({
      color: 16777215,
      toneMapped: false
    });
    this.fireInstanced = new THREE2.InstancedMesh(fireGeo, fireMat, FIRE_CAP);
    this.fireInstanced.frustumCulled = false;
    this.initPool(this.firePool, this.fireInstanced, FIRE_CAP, this.colorFireA);
    scene.add(this.fireInstanced);
    const SMOKE_CAP = 140;
    const smokeGeo = new THREE2.DodecahedronGeometry(0.62, 0);
    const smokeMat = new THREE2.MeshStandardMaterial({
      color: 16777215,
      roughness: 0.92,
      metalness: 0,
      flatShading: true
    });
    this.smokeInstanced = new THREE2.InstancedMesh(smokeGeo, smokeMat, SMOKE_CAP);
    this.smokeInstanced.frustumCulled = false;
    this.initPool(this.smokePool, this.smokeInstanced, SMOKE_CAP, this.colorSmokeA);
    scene.add(this.smokeInstanced);
    const SPLASH_CAP = 140;
    const splashGeo = new THREE2.OctahedronGeometry(0.32, 0);
    const splashMat = new THREE2.MeshStandardMaterial({
      color: 16777215,
      roughness: 0.25,
      metalness: 0.05,
      flatShading: true
    });
    this.splashInstanced = new THREE2.InstancedMesh(splashGeo, splashMat, SPLASH_CAP);
    this.splashInstanced.frustumCulled = false;
    this.initPool(this.splashPool, this.splashInstanced, SPLASH_CAP, this.colorSplashA);
    scene.add(this.splashInstanced);
    const ringGeo = new THREE2.RingGeometry(0.65, 1, 24);
    ringGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < 14; i++) {
      const mat = new THREE2.MeshBasicMaterial({
        color: 16770142,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide
      });
      const mesh = new THREE2.Mesh(ringGeo, mat);
      mesh.visible = false;
      scene.add(mesh);
      this.rings.push({
        active: false,
        mesh,
        mat,
        age: 0,
        maxAge: 0.45,
        startScale: 0.8,
        endScale: 5.5
      });
    }
    for (let i = 0; i < 3; i++) {
      const light = new THREE2.PointLight(16747563, 0, 22, 1.6);
      light.position.set(0, -10, 0);
      light.visible = true;
      scene.add(light);
      this.flashLights.push({
        light,
        age: 1,
        maxAge: 0.35,
        peakIntensity: 38
      });
    }
    const SNOW_COUNT = 220;
    this.snowPositions = new Float32Array(SNOW_COUNT * 3);
    for (let i = 0; i < SNOW_COUNT; i++) {
      this.snowPositions[i * 3] = (Math.random() - 0.5) * 60;
      this.snowPositions[i * 3 + 1] = Math.random() * 24;
      this.snowPositions[i * 3 + 2] = -36 + Math.random() * 54;
    }
    const snowGeo = new THREE2.BufferGeometry();
    snowGeo.setAttribute("position", new THREE2.BufferAttribute(this.snowPositions, 3));
    const snowMat = new THREE2.PointsMaterial({
      color: 16777215,
      size: 0.22,
      transparent: true,
      opacity: 0.72,
      depthWrite: false
    });
    this.snowPoints = new THREE2.Points(snowGeo, snowMat);
    scene.add(this.snowPoints);
  }
  initPool(pool, instanced, cap, initColor) {
    const m = new THREE2.Matrix4().makeTranslation(0, -200, 0);
    for (let i = 0; i < cap; i++) {
      pool.push({
        active: false,
        pos: new THREE2.Vector3(0, -200, 0),
        vel: new THREE2.Vector3(),
        age: 0,
        maxAge: 0.5,
        startScale: 1,
        endScale: 0,
        gravity: 0,
        drag: 1,
        rotSpeed: 0,
        rot: 0
      });
      instanced.setMatrixAt(i, m);
      instanced.setColorAt(i, initColor);
    }
    instanced.instanceMatrix.needsUpdate = true;
    if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
  }
  spawnParticle(pool, cursorName, pos, vel, maxAge, startScale, endScale, gravity, drag) {
    const idx = this[cursorName] % pool.length;
    this[cursorName] = (idx + 1) % pool.length;
    const p = pool[idx];
    p.active = true;
    p.pos.copy(pos);
    p.vel.copy(vel);
    p.age = 0;
    p.maxAge = maxAge;
    p.startScale = startScale;
    p.endScale = endScale;
    p.gravity = gravity;
    p.drag = drag;
    p.rot = Math.random() * Math.PI * 2;
    p.rotSpeed = (Math.random() - 0.5) * 9;
  }
  spawnRing(x, y, z, colorHex, startScale, endScale, maxAge) {
    const r = this.rings[this.ringCursor % this.rings.length];
    this.ringCursor = (this.ringCursor + 1) % this.rings.length;
    r.active = true;
    r.age = 0;
    r.maxAge = maxAge;
    r.startScale = startScale;
    r.endScale = endScale;
    r.mat.color.setHex(colorHex);
    r.mat.opacity = 0.92;
    r.mesh.position.set(x, y, z);
    r.mesh.scale.setScalar(startScale);
    r.mesh.visible = true;
  }
  spawnFlash(x, y, z, peakIntensity, maxAge) {
    const f = this.flashLights[this.lightCursor % this.flashLights.length];
    this.lightCursor = (this.lightCursor + 1) % this.flashLights.length;
    f.light.position.set(x, y + 1.8, z);
    f.age = 0;
    f.maxAge = maxAge;
    f.peakIntensity = peakIntensity;
    f.light.intensity = peakIntensity;
  }
  spawnBigExplosion(x, y, z) {
    const origin = new THREE2.Vector3(x, Math.max(0.45, y), z);
    const vel = new THREE2.Vector3();
    for (let i = 0; i < 24; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 2.2 + Math.random() * 9;
      vel.set(Math.cos(ang) * spd, 3.8 + Math.random() * 9.2, Math.sin(ang) * spd);
      this.spawnParticle(
        this.firePool,
        "fireCursor",
        origin,
        vel,
        0.42 + Math.random() * 0.28,
        1.85 + Math.random() * 1.35,
        0.18,
        9.5,
        0.92
      );
    }
    for (let i = 0; i < 16; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.5 + Math.random() * 5.2;
      vel.set(Math.cos(ang) * spd, 4.2 + Math.random() * 6.2, Math.sin(ang) * spd);
      this.spawnParticle(
        this.smokePool,
        "smokeCursor",
        origin,
        vel,
        0.7 + Math.random() * 0.45,
        1.15 + Math.random() * 0.9,
        2.5,
        -1.8,
        0.94
      );
    }
    for (let i = 0; i < 14; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 3.5 + Math.random() * 7.5;
      vel.set(Math.cos(ang) * spd, 5.5 + Math.random() * 7, Math.sin(ang) * spd);
      this.spawnParticle(
        this.splashPool,
        "splashCursor",
        origin,
        vel,
        0.55 + Math.random() * 0.3,
        0.95 + Math.random() * 0.6,
        0.15,
        22,
        0.98
      );
    }
    this.spawnRing(x, 0.16, z, 16770142, 1, 6.4, 0.46);
    this.spawnRing(x, 0.12, z, 16734751, 0.6, 5, 0.38);
    this.spawnFlash(x, y, z, 58, 0.36);
  }
  spawnMiniExplosion(x, y, z) {
    const origin = new THREE2.Vector3(x, Math.max(0.4, y), z);
    const vel = new THREE2.Vector3();
    for (let i = 0; i < 14; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 2 + Math.random() * 6.2;
      vel.set(Math.cos(ang) * spd, 3 + Math.random() * 6.6, Math.sin(ang) * spd);
      this.spawnParticle(
        this.firePool,
        "fireCursor",
        origin,
        vel,
        0.34 + Math.random() * 0.22,
        1.35 + Math.random() * 0.9,
        0.12,
        9,
        0.91
      );
    }
    for (let i = 0; i < 9; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 1 + Math.random() * 3.5;
      vel.set(Math.cos(ang) * spd, 3.2 + Math.random() * 4.5, Math.sin(ang) * spd);
      this.spawnParticle(
        this.smokePool,
        "smokeCursor",
        origin,
        vel,
        0.52 + Math.random() * 0.32,
        0.85 + Math.random() * 0.55,
        1.75,
        -1.4,
        0.94
      );
    }
    this.spawnRing(x, 0.15, z, 16752412, 0.6, 4.4, 0.36);
    this.spawnFlash(x, y, z, 36, 0.26);
  }
  spawnSplash(x, y, z, count = 10) {
    const origin = new THREE2.Vector3(x, Math.max(0.15, y), z);
    const vel = new THREE2.Vector3();
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.6 + Math.random() * 4.6;
      vel.set(Math.cos(ang) * spd, 4.2 + Math.random() * 5.2, Math.sin(ang) * spd);
      this.spawnParticle(
        this.splashPool,
        "splashCursor",
        origin,
        vel,
        0.45 + Math.random() * 0.25,
        0.75 + Math.random() * 0.5,
        0.1,
        20,
        0.98
      );
    }
    this.spawnRing(x, 0.13, z, 14219519, 0.5, 3.2, 0.38);
  }
  spawnGrenadeTrail(x, y, z) {
    const origin = new THREE2.Vector3(x, y, z);
    const vel = new THREE2.Vector3(
      (Math.random() - 0.5) * 0.8,
      0.5 + Math.random() * 0.8,
      (Math.random() - 0.5) * 0.8
    );
    this.spawnParticle(this.firePool, "fireCursor", origin, vel, 0.18, 0.32, 0.04, 0, 0.95);
  }
  update(dt, elapsed) {
    this.updatePool(dt, this.firePool, this.fireInstanced, this.colorFireA, this.colorFireB);
    this.updatePool(dt, this.smokePool, this.smokeInstanced, this.colorSmokeA, this.colorSmokeB);
    this.updatePool(dt, this.splashPool, this.splashInstanced, this.colorSplashA, this.colorSplashB);
    for (const r of this.rings) {
      if (!r.active) continue;
      r.age += dt;
      const t = r.age / r.maxAge;
      if (t >= 1) {
        r.active = false;
        r.mesh.visible = false;
      } else {
        const ease = 1 - Math.pow(1 - t, 3);
        r.mesh.scale.setScalar(r.startScale + (r.endScale - r.startScale) * ease);
        r.mat.opacity = (1 - t) * 0.85;
      }
    }
    for (const f of this.flashLights) {
      if (f.age >= f.maxAge) {
        if (f.light.intensity !== 0) f.light.intensity = 0;
        continue;
      }
      f.age += dt;
      const t = Math.min(1, f.age / f.maxAge);
      f.light.intensity = f.peakIntensity * Math.pow(1 - t, 2);
    }
    const arr = this.snowPositions;
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] += Math.sin(elapsed * 0.8 + i) * 0.45 * dt;
      arr[i + 1] -= 2.1 * dt;
      if (arr[i + 1] < -0.5) {
        arr[i + 1] = 23.5;
        arr[i] = (Math.random() - 0.5) * 60;
      }
    }
    this.snowPoints.geometry.attributes.position.needsUpdate = true;
  }
  updatePool(dt, pool, instanced, colorStart, colorEnd) {
    let dirty = false;
    for (let i = 0; i < pool.length; i++) {
      const p = pool[i];
      if (!p.active) continue;
      dirty = true;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.active = false;
        this.dummy.position.set(0, -200, 0);
        this.dummy.scale.setScalar(1e-3);
        this.dummy.updateMatrix();
        instanced.setMatrixAt(i, this.dummy.matrix);
        continue;
      }
      const t = p.age / p.maxAge;
      p.vel.y -= p.gravity * dt;
      const damping = Math.pow(p.drag, dt * 60);
      p.vel.multiplyScalar(damping);
      p.pos.addScaledVector(p.vel, dt);
      p.rot += p.rotSpeed * dt;
      const s = p.startScale + (p.endScale - p.startScale) * t;
      this.dummy.position.copy(p.pos);
      this.dummy.rotation.set(p.rot, p.rot * 0.7, 0);
      this.dummy.scale.setScalar(Math.max(0.01, s));
      this.dummy.updateMatrix();
      instanced.setMatrixAt(i, this.dummy.matrix);
      this.tmpColor.copy(colorStart).lerp(colorEnd, t);
      instanced.setColorAt(i, this.tmpColor);
    }
    if (dirty) {
      instanced.instanceMatrix.needsUpdate = true;
      if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
    }
  }
};

// src/entities.ts
import * as THREE3 from "three";
var GRENADE_GRAVITY = 38;
var PenguinController = class {
  root;
  headPivot;
  leftFlipper;
  rightFlipper;
  grenadeMount;
  heldGrenade;
  throwAnimTimer = 0;
  throwAnimDuration = 0.28;
  currentYaw = 0;
  targetYaw = 0;
  constructor(penguinScene, grenadeTemplate) {
    this.root = new THREE3.Group();
    this.root.position.copy(PENGUIN_POS);
    const model = penguinScene.clone(true);
    model.scale.setScalar(1.38);
    model.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
    this.root.add(model);
    this.headPivot = model.getObjectByName("HeadPivot") ?? null;
    this.leftFlipper = model.getObjectByName("LeftFlipperPivot") ?? null;
    this.rightFlipper = model.getObjectByName("RightFlipperPivot") ?? null;
    this.grenadeMount = model.getObjectByName("GrenadeMount") ?? null;
    this.heldGrenade = grenadeTemplate.clone(true);
    this.heldGrenade.scale.setScalar(0.68);
    this.heldGrenade.position.set(0.06, -0.05, -0.06);
    if (this.grenadeMount) {
      this.grenadeMount.add(this.heldGrenade);
    } else {
      this.heldGrenade.position.set(0.85, 1.35, -0.35);
      this.root.add(this.heldGrenade);
    }
    const shadowGeo = new THREE3.PlaneGeometry(2.4, 2.4);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE3.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      uniforms: { uOpacity: { value: 0.42 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          float d = length(vUv - 0.5) * 2.0;
          float alpha = (1.0 - smoothstep(0.15, 1.0, d)) * uOpacity;
          gl_FragColor = vec4(0.02, 0.08, 0.18, alpha);
        }
      `
    });
    const shadow = new THREE3.Mesh(shadowGeo, shadowMat);
    shadow.position.y = 0.04;
    this.root.add(shadow);
  }
  aimAt(targetX, targetZ) {
    const dx = targetX - this.root.position.x;
    const dz = targetZ - this.root.position.z;
    this.targetYaw = Math.atan2(-dx, -dz);
    this.targetYaw = Math.max(-0.95, Math.min(0.95, this.targetYaw));
  }
  triggerThrow() {
    this.throwAnimTimer = this.throwAnimDuration;
    this.heldGrenade.visible = false;
  }
  getHandWorldPosition(out) {
    this.root.updateMatrixWorld(true);
    if (this.grenadeMount) {
      this.grenadeMount.getWorldPosition(out);
      out.y += 0.25;
      return out;
    }
    return out.set(this.root.position.x + 0.8, this.root.position.y + 1.8, this.root.position.z - 0.4);
  }
  update(dt, elapsed, cooldownRatio) {
    this.currentYaw += (this.targetYaw - this.currentYaw) * Math.min(1, dt * 14);
    this.root.rotation.y = this.currentYaw;
    const bounce = Math.abs(Math.sin(elapsed * 4.6));
    let scaleY = 1 + bounce * 0.045;
    let scaleXZ = 1 - bounce * 0.025;
    let posY = PENGUIN_POS.y + bounce * 0.08;
    if (this.throwAnimTimer > 0) {
      this.throwAnimTimer = Math.max(0, this.throwAnimTimer - dt);
      const p = 1 - this.throwAnimTimer / this.throwAnimDuration;
      if (this.rightFlipper) {
        if (p < 0.28) {
          const k = p / 0.28;
          this.rightFlipper.rotation.x = -1.9 * k;
          this.rightFlipper.rotation.z = 0.55 * k;
        } else {
          const k = (p - 0.28) / 0.72;
          const whip = Math.sin(k * Math.PI);
          this.rightFlipper.rotation.x = -1.9 * (1 - k) + 2.35 * whip;
          this.rightFlipper.rotation.z = 0.25 * (1 - k);
        }
      }
      if (this.leftFlipper) {
        this.leftFlipper.rotation.x = -0.6 * Math.sin(p * Math.PI);
        this.leftFlipper.rotation.z = -0.35 * Math.sin(p * Math.PI);
      }
      const punch = Math.sin(p * Math.PI);
      scaleY += punch * 0.09;
      scaleXZ -= punch * 0.05;
      posY += punch * 0.12;
    } else {
      if (this.rightFlipper) {
        this.rightFlipper.rotation.x = -0.85 + Math.sin(elapsed * 4.6) * 0.12;
        this.rightFlipper.rotation.z = 0.35;
      }
      if (this.leftFlipper) {
        this.leftFlipper.rotation.x = 0.12 + Math.cos(elapsed * 4.6) * 0.1;
        this.leftFlipper.rotation.z = -0.22;
      }
    }
    if (cooldownRatio >= 0.65 && this.throwAnimTimer <= 0.04) {
      this.heldGrenade.visible = true;
      const popScale = Math.min(1, (cooldownRatio - 0.65) / 0.35);
      this.heldGrenade.scale.setScalar(0.68 * (0.4 + 0.6 * popScale));
    }
    if (this.headPivot) {
      this.headPivot.rotation.z = Math.sin(elapsed * 2.3) * 0.05;
      this.headPivot.rotation.x = -0.06 + Math.sin(elapsed * 4.6) * 0.03;
    }
    this.root.position.y = posY;
    this.root.scale.set(scaleXZ, scaleY, scaleXZ);
  }
};
var GrenadeManager = class {
  pool = [];
  nextBlastId = 1;
  constructor(scene, grenadeTemplate) {
    for (let i = 0; i < 36; i++) {
      const mesh = grenadeTemplate.clone(true);
      mesh.visible = false;
      mesh.traverse((c) => {
        if (c.isMesh) {
          c.castShadow = true;
        }
      });
      scene.add(mesh);
      this.pool.push({
        active: false,
        isCluster: false,
        mesh,
        pos: new THREE3.Vector3(),
        vel: new THREE3.Vector3(),
        age: 0,
        trailAccum: 0,
        blastId: 0
      });
    }
  }
  get activeCount() {
    let n = 0;
    for (const g of this.pool) if (g.active) n++;
    return n;
  }
  clearAll() {
    for (const g of this.pool) {
      g.active = false;
      g.mesh.visible = false;
    }
  }
  computeFlightTime(start, target) {
    const dist = Math.hypot(target.x - start.x, target.z - start.z);
    return Math.max(0.46, Math.min(0.76, 0.38 + dist * 0.011));
  }
  launchMain(start, target) {
    const slot = this.pool.find((g) => !g.active);
    if (!slot) return 0;
    const flightTime = this.computeFlightTime(start, target);
    const vx = (target.x - start.x) / flightTime;
    const vz = (target.z - start.z) / flightTime;
    const vy = (target.y - start.y + 0.5 * GRENADE_GRAVITY * flightTime * flightTime) / flightTime;
    slot.active = true;
    slot.isCluster = false;
    slot.pos.copy(start);
    slot.vel.set(vx, vy, vz);
    slot.age = 0;
    slot.trailAccum = 0;
    slot.blastId = this.nextBlastId++;
    slot.mesh.scale.setScalar(1.05);
    slot.mesh.position.copy(start);
    slot.mesh.visible = true;
    return flightTime;
  }
  spawnClusterBomblets(x, y, z, blastId) {
    const baseAngle = Math.random() * Math.PI * 2;
    for (let i = 0; i < 3; i++) {
      const slot = this.pool.find((g) => !g.active);
      if (!slot) break;
      const angle = baseAngle + i * Math.PI * 2 / 3 + (Math.random() - 0.5) * 0.25;
      const outSpeed = 6.8 + Math.random() * 2.4;
      const upSpeed = 8.4 + Math.random() * 1.8;
      slot.active = true;
      slot.isCluster = true;
      slot.pos.set(x, Math.max(0.55, y + 0.4), z);
      slot.vel.set(Math.cos(angle) * outSpeed, upSpeed, Math.sin(angle) * outSpeed);
      slot.age = 0;
      slot.trailAccum = 0;
      slot.blastId = blastId;
      slot.mesh.scale.setScalar(0.72);
      slot.mesh.position.copy(slot.pos);
      slot.mesh.visible = true;
    }
  }
  update(dt, checkOrcaDirectHit, onTrail) {
    const detonations = [];
    for (const g of this.pool) {
      if (!g.active) continue;
      g.age += dt;
      g.vel.y -= GRENADE_GRAVITY * dt;
      g.pos.addScaledVector(g.vel, dt);
      g.mesh.position.copy(g.pos);
      g.mesh.rotation.x += (g.isCluster ? 14 : 10) * dt;
      g.mesh.rotation.z += (g.isCluster ? 11 : 7) * dt;
      g.trailAccum += dt;
      if (g.trailAccum >= 0.032) {
        g.trailAccum = 0;
        onTrail(g.pos.x, g.pos.y, g.pos.z);
      }
      let directOrcaId;
      if (!g.isCluster || g.age > 0.14) {
        directOrcaId = checkOrcaDirectHit(g.pos, g.isCluster ? 1 : 1.35);
      }
      if (directOrcaId !== void 0 || g.pos.y <= WATER_Y + 0.25) {
        g.active = false;
        g.mesh.visible = false;
        const detY = Math.max(WATER_Y + 0.25, g.pos.y);
        detonations.push({
          x: g.pos.x,
          y: detY,
          z: g.pos.z,
          isCluster: g.isCluster,
          radius: g.isCluster ? 3.8 : 5.2,
          blastId: g.blastId,
          directOrcaId
        });
        if (!g.isCluster) {
          this.spawnClusterBomblets(g.pos.x, detY, g.pos.z, g.blastId);
        }
      }
    }
    return detonations;
  }
};
var OrcaManager = class {
  pool = [];
  nextId = 1;
  constructor(scene, orcaTemplate) {
    for (let i = 0; i < 24; i++) {
      const mesh = orcaTemplate.clone(true);
      mesh.visible = false;
      const materials = [];
      mesh.traverse((c) => {
        if (c.isMesh) {
          const m = c;
          m.castShadow = true;
          m.receiveShadow = true;
          if (Array.isArray(m.material)) {
            m.material = m.material.map((mat) => {
              const cloned = mat.clone();
              materials.push(cloned);
              return cloned;
            });
          } else {
            const cloned = m.material.clone();
            m.material = cloned;
            materials.push(cloned);
          }
        }
      });
      const tailPivot = mesh.getObjectByName("TailPivot") ?? null;
      scene.add(mesh);
      this.pool.push({
        id: 0,
        active: false,
        dying: false,
        type: "scout",
        mesh,
        tailPivot,
        pos: new THREE3.Vector3(),
        vel: new THREE3.Vector3(),
        hp: 1,
        maxHp: 1,
        speed: 4,
        baseX: 0,
        weaveAmp: 2,
        weaveFreq: 1.5,
        phase: 0,
        hitRadius: 2,
        points: 100,
        flashTimer: 0,
        deathTimer: 0,
        scale: 1,
        materials,
        baseEmissiveHex: 0
      });
    }
  }
  get activeLivingCount() {
    let n = 0;
    for (const o of this.pool) if (o.active && !o.dying) n++;
    return n;
  }
  getLivingPositions() {
    const out = [];
    for (const o of this.pool) {
      if (o.active && !o.dying) {
        out.push({ id: o.id, x: o.pos.x, z: o.pos.z, type: o.type });
      }
    }
    return out;
  }
  clearAll() {
    for (const o of this.pool) {
      o.active = false;
      o.dying = false;
      o.mesh.visible = false;
    }
  }
  spawn(type, wave) {
    const o = this.pool.find((item) => !item.active);
    if (!o) return false;
    const waveBoost = 1 + (wave - 1) * 0.085;
    o.id = this.nextId++;
    o.active = true;
    o.dying = false;
    o.type = type;
    o.flashTimer = 0;
    o.deathTimer = 0;
    o.phase = Math.random() * Math.PI * 2;
    const spawnX = (Math.random() - 0.5) * 28;
    const spawnZ = -35 - Math.random() * 8;
    o.baseX = Math.max(-13, Math.min(13, spawnX));
    o.pos.set(o.baseX, WATER_Y - 0.35, spawnZ);
    o.vel.set(0, 0, 0);
    if (type === "scout") {
      o.hp = 1;
      o.maxHp = 1;
      o.speed = (3.6 + Math.random() * 0.9) * waveBoost;
      o.weaveAmp = 2.4 + Math.random() * 1.4;
      o.weaveFreq = 1.1 + Math.random() * 0.4;
      o.scale = 1.05;
      o.hitRadius = 2.05;
      o.points = 100;
      o.baseEmissiveHex = 0;
    } else if (type === "weaver") {
      o.hp = 1;
      o.maxHp = 1;
      o.speed = (4.3 + Math.random() * 0.9) * waveBoost;
      o.weaveAmp = 5 + Math.random() * 2;
      o.weaveFreq = 1.8 + Math.random() * 0.5;
      o.scale = 0.96;
      o.hitRadius = 1.95;
      o.points = 140;
      o.baseEmissiveHex = 335928;
    } else if (type === "charger") {
      o.hp = 2;
      o.maxHp = 2;
      o.speed = (4.9 + Math.random() * 0.7) * waveBoost;
      o.weaveAmp = 0.8;
      o.weaveFreq = 0.9;
      o.scale = 1.24;
      o.hitRadius = 2.35;
      o.points = 220;
      o.baseEmissiveHex = 3868932;
    } else {
      o.hp = 3;
      o.maxHp = 3;
      o.speed = (3.3 + Math.random() * 0.5) * waveBoost;
      o.weaveAmp = 2;
      o.weaveFreq = 0.9;
      o.scale = 1.52;
      o.hitRadius = 2.85;
      o.points = 400;
      o.baseEmissiveHex = 3810304;
    }
    for (const mat of o.materials) {
      mat.emissive.setHex(o.baseEmissiveHex);
      mat.emissiveIntensity = o.baseEmissiveHex === 0 ? 0 : 0.45;
    }
    o.mesh.position.copy(o.pos);
    o.mesh.rotation.set(0, Math.PI, 0);
    o.mesh.scale.setScalar(o.scale);
    o.mesh.visible = true;
    return true;
  }
  checkDirectHit(pos, radius) {
    for (const o of this.pool) {
      if (!o.active || o.dying) continue;
      const dx = o.pos.x - pos.x;
      const dz = o.pos.z - pos.z;
      const dy = o.pos.y + 0.85 * o.scale - pos.y;
      const r = o.hitRadius + radius;
      if (dx * dx + dz * dz <= r * r && Math.abs(dy) <= 2.1 * o.scale) {
        return o.id;
      }
    }
    return void 0;
  }
  applyBlast(bx, bz, radius, damage) {
    const hits = [];
    for (const o of this.pool) {
      if (!o.active || o.dying) continue;
      const dx = o.pos.x - bx;
      const dz = o.pos.z - bz;
      const dist = Math.hypot(dx, dz);
      if (dist <= radius + o.hitRadius * 0.72) {
        o.hp -= damage;
        o.flashTimer = 0.16;
        const killed = o.hp <= 0;
        if (killed) {
          o.dying = true;
          o.deathTimer = 0;
          const pushAng = Math.atan2(dz, dx);
          o.vel.set(Math.cos(pushAng) * 7.5, 13.5 + Math.random() * 4, Math.sin(pushAng) * 7.5 - 3);
        } else {
          o.pos.z -= 1.6;
        }
        hits.push({
          orcaId: o.id,
          killed,
          points: o.points,
          type: o.type,
          x: o.pos.x,
          y: o.pos.y + 1.5 * o.scale,
          z: o.pos.z,
          isLeaderChain: killed && o.type === "leader"
        });
      }
    }
    return hits;
  }
  update(dt, elapsed, onBreach) {
    for (const o of this.pool) {
      if (!o.active) continue;
      if (o.dying) {
        o.deathTimer += dt;
        o.vel.y -= 32 * dt;
        o.pos.addScaledVector(o.vel, dt);
        o.mesh.position.copy(o.pos);
        o.mesh.rotation.x += 7.5 * dt;
        o.mesh.rotation.z += 5.2 * dt;
        const shrink = Math.max(0.01, 1 - Math.max(0, o.deathTimer - 0.55) * 2.2);
        o.mesh.scale.setScalar(o.scale * shrink);
        if (o.deathTimer >= 0.95 || o.pos.y < -5) {
          o.active = false;
          o.dying = false;
          o.mesh.visible = false;
        }
        continue;
      }
      const prevX = o.pos.x;
      const prevZ = o.pos.z;
      o.pos.z += o.speed * dt;
      const funnel = Math.max(0.35, 1 - Math.max(0, (o.pos.z + 18) / 26) * 0.55);
      const targetX = o.baseX * funnel + Math.sin(elapsed * o.weaveFreq + o.phase) * o.weaveAmp * funnel;
      o.pos.x += (targetX - o.pos.x) * Math.min(1, dt * 4.5);
      o.pos.x = Math.max(-16.5, Math.min(16.5, o.pos.x));
      const bob = Math.sin(elapsed * 4.8 + o.phase) * 0.24;
      o.pos.y = WATER_Y - 0.36 + bob;
      const vx = o.pos.x - prevX;
      const vz = Math.max(1e-3, o.pos.z - prevZ);
      const heading = Math.atan2(vx, vz);
      o.mesh.position.copy(o.pos);
      o.mesh.rotation.y = Math.PI + heading;
      o.mesh.rotation.x = Math.sin(elapsed * 4.8 + o.phase) * 0.14;
      o.mesh.rotation.z = -heading * 0.35;
      if (o.tailPivot) {
        o.tailPivot.rotation.x = Math.sin(elapsed * 11.5 + o.phase) * 0.42;
      }
      if (o.flashTimer > 0) {
        o.flashTimer = Math.max(0, o.flashTimer - dt);
        const f = o.flashTimer / 0.16;
        for (const mat of o.materials) {
          mat.emissive.setHex(f > 0 ? 16755251 : o.baseEmissiveHex);
          mat.emissiveIntensity = f > 0 ? 1.8 * f : o.baseEmissiveHex === 0 ? 0 : 0.45;
        }
      }
      if (o.pos.z >= LEDGE_FRONT_Z - 1.1) {
        o.active = false;
        o.mesh.visible = false;
        onBreach(o.pos.x, LEDGE_FRONT_Z - 0.6);
      }
    }
  }
};

// src/hud.ts
import * as THREE4 from "three";
var HudController = class {
  hudTop = document.getElementById("hud-top");
  hudBottom = document.getElementById("hud-bottom");
  heartsRow = document.getElementById("hearts-row");
  waveEl = document.getElementById("hud-wave");
  scoreEl = document.getElementById("hud-score");
  comboBadge = document.getElementById("combo-badge");
  comboText = document.getElementById("combo-text");
  comboBarFill = document.getElementById("combo-bar-fill");
  waveBanner = document.getElementById("wave-banner");
  popupsLayer = document.getElementById("popups-layer");
  titleOverlay = document.getElementById("title-overlay");
  gameOverOverlay = document.getElementById("gameover-overlay");
  startBtn = document.getElementById("start-btn");
  restartBtn = document.getElementById("restart-btn");
  muteBtn = document.getElementById("mute-btn");
  controlHint = document.getElementById("control-hint");
  titleTipAim = document.getElementById("title-tip-aim");
  goScore = document.getElementById("go-score");
  goBest = document.getElementById("go-best");
  goWave = document.getElementById("go-wave");
  goCombo = document.getElementById("go-combo");
  heartEls = [];
  popups = [];
  projVec = new THREE4.Vector3();
  lastCombo = 1;
  bannerTimer = 0;
  hintFadeTimer = 0;
  constructor(maxLives, onStart, onRestart, onToggleMute) {
    this.heartsRow.innerHTML = "";
    for (let i = 0; i < maxLives; i++) {
      const span = document.createElement("span");
      span.className = "heart-pip";
      span.textContent = "\u2744\uFE0F";
      this.heartsRow.appendChild(span);
      this.heartEls.push(span);
    }
    const isTouch = window.matchMedia?.("(pointer: coarse)").matches;
    if (isTouch) {
      this.controlHint.textContent = "Tap or drag on the water to lob cluster snow-grenades!";
      this.titleTipAim.textContent = "\u{1F3AF} Tap & Drag to Lob";
    }
    this.startBtn.addEventListener("click", () => {
      if (this.startBtn.disabled) return;
      onStart();
    });
    this.restartBtn.addEventListener("click", () => {
      onRestart();
    });
    this.muteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const muted = onToggleMute();
      this.setMutedIcon(muted);
    });
  }
  setReady() {
    this.startBtn.disabled = false;
    this.startBtn.dataset.gate = "ready";
    this.startBtn.textContent = "PLAY!";
  }
  setMutedIcon(muted) {
    this.muteBtn.textContent = muted ? "\u{1F507}" : "\u{1F50A}";
  }
  showWaveBanner(wave, subtitle) {
    this.waveBanner.textContent = `WAVE ${wave} \u2014 ${subtitle}`;
    this.waveBanner.classList.add("visible");
    this.bannerTimer = 2.1;
  }
  spawnPopup(ev) {
    if (this.popups.length >= 16) {
      const oldest = this.popups.shift();
      oldest?.el.remove();
    }
    const el = document.createElement("div");
    el.className = ev.kind === "chain" ? "score-popup chain" : ev.kind === "breach" ? "score-popup breach" : "score-popup";
    el.textContent = ev.text;
    this.popupsLayer.appendChild(el);
    this.popups.push({
      el,
      worldPos: new THREE4.Vector3(ev.worldX, ev.worldY, ev.worldZ),
      age: 0,
      maxAge: ev.kind === "chain" ? 1.05 : 0.85
    });
  }
  resetRunUi() {
    this.hintFadeTimer = 8;
    this.hudBottom.classList.remove("hidden");
    for (const p of this.popups) p.el.remove();
    this.popups.length = 0;
  }
  update(dt, state, camera) {
    const isTitle = state.screen === "title";
    const isPlaying = state.screen === "playing";
    const isOver = state.screen === "gameover";
    this.titleOverlay.classList.toggle("hidden", !isTitle);
    this.gameOverOverlay.classList.toggle("hidden", !isOver);
    this.hudTop.classList.toggle("hidden", isTitle);
    if (isPlaying) {
      if (this.hintFadeTimer > 0) {
        this.hintFadeTimer -= dt;
        if (this.hintFadeTimer <= 0) {
          this.hudBottom.classList.add("hidden");
        }
      }
    } else {
      this.hudBottom.classList.add("hidden");
    }
    this.scoreEl.textContent = state.score.toLocaleString();
    this.waveEl.textContent = String(state.wave);
    for (let i = 0; i < this.heartEls.length; i++) {
      this.heartEls[i].classList.toggle("lost", i >= state.lives);
    }
    if (state.combo >= 2 && state.comboTimer > 0 && isPlaying) {
      this.comboBadge.classList.remove("inactive");
      this.comboText.textContent = `x${state.combo}`;
      this.comboBarFill.style.transform = `scaleX(${Math.max(0, Math.min(1, state.comboTimer / 3.2))})`;
      if (state.combo > this.lastCombo) {
        this.comboBadge.classList.add("pop");
        setTimeout(() => this.comboBadge.classList.remove("pop"), 150);
      }
    } else {
      this.comboBadge.classList.add("inactive");
    }
    this.lastCombo = state.combo;
    if (isOver) {
      this.goScore.textContent = state.score.toLocaleString();
      this.goBest.textContent = state.highScore.toLocaleString();
      this.goWave.textContent = String(state.wave);
      this.goCombo.textContent = `x${state.maxCombo}`;
    }
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0) {
        this.waveBanner.classList.remove("visible");
      }
    }
    const w = window.innerWidth;
    const h = window.innerHeight;
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.el.remove();
        this.popups.splice(i, 1);
        continue;
      }
      const t = p.age / p.maxAge;
      this.projVec.copy(p.worldPos);
      this.projVec.y += t * 2.8;
      this.projVec.project(camera);
      const sx = (this.projVec.x * 0.5 + 0.5) * w;
      const sy = (-this.projVec.y * 0.5 + 0.5) * h;
      const scale = t < 0.18 ? 0.65 + t / 0.18 * 0.55 : 1.2 - t * 0.25;
      const opacity = t > 0.65 ? 1 - (t - 0.65) / 0.35 : 1;
      p.el.style.left = `${sx}px`;
      p.el.style.top = `${sy}px`;
      p.el.style.opacity = String(Math.max(0, opacity));
      p.el.style.transform = `translate(-50%, -50%) scale(${scale.toFixed(2)})`;
    }
  }
};

// src/shaderWarmup.ts
import * as THREE5 from "three";
async function warmupShaders({
  renderer,
  scene,
  camera,
  composer,
  deferredObjects = [],
  textures = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE5.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE5.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  const prevTarget = renderer.getRenderTarget();
  const usesOffscreenPass = composer !== void 0 && composer.passes.filter((pass) => pass.enabled).length > 1;
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE5.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE5.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    for (const tex of textures) renderer.initTexture(tex);
    if (usesOffscreenPass && composer) {
      renderer.setRenderTarget(composer.readBuffer);
    }
    await renderer.compileAsync(scene, camera);
    if (usesOffscreenPass) renderer.setRenderTarget(prevTarget);
    if (composer) composer.render();
    else renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    if (usesOffscreenPass) renderer.setRenderTarget(prevTarget);
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/main.ts
var MAX_LIVES = 5;
var THROW_COOLDOWN = 0.36;
var COMBO_DURATION = 3.2;
var WAVE_TITLES = [
  "ORCA SCOUTS!",
  "WEAVING POD!",
  "CHARGERS INCOMING!",
  "POD LEADER ALERT!",
  "ARCTIC FRENZY!",
  "ORCA BLITZ!"
];
async function boot() {
  const canvas = document.getElementById("game-canvas");
  const audio = createAudio({
    bgmVolume: 0.36,
    sfxVolume: 0.85,
    muteStorageKey: "penguin_grenade_blitz_muted",
    defaultSfxMinGapMs: 35
  });
  const loader = new GLTFLoader();
  const [savedHighScore, penguinGltf, orcaGltf, grenadeGltf, propsGltf] = await Promise.all([
    loadState("high_score", 0).catch(() => 0),
    loader.loadAsync("assets/models/penguin.glb"),
    loader.loadAsync("assets/models/orca.glb"),
    loader.loadAsync("assets/models/grenade.glb"),
    loader.loadAsync("assets/models/ice_props.glb"),
    audio.load({
      bgm: "assets/audio/bgm.mp3",
      throw: "assets/audio/throw.wav",
      explosion_big: "assets/audio/explosion_big.wav",
      explosion_mini: "assets/audio/explosion_mini.wav",
      splash: "assets/audio/splash.wav",
      combo: "assets/audio/combo.wav",
      orca_hit: "assets/audio/orca_hit.wav",
      breach: "assets/audio/breach.wav",
      wave_clear: "assets/audio/wave_clear.wav",
      gameover: "assets/audio/gameover.wav",
      ui_click: "assets/audio/ui_click.wav"
    })
  ]);
  const world = createWorldScene(canvas, propsGltf.scene);
  const vfx = new VfxSystem(world.scene);
  const penguin = new PenguinController(penguinGltf.scene, grenadeGltf.scene);
  world.scene.add(penguin.root);
  const grenades = new GrenadeManager(world.scene, grenadeGltf.scene);
  const orcas = new OrcaManager(world.scene, orcaGltf.scene);
  let screen = "title";
  let paused = false;
  let elapsed = 0;
  let score = 0;
  let highScore = Number.isFinite(savedHighScore) ? Math.max(0, Math.floor(savedHighScore)) : 0;
  let lives = MAX_LIVES;
  let wave = 1;
  let combo = 1;
  let maxCombo = 1;
  let comboTimer = 0;
  let orcasDefeated = 0;
  let waveRemainingToSpawn = 0;
  let spawnTimer = 0;
  let wavePauseTimer = 0;
  const aimTarget = new THREE6.Vector3(0, WATER_Y, -14);
  const handPos = new THREE6.Vector3();
  let throwCooldown = 0;
  let pointerDown = false;
  let shakeIntensity = 0;
  let fovKick = 0;
  const blastHitsCount = /* @__PURE__ */ new Map();
  const keys = /* @__PURE__ */ new Set();
  const hud = new HudController(
    MAX_LIVES,
    () => startRun(),
    () => startRun(),
    () => {
      const m = audio.toggleMute();
      return m;
    }
  );
  hud.setMutedIcon(audio.isMuted());
  registerAutoSave(
    () => ({ high_score: Math.max(highScore, score) }),
    { intervalMs: 12e3 }
  );
  function seedTitleScene() {
    orcas.clearAll();
    grenades.clearAll();
    orcas.spawn("scout", 1);
    orcas.spawn("weaver", 1);
  }
  function startWave(w) {
    wave = w;
    waveRemainingToSpawn = 6 + w * 3;
    spawnTimer = 0.45;
    const title = WAVE_TITLES[(w - 1) % WAVE_TITLES.length];
    hud.showWaveBanner(w, title);
    if (w > 1) {
      audio.playSfx("wave_clear", { volume: 0.75 });
    }
  }
  function startRun() {
    audio.unlock();
    audio.playSfx("ui_click", { volume: 0.7 });
    audio.playBgm("bgm", { loop: true, volume: 0.34, fadeMs: 350 });
    screen = "playing";
    paused = false;
    score = 0;
    lives = MAX_LIVES;
    combo = 1;
    maxCombo = 1;
    comboTimer = 0;
    orcasDefeated = 0;
    throwCooldown = 0;
    shakeIntensity = 0;
    fovKick = 0;
    blastHitsCount.clear();
    orcas.clearAll();
    grenades.clearAll();
    hud.resetRunUi();
    startWave(1);
    orcas.spawn("scout", 1);
    waveRemainingToSpawn = Math.max(0, waveRemainingToSpawn - 1);
  }
  function triggerGameOver() {
    if (screen === "gameover") return;
    screen = "gameover";
    pointerDown = false;
    audio.playSfx("gameover", { volume: 0.8 });
    if (score > highScore) {
      highScore = score;
      void saveState("high_score", highScore);
    }
  }
  function setAim(x, z) {
    aimTarget.x = Math.max(AIM_BOUNDS.minX, Math.min(AIM_BOUNDS.maxX, x));
    aimTarget.z = Math.max(AIM_BOUNDS.minZ, Math.min(AIM_BOUNDS.maxZ, z));
    aimTarget.y = WATER_Y;
  }
  function tryThrow(tx = aimTarget.x, tz = aimTarget.z) {
    if (screen !== "playing" || paused || throwCooldown > 0) return false;
    setAim(tx, tz);
    penguin.aimAt(aimTarget.x, aimTarget.z);
    penguin.getHandWorldPosition(handPos);
    const ft = grenades.launchMain(handPos, aimTarget);
    if (ft <= 0) return false;
    throwCooldown = THROW_COOLDOWN;
    penguin.triggerThrow();
    audio.playSfx("throw", { volume: 0.72, jitter: 0.1 });
    return true;
  }
  function pickOrcaTypeForWave(w) {
    const r = Math.random();
    if (w === 1) return r < 0.72 ? "scout" : "weaver";
    if (w === 2) return r < 0.45 ? "scout" : r < 0.8 ? "weaver" : "charger";
    if (r < 0.14) return "leader";
    if (r < 0.42) return "charger";
    if (r < 0.74) return "weaver";
    return "scout";
  }
  function handleDetonation(x, y, z, isCluster, radius, blastId, isBonusChain = false) {
    if (isCluster) {
      vfx.spawnMiniExplosion(x, y, z);
      audio.playSfx("explosion_mini", { volume: 0.68, jitter: 0.12 });
      shakeIntensity = Math.max(shakeIntensity, 0.24);
    } else {
      vfx.spawnBigExplosion(x, y, z);
      audio.playSfx("explosion_big", { volume: 0.85, jitter: 0.08 });
      audio.playSfx("splash", { volume: 0.45, jitter: 0.15 });
      shakeIntensity = Math.max(shakeIntensity, 0.56);
      fovKick = Math.max(fovKick, 2.6);
    }
    const hits = orcas.applyBlast(x, z, radius, isCluster ? 1 : 1);
    if (hits.length > 0) {
      const prevHits = blastHitsCount.get(blastId) ?? 0;
      const totalHits = prevHits + hits.length;
      blastHitsCount.set(blastId, totalHits);
      if (blastHitsCount.size > 40) {
        const firstKey = blastHitsCount.keys().next().value;
        if (firstKey !== void 0) blastHitsCount.delete(firstKey);
      }
      for (const h of hits) {
        if (h.killed) {
          orcasDefeated++;
          combo = Math.min(12, combo + 1);
          maxCombo = Math.max(maxCombo, combo);
          comboTimer = COMBO_DURATION;
          const chainBonus = totalHits >= 2 || isCluster || isBonusChain ? 1.5 : 1;
          const pts = Math.round(h.points * combo * chainBonus);
          score += pts;
          if (score > highScore) highScore = score;
          const label = totalHits >= 3 ? `MEGA CHAIN +${pts}!` : totalHits === 2 || isCluster ? `CHAIN x${combo}! +${pts}` : `+${pts}`;
          hud.spawnPopup({
            worldX: h.x,
            worldY: h.y,
            worldZ: h.z,
            text: label,
            kind: totalHits >= 2 || isCluster ? "chain" : "normal"
          });
          audio.playSfx("orca_hit", { volume: 0.65, rate: 0.95 + Math.min(0.45, combo * 0.05) });
          if (combo >= 2) {
            audio.playSfx("combo", { volume: 0.65, rate: 0.9 + Math.min(0.6, combo * 0.06) });
          }
          if (h.isLeaderChain) {
            handleDetonation(h.x, 0.5, h.z, false, 6.4, blastId, true);
          }
        } else {
          comboTimer = Math.max(comboTimer, COMBO_DURATION * 0.75);
          hud.spawnPopup({
            worldX: h.x,
            worldY: h.y,
            worldZ: h.z,
            text: "CRACK!",
            kind: "normal"
          });
          audio.playSfx("orca_hit", { volume: 0.55, rate: 0.8 });
        }
      }
    }
  }
  const raycaster = new THREE6.Raycaster();
  const ndc = new THREE6.Vector2();
  const waterPlane = new THREE6.Plane(new THREE6.Vector3(0, 1, 0), -WATER_Y);
  const hitPoint = new THREE6.Vector3();
  function updateAimFromClientXY(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    ndc.x = (clientX - rect.left) / Math.max(1, rect.width) * 2 - 1;
    ndc.y = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
    raycaster.setFromCamera(ndc, world.camera);
    if (raycaster.ray.intersectPlane(waterPlane, hitPoint)) {
      setAim(hitPoint.x, hitPoint.z);
    }
  }
  canvas.addEventListener("pointermove", (e) => {
    updateAimFromClientXY(e.clientX, e.clientY);
  });
  canvas.addEventListener("pointerdown", (e) => {
    if (screen !== "playing") return;
    audio.unlock();
    pointerDown = true;
    updateAimFromClientXY(e.clientX, e.clientY);
    tryThrow();
  });
  window.addEventListener("pointerup", () => {
    pointerDown = false;
  });
  window.addEventListener("pointercancel", () => {
    pointerDown = false;
  });
  window.addEventListener("keydown", (e) => {
    keys.add(e.code);
    if (e.code === "Space" || e.code === "Enter") {
      if (screen === "playing") {
        e.preventDefault();
        audio.unlock();
        tryThrow();
      }
    }
    if (e.code === "KeyM") {
      const m = audio.toggleMute();
      hud.setMutedIcon(m);
    }
  });
  window.addEventListener("keyup", (e) => {
    keys.delete(e.code);
  });
  window.addEventListener("resize", () => {
    world.resize();
  });
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    paused = true;
  });
  canvas.addEventListener("webglcontextrestored", () => {
    paused = false;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      pointerDown = false;
      audio.context?.suspend().catch(() => {
      });
    } else {
      audio.context?.resume().catch(() => {
      });
    }
  });
  function stepSimulation(dt) {
    elapsed += dt;
    shakeIntensity = Math.max(0, shakeIntensity - dt * 2.2);
    fovKick = Math.max(0, fovKick - dt * 11);
    if (screen === "title") {
      setAim(Math.sin(elapsed * 0.7) * 8, -15 + Math.cos(elapsed * 0.5) * 4);
      penguin.aimAt(aimTarget.x, aimTarget.z);
      penguin.update(dt, elapsed, 1);
      orcas.update(dt, elapsed, () => {
        orcas.spawn("scout", 1);
      });
      if (orcas.activeLivingCount < 2) {
        orcas.spawn(Math.random() < 0.5 ? "scout" : "weaver", 1);
      }
      vfx.update(dt, elapsed);
      world.reticleGroup.visible = false;
      world.arcDots.visible = false;
      world.update(dt, elapsed, 0, 0);
      syncStateSnapshot();
      return;
    }
    world.reticleGroup.visible = screen === "playing";
    world.arcDots.visible = screen === "playing";
    if (screen === "playing") {
      const aimSpeed = 24 * dt;
      if (keys.has("ArrowLeft") || keys.has("KeyA")) setAim(aimTarget.x - aimSpeed, aimTarget.z);
      if (keys.has("ArrowRight") || keys.has("KeyD")) setAim(aimTarget.x + aimSpeed, aimTarget.z);
      if (keys.has("ArrowUp") || keys.has("KeyW")) setAim(aimTarget.x, aimTarget.z - aimSpeed);
      if (keys.has("ArrowDown") || keys.has("KeyS")) setAim(aimTarget.x, aimTarget.z + aimSpeed);
      const pads = navigator.getGamepads?.();
      const pad = pads?.[0];
      if (pad) {
        const ax = Math.abs(pad.axes[0] ?? 0) > 0.18 ? pad.axes[0] : 0;
        const ay = Math.abs(pad.axes[1] ?? 0) > 0.18 ? pad.axes[1] : 0;
        if (ax !== 0 || ay !== 0) {
          setAim(aimTarget.x + ax * 26 * dt, aimTarget.z + ay * 26 * dt);
        }
        if (pad.buttons[0]?.pressed || pad.buttons[7]?.pressed) {
          tryThrow();
        }
      }
      if (throwCooldown > 0) {
        throwCooldown = Math.max(0, throwCooldown - dt);
      }
      if ((pointerDown || keys.has("Space")) && throwCooldown <= 0) {
        tryThrow();
      }
      if (comboTimer > 0) {
        comboTimer -= dt;
        if (comboTimer <= 0) {
          combo = 1;
          comboTimer = 0;
        }
      }
      if (waveRemainingToSpawn > 0) {
        spawnTimer -= dt;
        if (spawnTimer <= 0) {
          const spawned = orcas.spawn(pickOrcaTypeForWave(wave), wave);
          if (spawned) {
            waveRemainingToSpawn--;
            const baseInterval = Math.max(0.58, 1.55 - wave * 0.11);
            spawnTimer = baseInterval * (0.78 + Math.random() * 0.45);
          } else {
            spawnTimer = 0.4;
          }
        }
      } else if (orcas.activeLivingCount === 0) {
        if (wavePauseTimer <= 0) {
          wavePauseTimer = 1.65;
          if (wave % 3 === 0 && lives < MAX_LIVES) {
            lives++;
            hud.spawnPopup({
              worldX: 0,
              worldY: 5,
              worldZ: 4.5,
              text: "+1 GLACIER!",
              kind: "chain"
            });
          }
        } else {
          wavePauseTimer -= dt;
          if (wavePauseTimer <= 0) {
            startWave(wave + 1);
          }
        }
      }
    }
    penguin.aimAt(aimTarget.x, aimTarget.z);
    const readyRatio = 1 - throwCooldown / THROW_COOLDOWN;
    penguin.update(dt, elapsed, readyRatio);
    if (screen === "playing") {
      penguin.getHandWorldPosition(handPos);
      const ft = grenades.computeFlightTime(handPos, aimTarget);
      world.updateAimVisuals(handPos, aimTarget, ft, GRENADE_GRAVITY, readyRatio);
    }
    const detonations = grenades.update(
      dt,
      (pos, r) => orcas.checkDirectHit(pos, r),
      (x, y, z) => vfx.spawnGrenadeTrail(x, y, z)
    );
    for (const det of detonations) {
      handleDetonation(det.x, det.y, det.z, det.isCluster, det.radius, det.blastId);
    }
    orcas.update(dt, elapsed, (bx, bz) => {
      if (screen !== "playing") return;
      lives = Math.max(0, lives - 1);
      combo = 1;
      comboTimer = 0;
      shakeIntensity = Math.max(shakeIntensity, 0.85);
      vfx.spawnSplash(bx, 1.4, bz, 16);
      audio.playSfx("breach", { volume: 0.9 });
      hud.spawnPopup({
        worldX: bx,
        worldY: 3.4,
        worldZ: bz,
        text: "GLACIER HIT!",
        kind: "breach"
      });
      if (lives <= 0) {
        triggerGameOver();
      }
    });
    vfx.update(dt, elapsed);
    world.update(dt, elapsed, shakeIntensity, fovKick);
    syncStateSnapshot();
  }
  const stateSnapshot = {
    screen,
    score,
    highScore,
    lives,
    maxLives: MAX_LIVES,
    wave,
    combo,
    maxCombo,
    comboTimer,
    activeOrcas: 0,
    activeGrenades: 0,
    orcasDefeated: 0,
    player: {
      x: PENGUIN_POS.x,
      y: PENGUIN_POS.y,
      z: PENGUIN_POS.z,
      aimX: aimTarget.x,
      aimZ: aimTarget.z,
      cooldown: 0
    }
  };
  function syncStateSnapshot() {
    stateSnapshot.screen = screen;
    stateSnapshot.score = score;
    stateSnapshot.highScore = highScore;
    stateSnapshot.lives = lives;
    stateSnapshot.wave = wave;
    stateSnapshot.combo = combo;
    stateSnapshot.maxCombo = maxCombo;
    stateSnapshot.comboTimer = Number(comboTimer.toFixed(2));
    stateSnapshot.activeOrcas = orcas.activeLivingCount;
    stateSnapshot.activeGrenades = grenades.activeCount;
    stateSnapshot.orcasDefeated = orcasDefeated;
    stateSnapshot.player.aimX = Number(aimTarget.x.toFixed(2));
    stateSnapshot.player.aimZ = Number(aimTarget.z.toFixed(2));
    stateSnapshot.player.cooldown = Number(throwCooldown.toFixed(2));
  }
  const handle = {
    state: stateSnapshot,
    sim(seconds) {
      const steps = Math.max(1, Math.round(seconds / (1 / 60)));
      const fixedDt = seconds / steps;
      for (let i = 0; i < steps; i++) {
        stepSimulation(Math.min(0.05, fixedDt));
      }
      hud.update(0.016, stateSnapshot, world.camera);
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    start() {
      startRun();
    },
    restart() {
      startRun();
    },
    throwAt(x, z) {
      return tryThrow(x, z);
    },
    setAim(x, z) {
      setAim(x, z);
    },
    triggerGameOverForTest() {
      lives = 0;
      triggerGameOver();
      syncStateSnapshot();
      hud.update(0.016, stateSnapshot, world.camera);
    }
  };
  window.game = handle;
  seedTitleScene();
  stepSimulation(0.016);
  await document.fonts.ready.catch(() => {
  });
  await warmupShaders({
    renderer: world.renderer,
    scene: world.scene,
    camera: world.camera,
    composer: world.composer
  });
  hud.setReady();
  const timer = new THREE6.Timer();
  function animate(now) {
    requestAnimationFrame(animate);
    timer.update(now);
    const dt = Math.min(0.05, timer.getDelta());
    if (!paused) {
      stepSimulation(dt);
      hud.update(dt, stateSnapshot, world.camera);
    }
    world.composer.render();
  }
  requestAnimationFrame(animate);
}
void boot();
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL21haW4udHMiLCAiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9zY2VuZS50cyIsICIuLi9zcmMvdmZ4LnRzIiwgIi4uL3NyYy9lbnRpdGllcy50cyIsICIuLi9zcmMvaHVkLnRzIiwgIi4uL3NyYy9zaGFkZXJXYXJtdXAudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB7IEdMVEZMb2FkZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvbG9hZGVycy9HTFRGTG9hZGVyLmpzJztcbmltcG9ydCB7IGNyZWF0ZUF1ZGlvIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9hdWRpbyc7XG5pbXBvcnQgeyBsb2FkU3RhdGUsIHNhdmVTdGF0ZSwgcmVnaXN0ZXJBdXRvU2F2ZSB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuaW1wb3J0IHsgQUlNX0JPVU5EUywgY3JlYXRlV29ybGRTY2VuZSwgUEVOR1VJTl9QT1MsIFdBVEVSX1kgfSBmcm9tICcuL3NjZW5lJztcbmltcG9ydCB7IFZmeFN5c3RlbSB9IGZyb20gJy4vdmZ4JztcbmltcG9ydCB7IEdSRU5BREVfR1JBVklUWSwgR3JlbmFkZU1hbmFnZXIsIE9yY2FNYW5hZ2VyLCBQZW5ndWluQ29udHJvbGxlciB9IGZyb20gJy4vZW50aXRpZXMnO1xuaW1wb3J0IHsgSHVkQ29udHJvbGxlciB9IGZyb20gJy4vaHVkJztcbmltcG9ydCB7IHdhcm11cFNoYWRlcnMgfSBmcm9tICcuL3NoYWRlcldhcm11cCc7XG5pbXBvcnQgdHlwZSB7IEdhbWVIYW5kbGUsIEdhbWVTdGF0ZVNuYXBzaG90LCBPcmNhVHlwZSwgU2NyZWVuU3RhdGUgfSBmcm9tICcuL3R5cGVzJztcblxuY29uc3QgTUFYX0xJVkVTID0gNTtcbmNvbnN0IFRIUk9XX0NPT0xET1dOID0gMC4zNjtcbmNvbnN0IENPTUJPX0RVUkFUSU9OID0gMy4yO1xuXG5jb25zdCBXQVZFX1RJVExFUyA9IFtcbiAgJ09SQ0EgU0NPVVRTIScsXG4gICdXRUFWSU5HIFBPRCEnLFxuICAnQ0hBUkdFUlMgSU5DT01JTkchJyxcbiAgJ1BPRCBMRUFERVIgQUxFUlQhJyxcbiAgJ0FSQ1RJQyBGUkVOWlkhJyxcbiAgJ09SQ0EgQkxJVFohJyxcbl07XG5cbmFzeW5jIGZ1bmN0aW9uIGJvb3QoKSB7XG4gIGNvbnN0IGNhbnZhcyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lLWNhbnZhcycpIGFzIEhUTUxDYW52YXNFbGVtZW50O1xuXG4gIC8vIEF1ZGlvIHNldHVwIHZpYSBAcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvXG4gIGNvbnN0IGF1ZGlvID0gY3JlYXRlQXVkaW8oe1xuICAgIGJnbVZvbHVtZTogMC4zNixcbiAgICBzZnhWb2x1bWU6IDAuODUsXG4gICAgbXV0ZVN0b3JhZ2VLZXk6ICdwZW5ndWluX2dyZW5hZGVfYmxpdHpfbXV0ZWQnLFxuICAgIGRlZmF1bHRTZnhNaW5HYXBNczogMzUsXG4gIH0pO1xuXG4gIC8vIExvYWQgcGVyc2lzdGVkIGhpZ2ggc2NvcmUgKyAzRCBtb2RlbHMgKyBhdWRpbyBpbiBwYXJhbGxlbFxuICBjb25zdCBsb2FkZXIgPSBuZXcgR0xURkxvYWRlcigpO1xuICBjb25zdCBbc2F2ZWRIaWdoU2NvcmUsIHBlbmd1aW5HbHRmLCBvcmNhR2x0ZiwgZ3JlbmFkZUdsdGYsIHByb3BzR2x0Zl0gPSBhd2FpdCBQcm9taXNlLmFsbChbXG4gICAgbG9hZFN0YXRlPG51bWJlcj4oJ2hpZ2hfc2NvcmUnLCAwKS5jYXRjaCgoKSA9PiAwKSxcbiAgICBsb2FkZXIubG9hZEFzeW5jKCdhc3NldHMvbW9kZWxzL3Blbmd1aW4uZ2xiJyksXG4gICAgbG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9vcmNhLmdsYicpLFxuICAgIGxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvZ3JlbmFkZS5nbGInKSxcbiAgICBsb2FkZXIubG9hZEFzeW5jKCdhc3NldHMvbW9kZWxzL2ljZV9wcm9wcy5nbGInKSxcbiAgICBhdWRpby5sb2FkKHtcbiAgICAgIGJnbTogJ2Fzc2V0cy9hdWRpby9iZ20ubXAzJyxcbiAgICAgIHRocm93OiAnYXNzZXRzL2F1ZGlvL3Rocm93LndhdicsXG4gICAgICBleHBsb3Npb25fYmlnOiAnYXNzZXRzL2F1ZGlvL2V4cGxvc2lvbl9iaWcud2F2JyxcbiAgICAgIGV4cGxvc2lvbl9taW5pOiAnYXNzZXRzL2F1ZGlvL2V4cGxvc2lvbl9taW5pLndhdicsXG4gICAgICBzcGxhc2g6ICdhc3NldHMvYXVkaW8vc3BsYXNoLndhdicsXG4gICAgICBjb21ibzogJ2Fzc2V0cy9hdWRpby9jb21iby53YXYnLFxuICAgICAgb3JjYV9oaXQ6ICdhc3NldHMvYXVkaW8vb3JjYV9oaXQud2F2JyxcbiAgICAgIGJyZWFjaDogJ2Fzc2V0cy9hdWRpby9icmVhY2gud2F2JyxcbiAgICAgIHdhdmVfY2xlYXI6ICdhc3NldHMvYXVkaW8vd2F2ZV9jbGVhci53YXYnLFxuICAgICAgZ2FtZW92ZXI6ICdhc3NldHMvYXVkaW8vZ2FtZW92ZXIud2F2JyxcbiAgICAgIHVpX2NsaWNrOiAnYXNzZXRzL2F1ZGlvL3VpX2NsaWNrLndhdicsXG4gICAgfSksXG4gIF0pO1xuXG4gIC8vIEJ1aWxkIHdvcmxkLCBWRlgsIGFuZCBlbnRpdHkgcG9vbHNcbiAgY29uc3Qgd29ybGQgPSBjcmVhdGVXb3JsZFNjZW5lKGNhbnZhcywgcHJvcHNHbHRmLnNjZW5lKTtcbiAgY29uc3QgdmZ4ID0gbmV3IFZmeFN5c3RlbSh3b3JsZC5zY2VuZSk7XG4gIGNvbnN0IHBlbmd1aW4gPSBuZXcgUGVuZ3VpbkNvbnRyb2xsZXIocGVuZ3VpbkdsdGYuc2NlbmUsIGdyZW5hZGVHbHRmLnNjZW5lKTtcbiAgd29ybGQuc2NlbmUuYWRkKHBlbmd1aW4ucm9vdCk7XG4gIGNvbnN0IGdyZW5hZGVzID0gbmV3IEdyZW5hZGVNYW5hZ2VyKHdvcmxkLnNjZW5lLCBncmVuYWRlR2x0Zi5zY2VuZSk7XG4gIGNvbnN0IG9yY2FzID0gbmV3IE9yY2FNYW5hZ2VyKHdvcmxkLnNjZW5lLCBvcmNhR2x0Zi5zY2VuZSk7XG5cbiAgLy8gR2FtZSBzdGF0ZVxuICBsZXQgc2NyZWVuOiBTY3JlZW5TdGF0ZSA9ICd0aXRsZSc7XG4gIGxldCBwYXVzZWQgPSBmYWxzZTtcbiAgbGV0IGVsYXBzZWQgPSAwO1xuICBsZXQgc2NvcmUgPSAwO1xuICBsZXQgaGlnaFNjb3JlID0gTnVtYmVyLmlzRmluaXRlKHNhdmVkSGlnaFNjb3JlKSA/IE1hdGgubWF4KDAsIE1hdGguZmxvb3Ioc2F2ZWRIaWdoU2NvcmUpKSA6IDA7XG4gIGxldCBsaXZlcyA9IE1BWF9MSVZFUztcbiAgbGV0IHdhdmUgPSAxO1xuICBsZXQgY29tYm8gPSAxO1xuICBsZXQgbWF4Q29tYm8gPSAxO1xuICBsZXQgY29tYm9UaW1lciA9IDA7XG4gIGxldCBvcmNhc0RlZmVhdGVkID0gMDtcblxuICAvLyBXYXZlIHNwYXduZXIgc3RhdGVcbiAgbGV0IHdhdmVSZW1haW5pbmdUb1NwYXduID0gMDtcbiAgbGV0IHNwYXduVGltZXIgPSAwO1xuICBsZXQgd2F2ZVBhdXNlVGltZXIgPSAwO1xuXG4gIC8vIEFpbSAmIGZpcmluZyBzdGF0ZVxuICBjb25zdCBhaW1UYXJnZXQgPSBuZXcgVEhSRUUuVmVjdG9yMygwLCBXQVRFUl9ZLCAtMTQpO1xuICBjb25zdCBoYW5kUG9zID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcbiAgbGV0IHRocm93Q29vbGRvd24gPSAwO1xuICBsZXQgcG9pbnRlckRvd24gPSBmYWxzZTtcbiAgbGV0IHNoYWtlSW50ZW5zaXR5ID0gMDtcbiAgbGV0IGZvdktpY2sgPSAwO1xuXG4gIC8vIFRyYWNrIGNoYWluIGtpbGxzIHBlciBibGFzdElkXG4gIGNvbnN0IGJsYXN0SGl0c0NvdW50ID0gbmV3IE1hcDxudW1iZXIsIG51bWJlcj4oKTtcblxuICAvLyBLZXlib2FyZCAmIGdhbWVwYWQgYWltaW5nIHN0YXRlXG4gIGNvbnN0IGtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcblxuICAvLyBIVUQgY29udHJvbGxlclxuICBjb25zdCBodWQgPSBuZXcgSHVkQ29udHJvbGxlcihcbiAgICBNQVhfTElWRVMsXG4gICAgKCkgPT4gc3RhcnRSdW4oKSxcbiAgICAoKSA9PiBzdGFydFJ1bigpLFxuICAgICgpID0+IHtcbiAgICAgIGNvbnN0IG0gPSBhdWRpby50b2dnbGVNdXRlKCk7XG4gICAgICByZXR1cm4gbTtcbiAgICB9XG4gICk7XG4gIGh1ZC5zZXRNdXRlZEljb24oYXVkaW8uaXNNdXRlZCgpKTtcblxuICAvLyBBdXRvLXNhdmUgbGlmZXRpbWUgaGlnaCBzY29yZSBvbiB0YWIgaGlkZS9jbG9zZVxuICByZWdpc3RlckF1dG9TYXZlKFxuICAgICgpID0+ICh7IGhpZ2hfc2NvcmU6IE1hdGgubWF4KGhpZ2hTY29yZSwgc2NvcmUpIH0pLFxuICAgIHsgaW50ZXJ2YWxNczogMTIwMDAgfVxuICApO1xuXG4gIC8vIFNwYXduIGEgY291cGxlIGRlY29yYXRpdmUgYmFja2dyb3VuZCBvcmNhcyBvbiB0aGUgdGl0bGUgc2NyZWVuXG4gIGZ1bmN0aW9uIHNlZWRUaXRsZVNjZW5lKCkge1xuICAgIG9yY2FzLmNsZWFyQWxsKCk7XG4gICAgZ3JlbmFkZXMuY2xlYXJBbGwoKTtcbiAgICBvcmNhcy5zcGF3bignc2NvdXQnLCAxKTtcbiAgICBvcmNhcy5zcGF3bignd2VhdmVyJywgMSk7XG4gIH1cblxuICBmdW5jdGlvbiBzdGFydFdhdmUodzogbnVtYmVyKSB7XG4gICAgd2F2ZSA9IHc7XG4gICAgd2F2ZVJlbWFpbmluZ1RvU3Bhd24gPSA2ICsgdyAqIDM7XG4gICAgc3Bhd25UaW1lciA9IDAuNDU7XG4gICAgY29uc3QgdGl0bGUgPSBXQVZFX1RJVExFU1sodyAtIDEpICUgV0FWRV9USVRMRVMubGVuZ3RoXTtcbiAgICBodWQuc2hvd1dhdmVCYW5uZXIodywgdGl0bGUpO1xuICAgIGlmICh3ID4gMSkge1xuICAgICAgYXVkaW8ucGxheVNmeCgnd2F2ZV9jbGVhcicsIHsgdm9sdW1lOiAwLjc1IH0pO1xuICAgIH1cbiAgfVxuXG4gIGZ1bmN0aW9uIHN0YXJ0UnVuKCkge1xuICAgIGF1ZGlvLnVubG9jaygpO1xuICAgIGF1ZGlvLnBsYXlTZngoJ3VpX2NsaWNrJywgeyB2b2x1bWU6IDAuNyB9KTtcbiAgICBhdWRpby5wbGF5QmdtKCdiZ20nLCB7IGxvb3A6IHRydWUsIHZvbHVtZTogMC4zNCwgZmFkZU1zOiAzNTAgfSk7XG5cbiAgICBzY3JlZW4gPSAncGxheWluZyc7XG4gICAgcGF1c2VkID0gZmFsc2U7XG4gICAgc2NvcmUgPSAwO1xuICAgIGxpdmVzID0gTUFYX0xJVkVTO1xuICAgIGNvbWJvID0gMTtcbiAgICBtYXhDb21ibyA9IDE7XG4gICAgY29tYm9UaW1lciA9IDA7XG4gICAgb3JjYXNEZWZlYXRlZCA9IDA7XG4gICAgdGhyb3dDb29sZG93biA9IDA7XG4gICAgc2hha2VJbnRlbnNpdHkgPSAwO1xuICAgIGZvdktpY2sgPSAwO1xuICAgIGJsYXN0SGl0c0NvdW50LmNsZWFyKCk7XG5cbiAgICBvcmNhcy5jbGVhckFsbCgpO1xuICAgIGdyZW5hZGVzLmNsZWFyQWxsKCk7XG4gICAgaHVkLnJlc2V0UnVuVWkoKTtcbiAgICBzdGFydFdhdmUoMSk7XG4gICAgLy8gSW1tZWRpYXRlIGZpcnN0IG9yY2Egc28gYWN0aW9uIHN0YXJ0cyB3aXRoaW4gYSBzZWNvbmQhXG4gICAgb3JjYXMuc3Bhd24oJ3Njb3V0JywgMSk7XG4gICAgd2F2ZVJlbWFpbmluZ1RvU3Bhd24gPSBNYXRoLm1heCgwLCB3YXZlUmVtYWluaW5nVG9TcGF3biAtIDEpO1xuICB9XG5cbiAgZnVuY3Rpb24gdHJpZ2dlckdhbWVPdmVyKCkge1xuICAgIGlmIChzY3JlZW4gPT09ICdnYW1lb3ZlcicpIHJldHVybjtcbiAgICBzY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgIHBvaW50ZXJEb3duID0gZmFsc2U7XG4gICAgYXVkaW8ucGxheVNmeCgnZ2FtZW92ZXInLCB7IHZvbHVtZTogMC44IH0pO1xuICAgIGlmIChzY29yZSA+IGhpZ2hTY29yZSkge1xuICAgICAgaGlnaFNjb3JlID0gc2NvcmU7XG4gICAgICB2b2lkIHNhdmVTdGF0ZSgnaGlnaF9zY29yZScsIGhpZ2hTY29yZSk7XG4gICAgfVxuICB9XG5cbiAgZnVuY3Rpb24gc2V0QWltKHg6IG51bWJlciwgejogbnVtYmVyKSB7XG4gICAgYWltVGFyZ2V0LnggPSBNYXRoLm1heChBSU1fQk9VTkRTLm1pblgsIE1hdGgubWluKEFJTV9CT1VORFMubWF4WCwgeCkpO1xuICAgIGFpbVRhcmdldC56ID0gTWF0aC5tYXgoQUlNX0JPVU5EUy5taW5aLCBNYXRoLm1pbihBSU1fQk9VTkRTLm1heFosIHopKTtcbiAgICBhaW1UYXJnZXQueSA9IFdBVEVSX1k7XG4gIH1cblxuICBmdW5jdGlvbiB0cnlUaHJvdyh0eCA9IGFpbVRhcmdldC54LCB0eiA9IGFpbVRhcmdldC56KTogYm9vbGVhbiB7XG4gICAgaWYgKHNjcmVlbiAhPT0gJ3BsYXlpbmcnIHx8IHBhdXNlZCB8fCB0aHJvd0Nvb2xkb3duID4gMCkgcmV0dXJuIGZhbHNlO1xuICAgIHNldEFpbSh0eCwgdHopO1xuICAgIHBlbmd1aW4uYWltQXQoYWltVGFyZ2V0LngsIGFpbVRhcmdldC56KTtcbiAgICBwZW5ndWluLmdldEhhbmRXb3JsZFBvc2l0aW9uKGhhbmRQb3MpO1xuICAgIGNvbnN0IGZ0ID0gZ3JlbmFkZXMubGF1bmNoTWFpbihoYW5kUG9zLCBhaW1UYXJnZXQpO1xuICAgIGlmIChmdCA8PSAwKSByZXR1cm4gZmFsc2U7XG5cbiAgICB0aHJvd0Nvb2xkb3duID0gVEhST1dfQ09PTERPV047XG4gICAgcGVuZ3Vpbi50cmlnZ2VyVGhyb3coKTtcbiAgICBhdWRpby5wbGF5U2Z4KCd0aHJvdycsIHsgdm9sdW1lOiAwLjcyLCBqaXR0ZXI6IDAuMSB9KTtcbiAgICByZXR1cm4gdHJ1ZTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHBpY2tPcmNhVHlwZUZvcldhdmUodzogbnVtYmVyKTogT3JjYVR5cGUge1xuICAgIGNvbnN0IHIgPSBNYXRoLnJhbmRvbSgpO1xuICAgIGlmICh3ID09PSAxKSByZXR1cm4gciA8IDAuNzIgPyAnc2NvdXQnIDogJ3dlYXZlcic7XG4gICAgaWYgKHcgPT09IDIpIHJldHVybiByIDwgMC40NSA/ICdzY291dCcgOiByIDwgMC44ID8gJ3dlYXZlcicgOiAnY2hhcmdlcic7XG4gICAgaWYgKHIgPCAwLjE0KSByZXR1cm4gJ2xlYWRlcic7XG4gICAgaWYgKHIgPCAwLjQyKSByZXR1cm4gJ2NoYXJnZXInO1xuICAgIGlmIChyIDwgMC43NCkgcmV0dXJuICd3ZWF2ZXInO1xuICAgIHJldHVybiAnc2NvdXQnO1xuICB9XG5cbiAgZnVuY3Rpb24gaGFuZGxlRGV0b25hdGlvbihcbiAgICB4OiBudW1iZXIsXG4gICAgeTogbnVtYmVyLFxuICAgIHo6IG51bWJlcixcbiAgICBpc0NsdXN0ZXI6IGJvb2xlYW4sXG4gICAgcmFkaXVzOiBudW1iZXIsXG4gICAgYmxhc3RJZDogbnVtYmVyLFxuICAgIGlzQm9udXNDaGFpbiA9IGZhbHNlXG4gICkge1xuICAgIGlmIChpc0NsdXN0ZXIpIHtcbiAgICAgIHZmeC5zcGF3bk1pbmlFeHBsb3Npb24oeCwgeSwgeik7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdleHBsb3Npb25fbWluaScsIHsgdm9sdW1lOiAwLjY4LCBqaXR0ZXI6IDAuMTIgfSk7XG4gICAgICBzaGFrZUludGVuc2l0eSA9IE1hdGgubWF4KHNoYWtlSW50ZW5zaXR5LCAwLjI0KTtcbiAgICB9IGVsc2Uge1xuICAgICAgdmZ4LnNwYXduQmlnRXhwbG9zaW9uKHgsIHksIHopO1xuICAgICAgYXVkaW8ucGxheVNmeCgnZXhwbG9zaW9uX2JpZycsIHsgdm9sdW1lOiAwLjg1LCBqaXR0ZXI6IDAuMDggfSk7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdzcGxhc2gnLCB7IHZvbHVtZTogMC40NSwgaml0dGVyOiAwLjE1IH0pO1xuICAgICAgc2hha2VJbnRlbnNpdHkgPSBNYXRoLm1heChzaGFrZUludGVuc2l0eSwgMC41Nik7XG4gICAgICBmb3ZLaWNrID0gTWF0aC5tYXgoZm92S2ljaywgMi42KTtcbiAgICB9XG5cbiAgICBjb25zdCBoaXRzID0gb3JjYXMuYXBwbHlCbGFzdCh4LCB6LCByYWRpdXMsIGlzQ2x1c3RlciA/IDEgOiAxKTtcbiAgICBpZiAoaGl0cy5sZW5ndGggPiAwKSB7XG4gICAgICBjb25zdCBwcmV2SGl0cyA9IGJsYXN0SGl0c0NvdW50LmdldChibGFzdElkKSA/PyAwO1xuICAgICAgY29uc3QgdG90YWxIaXRzID0gcHJldkhpdHMgKyBoaXRzLmxlbmd0aDtcbiAgICAgIGJsYXN0SGl0c0NvdW50LnNldChibGFzdElkLCB0b3RhbEhpdHMpO1xuXG4gICAgICBpZiAoYmxhc3RIaXRzQ291bnQuc2l6ZSA+IDQwKSB7XG4gICAgICAgIGNvbnN0IGZpcnN0S2V5ID0gYmxhc3RIaXRzQ291bnQua2V5cygpLm5leHQoKS52YWx1ZTtcbiAgICAgICAgaWYgKGZpcnN0S2V5ICE9PSB1bmRlZmluZWQpIGJsYXN0SGl0c0NvdW50LmRlbGV0ZShmaXJzdEtleSk7XG4gICAgICB9XG5cbiAgICAgIGZvciAoY29uc3QgaCBvZiBoaXRzKSB7XG4gICAgICAgIGlmIChoLmtpbGxlZCkge1xuICAgICAgICAgIG9yY2FzRGVmZWF0ZWQrKztcbiAgICAgICAgICBjb21ibyA9IE1hdGgubWluKDEyLCBjb21ibyArIDEpO1xuICAgICAgICAgIG1heENvbWJvID0gTWF0aC5tYXgobWF4Q29tYm8sIGNvbWJvKTtcbiAgICAgICAgICBjb21ib1RpbWVyID0gQ09NQk9fRFVSQVRJT047XG5cbiAgICAgICAgICBjb25zdCBjaGFpbkJvbnVzID0gdG90YWxIaXRzID49IDIgfHwgaXNDbHVzdGVyIHx8IGlzQm9udXNDaGFpbiA/IDEuNSA6IDEuMDtcbiAgICAgICAgICBjb25zdCBwdHMgPSBNYXRoLnJvdW5kKGgucG9pbnRzICogY29tYm8gKiBjaGFpbkJvbnVzKTtcbiAgICAgICAgICBzY29yZSArPSBwdHM7XG4gICAgICAgICAgaWYgKHNjb3JlID4gaGlnaFNjb3JlKSBoaWdoU2NvcmUgPSBzY29yZTtcblxuICAgICAgICAgIGNvbnN0IGxhYmVsID1cbiAgICAgICAgICAgIHRvdGFsSGl0cyA+PSAzXG4gICAgICAgICAgICAgID8gYE1FR0EgQ0hBSU4gKyR7cHRzfSFgXG4gICAgICAgICAgICAgIDogdG90YWxIaXRzID09PSAyIHx8IGlzQ2x1c3RlclxuICAgICAgICAgICAgICAgID8gYENIQUlOIHgke2NvbWJvfSEgKyR7cHRzfWBcbiAgICAgICAgICAgICAgICA6IGArJHtwdHN9YDtcbiAgICAgICAgICBodWQuc3Bhd25Qb3B1cCh7XG4gICAgICAgICAgICB3b3JsZFg6IGgueCxcbiAgICAgICAgICAgIHdvcmxkWTogaC55LFxuICAgICAgICAgICAgd29ybGRaOiBoLnosXG4gICAgICAgICAgICB0ZXh0OiBsYWJlbCxcbiAgICAgICAgICAgIGtpbmQ6IHRvdGFsSGl0cyA+PSAyIHx8IGlzQ2x1c3RlciA/ICdjaGFpbicgOiAnbm9ybWFsJyxcbiAgICAgICAgICB9KTtcblxuICAgICAgICAgIGF1ZGlvLnBsYXlTZngoJ29yY2FfaGl0JywgeyB2b2x1bWU6IDAuNjUsIHJhdGU6IDAuOTUgKyBNYXRoLm1pbigwLjQ1LCBjb21ibyAqIDAuMDUpIH0pO1xuICAgICAgICAgIGlmIChjb21ibyA+PSAyKSB7XG4gICAgICAgICAgICBhdWRpby5wbGF5U2Z4KCdjb21ibycsIHsgdm9sdW1lOiAwLjY1LCByYXRlOiAwLjkgKyBNYXRoLm1pbigwLjYsIGNvbWJvICogMC4wNikgfSk7XG4gICAgICAgICAgfVxuXG4gICAgICAgICAgLy8gUG9kIExlYWRlciB0cmlnZ2VycyBhbiBleHRyYSBtYXNzaXZlIGNoYWluIGJsYXN0IHdoZW4gZGVmZWF0ZWQhXG4gICAgICAgICAgaWYgKGguaXNMZWFkZXJDaGFpbikge1xuICAgICAgICAgICAgaGFuZGxlRGV0b25hdGlvbihoLngsIDAuNSwgaC56LCBmYWxzZSwgNi40LCBibGFzdElkLCB0cnVlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgLy8gRGFtYWdlZCBtdWx0aS1IUCBvcmNhXG4gICAgICAgICAgY29tYm9UaW1lciA9IE1hdGgubWF4KGNvbWJvVGltZXIsIENPTUJPX0RVUkFUSU9OICogMC43NSk7XG4gICAgICAgICAgaHVkLnNwYXduUG9wdXAoe1xuICAgICAgICAgICAgd29ybGRYOiBoLngsXG4gICAgICAgICAgICB3b3JsZFk6IGgueSxcbiAgICAgICAgICAgIHdvcmxkWjogaC56LFxuICAgICAgICAgICAgdGV4dDogJ0NSQUNLIScsXG4gICAgICAgICAgICBraW5kOiAnbm9ybWFsJyxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBhdWRpby5wbGF5U2Z4KCdvcmNhX2hpdCcsIHsgdm9sdW1lOiAwLjU1LCByYXRlOiAwLjggfSk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICAvLyAtLS0gUE9JTlRFUiAmIFJBWUNBU1QgQUlNSU5HIC0tLVxuICBjb25zdCByYXljYXN0ZXIgPSBuZXcgVEhSRUUuUmF5Y2FzdGVyKCk7XG4gIGNvbnN0IG5kYyA9IG5ldyBUSFJFRS5WZWN0b3IyKCk7XG4gIGNvbnN0IHdhdGVyUGxhbmUgPSBuZXcgVEhSRUUuUGxhbmUobmV3IFRIUkVFLlZlY3RvcjMoMCwgMSwgMCksIC1XQVRFUl9ZKTtcbiAgY29uc3QgaGl0UG9pbnQgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuXG4gIGZ1bmN0aW9uIHVwZGF0ZUFpbUZyb21DbGllbnRYWShjbGllbnRYOiBudW1iZXIsIGNsaWVudFk6IG51bWJlcikge1xuICAgIGNvbnN0IHJlY3QgPSBjYW52YXMuZ2V0Qm91bmRpbmdDbGllbnRSZWN0KCk7XG4gICAgbmRjLnggPSAoKGNsaWVudFggLSByZWN0LmxlZnQpIC8gTWF0aC5tYXgoMSwgcmVjdC53aWR0aCkpICogMiAtIDE7XG4gICAgbmRjLnkgPSAtKChjbGllbnRZIC0gcmVjdC50b3ApIC8gTWF0aC5tYXgoMSwgcmVjdC5oZWlnaHQpKSAqIDIgKyAxO1xuICAgIHJheWNhc3Rlci5zZXRGcm9tQ2FtZXJhKG5kYywgd29ybGQuY2FtZXJhKTtcbiAgICBpZiAocmF5Y2FzdGVyLnJheS5pbnRlcnNlY3RQbGFuZSh3YXRlclBsYW5lLCBoaXRQb2ludCkpIHtcbiAgICAgIHNldEFpbShoaXRQb2ludC54LCBoaXRQb2ludC56KTtcbiAgICB9XG4gIH1cblxuICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcm1vdmUnLCAoZSkgPT4ge1xuICAgIHVwZGF0ZUFpbUZyb21DbGllbnRYWShlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gIH0pO1xuXG4gIGNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIChlKSA9PiB7XG4gICAgaWYgKHNjcmVlbiAhPT0gJ3BsYXlpbmcnKSByZXR1cm47XG4gICAgYXVkaW8udW5sb2NrKCk7XG4gICAgcG9pbnRlckRvd24gPSB0cnVlO1xuICAgIHVwZGF0ZUFpbUZyb21DbGllbnRYWShlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gICAgdHJ5VGhyb3coKTtcbiAgfSk7XG5cbiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJ1cCcsICgpID0+IHtcbiAgICBwb2ludGVyRG93biA9IGZhbHNlO1xuICB9KTtcblxuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmNhbmNlbCcsICgpID0+IHtcbiAgICBwb2ludGVyRG93biA9IGZhbHNlO1xuICB9KTtcblxuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigna2V5ZG93bicsIChlKSA9PiB7XG4gICAga2V5cy5hZGQoZS5jb2RlKTtcbiAgICBpZiAoZS5jb2RlID09PSAnU3BhY2UnIHx8IGUuY29kZSA9PT0gJ0VudGVyJykge1xuICAgICAgaWYgKHNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgICAgYXVkaW8udW5sb2NrKCk7XG4gICAgICAgIHRyeVRocm93KCk7XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChlLmNvZGUgPT09ICdLZXlNJykge1xuICAgICAgY29uc3QgbSA9IGF1ZGlvLnRvZ2dsZU11dGUoKTtcbiAgICAgIGh1ZC5zZXRNdXRlZEljb24obSk7XG4gICAgfVxuICB9KTtcblxuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigna2V5dXAnLCAoZSkgPT4ge1xuICAgIGtleXMuZGVsZXRlKGUuY29kZSk7XG4gIH0pO1xuXG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdyZXNpemUnLCAoKSA9PiB7XG4gICAgd29ybGQucmVzaXplKCk7XG4gIH0pO1xuXG4gIGNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCd3ZWJnbGNvbnRleHRsb3N0JywgKGUpID0+IHtcbiAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgcGF1c2VkID0gdHJ1ZTtcbiAgfSk7XG5cbiAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ3dlYmdsY29udGV4dHJlc3RvcmVkJywgKCkgPT4ge1xuICAgIHBhdXNlZCA9IGZhbHNlO1xuICB9KTtcblxuICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCd2aXNpYmlsaXR5Y2hhbmdlJywgKCkgPT4ge1xuICAgIGlmIChkb2N1bWVudC5oaWRkZW4pIHtcbiAgICAgIHBvaW50ZXJEb3duID0gZmFsc2U7XG4gICAgICBhdWRpby5jb250ZXh0Py5zdXNwZW5kKCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIH0gZWxzZSB7XG4gICAgICBhdWRpby5jb250ZXh0Py5yZXN1bWUoKS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgfVxuICB9KTtcblxuICAvLyAtLS0gU0lNVUxBVElPTiBTVEVQIC0tLVxuICBmdW5jdGlvbiBzdGVwU2ltdWxhdGlvbihkdDogbnVtYmVyKSB7XG4gICAgZWxhcHNlZCArPSBkdDtcblxuICAgIC8vIERlY2F5IGNhbWVyYSBwdW5jaCAmIHNoYWtlXG4gICAgc2hha2VJbnRlbnNpdHkgPSBNYXRoLm1heCgwLCBzaGFrZUludGVuc2l0eSAtIGR0ICogMi4yKTtcbiAgICBmb3ZLaWNrID0gTWF0aC5tYXgoMCwgZm92S2ljayAtIGR0ICogMTEuMCk7XG5cbiAgICBpZiAoc2NyZWVuID09PSAndGl0bGUnKSB7XG4gICAgICAvLyBMaXZlbHkgdGl0bGUgc2NyZWVuIGRlbW8gYW5pbWF0aW9uXG4gICAgICBzZXRBaW0oTWF0aC5zaW4oZWxhcHNlZCAqIDAuNykgKiA4LCAtMTUgKyBNYXRoLmNvcyhlbGFwc2VkICogMC41KSAqIDQpO1xuICAgICAgcGVuZ3Vpbi5haW1BdChhaW1UYXJnZXQueCwgYWltVGFyZ2V0LnopO1xuICAgICAgcGVuZ3Vpbi51cGRhdGUoZHQsIGVsYXBzZWQsIDEpO1xuICAgICAgb3JjYXMudXBkYXRlKGR0LCBlbGFwc2VkLCAoKSA9PiB7XG4gICAgICAgIG9yY2FzLnNwYXduKCdzY291dCcsIDEpO1xuICAgICAgfSk7XG4gICAgICBpZiAob3JjYXMuYWN0aXZlTGl2aW5nQ291bnQgPCAyKSB7XG4gICAgICAgIG9yY2FzLnNwYXduKE1hdGgucmFuZG9tKCkgPCAwLjUgPyAnc2NvdXQnIDogJ3dlYXZlcicsIDEpO1xuICAgICAgfVxuICAgICAgdmZ4LnVwZGF0ZShkdCwgZWxhcHNlZCk7XG4gICAgICB3b3JsZC5yZXRpY2xlR3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgd29ybGQuYXJjRG90cy52aXNpYmxlID0gZmFsc2U7XG4gICAgICB3b3JsZC51cGRhdGUoZHQsIGVsYXBzZWQsIDAsIDApO1xuICAgICAgc3luY1N0YXRlU25hcHNob3QoKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICB3b3JsZC5yZXRpY2xlR3JvdXAudmlzaWJsZSA9IHNjcmVlbiA9PT0gJ3BsYXlpbmcnO1xuICAgIHdvcmxkLmFyY0RvdHMudmlzaWJsZSA9IHNjcmVlbiA9PT0gJ3BsYXlpbmcnO1xuXG4gICAgaWYgKHNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAvLyBLZXlib2FyZCAvIEdhbWVwYWQgcmV0aWNsZSBtb3ZlbWVudFxuICAgICAgY29uc3QgYWltU3BlZWQgPSAyNCAqIGR0O1xuICAgICAgaWYgKGtleXMuaGFzKCdBcnJvd0xlZnQnKSB8fCBrZXlzLmhhcygnS2V5QScpKSBzZXRBaW0oYWltVGFyZ2V0LnggLSBhaW1TcGVlZCwgYWltVGFyZ2V0LnopO1xuICAgICAgaWYgKGtleXMuaGFzKCdBcnJvd1JpZ2h0JykgfHwga2V5cy5oYXMoJ0tleUQnKSkgc2V0QWltKGFpbVRhcmdldC54ICsgYWltU3BlZWQsIGFpbVRhcmdldC56KTtcbiAgICAgIGlmIChrZXlzLmhhcygnQXJyb3dVcCcpIHx8IGtleXMuaGFzKCdLZXlXJykpIHNldEFpbShhaW1UYXJnZXQueCwgYWltVGFyZ2V0LnogLSBhaW1TcGVlZCk7XG4gICAgICBpZiAoa2V5cy5oYXMoJ0Fycm93RG93bicpIHx8IGtleXMuaGFzKCdLZXlTJykpIHNldEFpbShhaW1UYXJnZXQueCwgYWltVGFyZ2V0LnogKyBhaW1TcGVlZCk7XG5cbiAgICAgIC8vIEhhcmR3YXJlIGdhbWVwYWQgcG9sbGluZ1xuICAgICAgY29uc3QgcGFkcyA9IG5hdmlnYXRvci5nZXRHYW1lcGFkcz8uKCk7XG4gICAgICBjb25zdCBwYWQgPSBwYWRzPy5bMF07XG4gICAgICBpZiAocGFkKSB7XG4gICAgICAgIGNvbnN0IGF4ID0gTWF0aC5hYnMocGFkLmF4ZXNbMF0gPz8gMCkgPiAwLjE4ID8gcGFkLmF4ZXNbMF0gOiAwO1xuICAgICAgICBjb25zdCBheSA9IE1hdGguYWJzKHBhZC5heGVzWzFdID8/IDApID4gMC4xOCA/IHBhZC5heGVzWzFdIDogMDtcbiAgICAgICAgaWYgKGF4ICE9PSAwIHx8IGF5ICE9PSAwKSB7XG4gICAgICAgICAgc2V0QWltKGFpbVRhcmdldC54ICsgYXggKiAyNiAqIGR0LCBhaW1UYXJnZXQueiArIGF5ICogMjYgKiBkdCk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHBhZC5idXR0b25zWzBdPy5wcmVzc2VkIHx8IHBhZC5idXR0b25zWzddPy5wcmVzc2VkKSB7XG4gICAgICAgICAgdHJ5VGhyb3coKTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBDb29sZG93biAmIHJhcGlkLWZpcmUgd2hpbGUgaG9sZGluZyBwb2ludGVyL3NwYWNlXG4gICAgICBpZiAodGhyb3dDb29sZG93biA+IDApIHtcbiAgICAgICAgdGhyb3dDb29sZG93biA9IE1hdGgubWF4KDAsIHRocm93Q29vbGRvd24gLSBkdCk7XG4gICAgICB9XG4gICAgICBpZiAoKHBvaW50ZXJEb3duIHx8IGtleXMuaGFzKCdTcGFjZScpKSAmJiB0aHJvd0Nvb2xkb3duIDw9IDApIHtcbiAgICAgICAgdHJ5VGhyb3coKTtcbiAgICAgIH1cblxuICAgICAgLy8gQ29tYm8gZGVjYXlcbiAgICAgIGlmIChjb21ib1RpbWVyID4gMCkge1xuICAgICAgICBjb21ib1RpbWVyIC09IGR0O1xuICAgICAgICBpZiAoY29tYm9UaW1lciA8PSAwKSB7XG4gICAgICAgICAgY29tYm8gPSAxO1xuICAgICAgICAgIGNvbWJvVGltZXIgPSAwO1xuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIC8vIFdhdmUgc3Bhd25pbmcgbG9naWNcbiAgICAgIGlmICh3YXZlUmVtYWluaW5nVG9TcGF3biA+IDApIHtcbiAgICAgICAgc3Bhd25UaW1lciAtPSBkdDtcbiAgICAgICAgaWYgKHNwYXduVGltZXIgPD0gMCkge1xuICAgICAgICAgIGNvbnN0IHNwYXduZWQgPSBvcmNhcy5zcGF3bihwaWNrT3JjYVR5cGVGb3JXYXZlKHdhdmUpLCB3YXZlKTtcbiAgICAgICAgICBpZiAoc3Bhd25lZCkge1xuICAgICAgICAgICAgd2F2ZVJlbWFpbmluZ1RvU3Bhd24tLTtcbiAgICAgICAgICAgIGNvbnN0IGJhc2VJbnRlcnZhbCA9IE1hdGgubWF4KDAuNTgsIDEuNTUgLSB3YXZlICogMC4xMSk7XG4gICAgICAgICAgICBzcGF3blRpbWVyID0gYmFzZUludGVydmFsICogKDAuNzggKyBNYXRoLnJhbmRvbSgpICogMC40NSk7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHNwYXduVGltZXIgPSAwLjQ7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKG9yY2FzLmFjdGl2ZUxpdmluZ0NvdW50ID09PSAwKSB7XG4gICAgICAgIGlmICh3YXZlUGF1c2VUaW1lciA8PSAwKSB7XG4gICAgICAgICAgd2F2ZVBhdXNlVGltZXIgPSAxLjY1O1xuICAgICAgICAgIC8vIFNtYWxsIGdsYWNpZXIgcmVwYWlyIGJvbnVzIGV2ZXJ5IDMgd2F2ZXNcbiAgICAgICAgICBpZiAod2F2ZSAlIDMgPT09IDAgJiYgbGl2ZXMgPCBNQVhfTElWRVMpIHtcbiAgICAgICAgICAgIGxpdmVzKys7XG4gICAgICAgICAgICBodWQuc3Bhd25Qb3B1cCh7XG4gICAgICAgICAgICAgIHdvcmxkWDogMCxcbiAgICAgICAgICAgICAgd29ybGRZOiA1LjAsXG4gICAgICAgICAgICAgIHdvcmxkWjogNC41LFxuICAgICAgICAgICAgICB0ZXh0OiAnKzEgR0xBQ0lFUiEnLFxuICAgICAgICAgICAgICBraW5kOiAnY2hhaW4nLFxuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgfVxuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHdhdmVQYXVzZVRpbWVyIC09IGR0O1xuICAgICAgICAgIGlmICh3YXZlUGF1c2VUaW1lciA8PSAwKSB7XG4gICAgICAgICAgICBzdGFydFdhdmUod2F2ZSArIDEpO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFVwZGF0ZSBwZW5ndWluICYgYWltIHZpc3VhbHNcbiAgICBwZW5ndWluLmFpbUF0KGFpbVRhcmdldC54LCBhaW1UYXJnZXQueik7XG4gICAgY29uc3QgcmVhZHlSYXRpbyA9IDEgLSB0aHJvd0Nvb2xkb3duIC8gVEhST1dfQ09PTERPV047XG4gICAgcGVuZ3Vpbi51cGRhdGUoZHQsIGVsYXBzZWQsIHJlYWR5UmF0aW8pO1xuICAgIGlmIChzY3JlZW4gPT09ICdwbGF5aW5nJykge1xuICAgICAgcGVuZ3Vpbi5nZXRIYW5kV29ybGRQb3NpdGlvbihoYW5kUG9zKTtcbiAgICAgIGNvbnN0IGZ0ID0gZ3JlbmFkZXMuY29tcHV0ZUZsaWdodFRpbWUoaGFuZFBvcywgYWltVGFyZ2V0KTtcbiAgICAgIHdvcmxkLnVwZGF0ZUFpbVZpc3VhbHMoaGFuZFBvcywgYWltVGFyZ2V0LCBmdCwgR1JFTkFERV9HUkFWSVRZLCByZWFkeVJhdGlvKTtcbiAgICB9XG5cbiAgICAvLyBVcGRhdGUgZ3JlbmFkZXMgJiB0cmlnZ2VyIGNsdXN0ZXIgZGV0b25hdGlvbnNcbiAgICBjb25zdCBkZXRvbmF0aW9ucyA9IGdyZW5hZGVzLnVwZGF0ZShcbiAgICAgIGR0LFxuICAgICAgKHBvcywgcikgPT4gb3JjYXMuY2hlY2tEaXJlY3RIaXQocG9zLCByKSxcbiAgICAgICh4LCB5LCB6KSA9PiB2Znguc3Bhd25HcmVuYWRlVHJhaWwoeCwgeSwgeilcbiAgICApO1xuICAgIGZvciAoY29uc3QgZGV0IG9mIGRldG9uYXRpb25zKSB7XG4gICAgICBoYW5kbGVEZXRvbmF0aW9uKGRldC54LCBkZXQueSwgZGV0LnosIGRldC5pc0NsdXN0ZXIsIGRldC5yYWRpdXMsIGRldC5ibGFzdElkKTtcbiAgICB9XG5cbiAgICAvLyBVcGRhdGUgb3JjYXMgJiBjaGVjayBnbGFjaWVyIGJyZWFjaGVzXG4gICAgb3JjYXMudXBkYXRlKGR0LCBlbGFwc2VkLCAoYngsIGJ6KSA9PiB7XG4gICAgICBpZiAoc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcbiAgICAgIGxpdmVzID0gTWF0aC5tYXgoMCwgbGl2ZXMgLSAxKTtcbiAgICAgIGNvbWJvID0gMTtcbiAgICAgIGNvbWJvVGltZXIgPSAwO1xuICAgICAgc2hha2VJbnRlbnNpdHkgPSBNYXRoLm1heChzaGFrZUludGVuc2l0eSwgMC44NSk7XG4gICAgICB2Znguc3Bhd25TcGxhc2goYngsIDEuNCwgYnosIDE2KTtcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2JyZWFjaCcsIHsgdm9sdW1lOiAwLjkgfSk7XG4gICAgICBodWQuc3Bhd25Qb3B1cCh7XG4gICAgICAgIHdvcmxkWDogYngsXG4gICAgICAgIHdvcmxkWTogMy40LFxuICAgICAgICB3b3JsZFo6IGJ6LFxuICAgICAgICB0ZXh0OiAnR0xBQ0lFUiBISVQhJyxcbiAgICAgICAga2luZDogJ2JyZWFjaCcsXG4gICAgICB9KTtcbiAgICAgIGlmIChsaXZlcyA8PSAwKSB7XG4gICAgICAgIHRyaWdnZXJHYW1lT3ZlcigpO1xuICAgICAgfVxuICAgIH0pO1xuXG4gICAgdmZ4LnVwZGF0ZShkdCwgZWxhcHNlZCk7XG4gICAgd29ybGQudXBkYXRlKGR0LCBlbGFwc2VkLCBzaGFrZUludGVuc2l0eSwgZm92S2ljayk7XG4gICAgc3luY1N0YXRlU25hcHNob3QoKTtcbiAgfVxuXG4gIGNvbnN0IHN0YXRlU25hcHNob3Q6IEdhbWVTdGF0ZVNuYXBzaG90ID0ge1xuICAgIHNjcmVlbixcbiAgICBzY29yZSxcbiAgICBoaWdoU2NvcmUsXG4gICAgbGl2ZXMsXG4gICAgbWF4TGl2ZXM6IE1BWF9MSVZFUyxcbiAgICB3YXZlLFxuICAgIGNvbWJvLFxuICAgIG1heENvbWJvLFxuICAgIGNvbWJvVGltZXIsXG4gICAgYWN0aXZlT3JjYXM6IDAsXG4gICAgYWN0aXZlR3JlbmFkZXM6IDAsXG4gICAgb3JjYXNEZWZlYXRlZDogMCxcbiAgICBwbGF5ZXI6IHtcbiAgICAgIHg6IFBFTkdVSU5fUE9TLngsXG4gICAgICB5OiBQRU5HVUlOX1BPUy55LFxuICAgICAgejogUEVOR1VJTl9QT1MueixcbiAgICAgIGFpbVg6IGFpbVRhcmdldC54LFxuICAgICAgYWltWjogYWltVGFyZ2V0LnosXG4gICAgICBjb29sZG93bjogMCxcbiAgICB9LFxuICB9O1xuXG4gIGZ1bmN0aW9uIHN5bmNTdGF0ZVNuYXBzaG90KCkge1xuICAgIHN0YXRlU25hcHNob3Quc2NyZWVuID0gc2NyZWVuO1xuICAgIHN0YXRlU25hcHNob3Quc2NvcmUgPSBzY29yZTtcbiAgICBzdGF0ZVNuYXBzaG90LmhpZ2hTY29yZSA9IGhpZ2hTY29yZTtcbiAgICBzdGF0ZVNuYXBzaG90LmxpdmVzID0gbGl2ZXM7XG4gICAgc3RhdGVTbmFwc2hvdC53YXZlID0gd2F2ZTtcbiAgICBzdGF0ZVNuYXBzaG90LmNvbWJvID0gY29tYm87XG4gICAgc3RhdGVTbmFwc2hvdC5tYXhDb21ibyA9IG1heENvbWJvO1xuICAgIHN0YXRlU25hcHNob3QuY29tYm9UaW1lciA9IE51bWJlcihjb21ib1RpbWVyLnRvRml4ZWQoMikpO1xuICAgIHN0YXRlU25hcHNob3QuYWN0aXZlT3JjYXMgPSBvcmNhcy5hY3RpdmVMaXZpbmdDb3VudDtcbiAgICBzdGF0ZVNuYXBzaG90LmFjdGl2ZUdyZW5hZGVzID0gZ3JlbmFkZXMuYWN0aXZlQ291bnQ7XG4gICAgc3RhdGVTbmFwc2hvdC5vcmNhc0RlZmVhdGVkID0gb3JjYXNEZWZlYXRlZDtcbiAgICBzdGF0ZVNuYXBzaG90LnBsYXllci5haW1YID0gTnVtYmVyKGFpbVRhcmdldC54LnRvRml4ZWQoMikpO1xuICAgIHN0YXRlU25hcHNob3QucGxheWVyLmFpbVogPSBOdW1iZXIoYWltVGFyZ2V0LnoudG9GaXhlZCgyKSk7XG4gICAgc3RhdGVTbmFwc2hvdC5wbGF5ZXIuY29vbGRvd24gPSBOdW1iZXIodGhyb3dDb29sZG93bi50b0ZpeGVkKDIpKTtcbiAgfVxuXG4gIC8vIEV4cG9zZSBkZXRlcm1pbmlzdGljIGhhbmRsZSBmb3IgYXV0b21hdGVkIHBsYXl0ZXN0cyAmIGRlYnVnZ2luZ1xuICBjb25zdCBoYW5kbGU6IEdhbWVIYW5kbGUgPSB7XG4gICAgc3RhdGU6IHN0YXRlU25hcHNob3QsXG4gICAgc2ltKHNlY29uZHM6IG51bWJlcikge1xuICAgICAgY29uc3Qgc3RlcHMgPSBNYXRoLm1heCgxLCBNYXRoLnJvdW5kKHNlY29uZHMgLyAoMSAvIDYwKSkpO1xuICAgICAgY29uc3QgZml4ZWREdCA9IHNlY29uZHMgLyBzdGVwcztcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc3RlcHM7IGkrKykge1xuICAgICAgICBzdGVwU2ltdWxhdGlvbihNYXRoLm1pbigwLjA1LCBmaXhlZER0KSk7XG4gICAgICB9XG4gICAgICBodWQudXBkYXRlKDAuMDE2LCBzdGF0ZVNuYXBzaG90LCB3b3JsZC5jYW1lcmEpO1xuICAgIH0sXG4gICAgcGF1c2UoKSB7XG4gICAgICBwYXVzZWQgPSB0cnVlO1xuICAgIH0sXG4gICAgcmVzdW1lKCkge1xuICAgICAgcGF1c2VkID0gZmFsc2U7XG4gICAgfSxcbiAgICBzdGFydCgpIHtcbiAgICAgIHN0YXJ0UnVuKCk7XG4gICAgfSxcbiAgICByZXN0YXJ0KCkge1xuICAgICAgc3RhcnRSdW4oKTtcbiAgICB9LFxuICAgIHRocm93QXQoeDogbnVtYmVyLCB6OiBudW1iZXIpIHtcbiAgICAgIHJldHVybiB0cnlUaHJvdyh4LCB6KTtcbiAgICB9LFxuICAgIHNldEFpbSh4OiBudW1iZXIsIHo6IG51bWJlcikge1xuICAgICAgc2V0QWltKHgsIHopO1xuICAgIH0sXG4gICAgdHJpZ2dlckdhbWVPdmVyRm9yVGVzdCgpIHtcbiAgICAgIGxpdmVzID0gMDtcbiAgICAgIHRyaWdnZXJHYW1lT3ZlcigpO1xuICAgICAgc3luY1N0YXRlU25hcHNob3QoKTtcbiAgICAgIGh1ZC51cGRhdGUoMC4wMTYsIHN0YXRlU25hcHNob3QsIHdvcmxkLmNhbWVyYSk7XG4gICAgfSxcbiAgfTtcbiAgd2luZG93LmdhbWUgPSBoYW5kbGU7XG5cbiAgLy8gU2VlZCBhbmltYXRlZCB0aXRsZSBzY3JlZW4gJiB3YXJtIHVwIFdlYkdMMiBzaGFkZXJzIGJlaGluZCB0aGUgbG9hZGluZyBnYXRlXG4gIHNlZWRUaXRsZVNjZW5lKCk7XG4gIHN0ZXBTaW11bGF0aW9uKDAuMDE2KTtcbiAgYXdhaXQgZG9jdW1lbnQuZm9udHMucmVhZHkuY2F0Y2goKCkgPT4ge30pO1xuICBhd2FpdCB3YXJtdXBTaGFkZXJzKHtcbiAgICByZW5kZXJlcjogd29ybGQucmVuZGVyZXIsXG4gICAgc2NlbmU6IHdvcmxkLnNjZW5lLFxuICAgIGNhbWVyYTogd29ybGQuY2FtZXJhLFxuICAgIGNvbXBvc2VyOiB3b3JsZC5jb21wb3NlcixcbiAgfSk7XG4gIGh1ZC5zZXRSZWFkeSgpO1xuXG4gIC8vIE1haW4gcmVuZGVyIGxvb3AgdXNpbmcgVEhSRUUuVGltZXJcbiAgY29uc3QgdGltZXIgPSBuZXcgVEhSRUUuVGltZXIoKTtcbiAgZnVuY3Rpb24gYW5pbWF0ZShub3c/OiBudW1iZXIpIHtcbiAgICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoYW5pbWF0ZSk7XG4gICAgdGltZXIudXBkYXRlKG5vdyk7XG4gICAgY29uc3QgZHQgPSBNYXRoLm1pbigwLjA1LCB0aW1lci5nZXREZWx0YSgpKTtcbiAgICBpZiAoIXBhdXNlZCkge1xuICAgICAgc3RlcFNpbXVsYXRpb24oZHQpO1xuICAgICAgaHVkLnVwZGF0ZShkdCwgc3RhdGVTbmFwc2hvdCwgd29ybGQuY2FtZXJhKTtcbiAgICB9XG4gICAgd29ybGQuY29tcG9zZXIucmVuZGVyKCk7XG4gIH1cbiAgcmVxdWVzdEFuaW1hdGlvbkZyYW1lKGFuaW1hdGUpO1xufVxuXG52b2lkIGJvb3QoKTtcbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgUGxhdGZvcm0gc3RvcmFnZSwgYXV0by1zYXZlLCBhbmQgdG91Y2gtZ2FtZXBhZCBoZWxwZXJzIGZvclxuICogUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogV3JhcHMgYHdpbmRvdy5waWxsb3dmb3J0Py5zdG9yYWdlYCAod2l0aCBhIHNhZmUgYGxvY2FsU3RvcmFnZWAgZmFsbGJhY2sgZm9yXG4gKiBsb2NhbCBwbGF5dGVzdHMgYW5kIHN0YW5kYWxvbmUgcHJldmlld3MpIGFuZCBgd2luZG93LnBpbGxvd2ZvcnQ/LmdhbWVwYWRgXG4gKiBzbyBnYW1lcyBkbyBub3QgbmVlZCB0byByZS1pbXBsZW1lbnQgcGVyc2lzdGVuY2UgcGx1bWJpbmcgb3IgcmVhZCBTREsgYC5kLnRzYFxuICogZmlsZXMgb24gZXZlcnkgYnVpbGQuXG4gKi9cblxuLyoqIEEgdG91Y2gtZ2FtZXBhZCBidXR0b24gc3BlYyBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IHR5cGUgR2FtZXBhZEJ1dHRvbiA9IHRydWUgfCBzdHJpbmcgfCB7bGFiZWw6IHN0cmluZzsga2V5OiBzdHJpbmd9O1xuXG4vKiogVG91Y2gtZ2FtZXBhZCBjb250cm9sIGxheW91dCBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBHYW1lcGFkQ29udHJvbHMge1xuICBkcGFkPzogdHJ1ZSB8ICdhcnJvd3MnIHwgJ3dhc2QnO1xuICBhPzogR2FtZXBhZEJ1dHRvbjtcbiAgYj86IEdhbWVwYWRCdXR0b247XG4gIHg/OiBHYW1lcGFkQnV0dG9uO1xuICB5PzogR2FtZXBhZEJ1dHRvbjtcbiAgbG9vaz86IChkeDogbnVtYmVyLCBkeTogbnVtYmVyKSA9PiB2b2lkO1xuICB6b29tPzogdHJ1ZTtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHJlZ2lzdGVyQXV0b1NhdmUoKSwgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvc3RvcmFnZS5kLnRzYC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXV0b1NhdmVPcHRpb25zIHtcbiAgLyoqIFBlcmlvZGljIHNhdmUgaW50ZXJ2YWwgaW4gbXMgKGRlZmF1bHQgMTAwMDAsIG1pbiAxMDAwOyAwIGRpc2FibGVzKS4gKi9cbiAgaW50ZXJ2YWxNcz86IG51bWJlcjtcbiAgLyoqIFdoZW4gc2V0LCBwZXJzaXN0cyB0aGUgY2FsbGJhY2sncyByZXR1cm4gdmFsdWUgdW5kZXIgdGhpcyBzaW5nbGUga2V5LiAqL1xuICBrZXk/OiBzdHJpbmc7XG59XG5cbi8qKiBDYWxsYmFjayBwYXNzZWQgdG8gcmVnaXN0ZXJBdXRvU2F2ZSgpLiAqL1xuZXhwb3J0IHR5cGUgQXV0b1NhdmVDYWxsYmFjayA9IChcbiAgcmVhc29uOiBzdHJpbmcsXG4pID0+XG4gIHwgUmVjb3JkPHN0cmluZywgdW5rbm93bj5cbiAgfCB1bmtub3duXG4gIHwgdm9pZFxuICB8IFByb21pc2U8UmVjb3JkPHN0cmluZywgdW5rbm93bj4gfCB1bmtub3duIHwgdm9pZD47XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0U3RvcmFnZSB7XG4gIGdldDxUID0gdW5rbm93bj4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZT86IFQpOiBQcm9taXNlPFQgfCBudWxsPjtcbiAgc2V0PFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD47XG4gIGRlbGV0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD47XG4gIG9uQXV0b1NhdmUoY2FsbGJhY2s6IEF1dG9TYXZlQ2FsbGJhY2ssIG9wdGlvbnM/OiBBdXRvU2F2ZU9wdGlvbnMpOiAoKSA9PiB2b2lkO1xufVxuXG5pbnRlcmZhY2UgUGlsbG93Zm9ydEdsb2JhbCB7XG4gIHN0b3JhZ2U/OiBQaWxsb3dmb3J0U3RvcmFnZTtcbiAgZ2FtZXBhZD86IHtcbiAgICBzZXRDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQ7XG4gIH07XG59XG5cbi8qKlxuICogTWF4IHRpbWUgKG1zKSB0byB3YWl0IGZvciB0aGUgcGFyZW50LWZyYW1lIHN0b3JhZ2UgYnJpZGdlIGJlZm9yZSBmYWxsaW5nIGJhY2tcbiAqIHRvIGBsb2NhbFN0b3JhZ2VgLiBQcmV2ZW50cyAxNXMgZnJlZXplcyB3aGVuIGEgZ2FtZSBpcyBlbWJlZGRlZCBpbiBhbiBpZnJhbWVcbiAqIHdpdGhvdXQgUGlsbG93Zm9ydCdzIHN0b3JhZ2UgaG9zdCAoZS5nLiBaaXBsaW5lIFN4UyBvciBDcm93ZFBpeCkuXG4gKi9cbmNvbnN0IEhPU1RfU1RPUkFHRV9USU1FT1VUX01TID0gMjAwMDtcblxuLyoqIFN0b3JhZ2UgaW5zdGFuY2VzIHRoYXQgdGltZWQgb3V0IHdpdGggbm8gaG9zdCByZXNwb25kZXIgKGNpcmN1aXQgYnJlYWtlcikuICovXG5jb25zdCB0aW1lZE91dFN0b3JhZ2VzID0gbmV3IFdlYWtTZXQ8UGlsbG93Zm9ydFN0b3JhZ2U+KCk7XG5cbmZ1bmN0aW9uIGdldFBpbGxvd2ZvcnQoKTogUGlsbG93Zm9ydEdsb2JhbCB8IHVuZGVmaW5lZCB7XG4gIHJldHVybiAoZ2xvYmFsVGhpcyBhcyB7cGlsbG93Zm9ydD86IFBpbGxvd2ZvcnRHbG9iYWx9KS5waWxsb3dmb3J0O1xufVxuXG5mdW5jdGlvbiBjYWxsSG9zdFN0b3JhZ2U8VD4oXG4gIHN0b3JhZ2U6IFBpbGxvd2ZvcnRTdG9yYWdlLFxuICBmbjogKCkgPT4gUHJvbWlzZTxUPixcbik6IFByb21pc2U8VD4ge1xuICBpZiAodGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gUHJvbWlzZS5yZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICB9XG4gIHJldHVybiBuZXcgUHJvbWlzZTxUPigocmVzb2x2ZSwgcmVqZWN0KSA9PiB7XG4gICAgbGV0IHNldHRsZWQgPSBmYWxzZTtcbiAgICBjb25zdCB0aW1lciA9IHNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgaWYgKHNldHRsZWQpIHJldHVybjtcbiAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgdGltZWRPdXRTdG9yYWdlcy5hZGQoc3RvcmFnZSk7XG4gICAgICBjb25zb2xlLndhcm4oXG4gICAgICAgICdbd2ViLWtpdF0gaG9zdCBzdG9yYWdlIHRpbWVkIG91dDsgZmFsbGluZyBiYWNrIHRvIGxvY2FsU3RvcmFnZSBmb3IgdGhpcyBzZXNzaW9uLicsXG4gICAgICApO1xuICAgICAgcmVqZWN0KG5ldyBFcnJvcignSG9zdCBzdG9yYWdlIHRpbWVkIG91dCcpKTtcbiAgICB9LCBIT1NUX1NUT1JBR0VfVElNRU9VVF9NUyk7XG5cbiAgICBQcm9taXNlLnJlc29sdmUoKVxuICAgICAgLnRoZW4oZm4pXG4gICAgICAudGhlbihcbiAgICAgICAgKHZhbHVlKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVzb2x2ZSh2YWx1ZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgICAoZXJyKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVqZWN0KGVycik7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgKTtcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlYWRMb2NhbFN0b3JhZ2U8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFQge1xuICB0cnkge1xuICAgIGNvbnN0IHJhdyA9IGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5nZXRJdGVtKGtleSk7XG4gICAgaWYgKHJhdyA9PT0gbnVsbCB8fCByYXcgPT09IHVuZGVmaW5lZCkgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgICByZXR1cm4gSlNPTi5wYXJzZShyYXcpIGFzIFQ7XG4gIH0gY2F0Y2gge1xuICAgIHJldHVybiBkZWZhdWx0VmFsdWU7XG4gIH1cbn1cblxuZnVuY3Rpb24gd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5OiBzdHJpbmcsIHZhbHVlOiB1bmtub3duKTogdm9pZCB7XG4gIHRyeSB7XG4gICAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQpIHtcbiAgICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IHNlcmlhbGl6ZWQgPSBKU09OLnN0cmluZ2lmeSh2YWx1ZSk7XG4gICAgaWYgKHNlcmlhbGl6ZWQgIT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnNldEl0ZW0oa2V5LCBzZXJpYWxpemVkKTtcbiAgICB9XG4gIH0gY2F0Y2gge1xuICAgIC8vIE9wYXF1ZSBibG9iOiBpZnJhbWVzIGFuZCBxdW90YSBlcnJvcnMgdGhyb3c7IGlnbm9yZSBzYWZlbHkuXG4gIH1cbn1cblxuLyoqXG4gKiBSZWFkcyBwZXJzaXN0ZWQgSlNPTiBmb3IgYGtleWAsIGZhbGxpbmcgYmFjayB0byBgbG9jYWxTdG9yYWdlYCBhbmQgdGhlblxuICogYGRlZmF1bHRWYWx1ZWAgd2hlbiBtaXNzaW5nIG9yIHVucmVhZGFibGUuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBsb2FkU3RhdGU8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZ2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IHZhbHVlID0gYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+XG4gICAgICAgIHN0b3JhZ2UuZ2V0PFQ+KGtleSwgZGVmYXVsdFZhbHVlKSxcbiAgICAgICk7XG4gICAgICByZXR1cm4gdmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCA/IGRlZmF1bHRWYWx1ZSA6IHZhbHVlO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgcmV0dXJuIHJlYWRMb2NhbFN0b3JhZ2Uoa2V5LCBkZWZhdWx0VmFsdWUpO1xufVxuXG4vKipcbiAqIFBlcnNpc3RzIEpTT04tc2VyaWFsaXphYmxlIGB2YWx1ZWAgdW5kZXIgYGtleWAgdmlhIHBsYXRmb3JtIHN0b3JhZ2UsIGZhbGxpbmdcbiAqIGJhY2sgdG8gYGxvY2FsU3RvcmFnZWAuIE5ldmVyIHRocm93cyBvbiBzdG9yYWdlIHVuYXZhaWxhYmlsaXR5LlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gc2F2ZVN0YXRlPFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uc2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIHJldHVybiBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5zZXQoa2V5LCB2YWx1ZSkpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5LCB2YWx1ZSk7XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuLyoqIERlbGV0ZXMgYGtleWAgZnJvbSBwbGF0Zm9ybSBzdG9yYWdlIChvciBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjaykuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gZGVsZXRlU3RhdGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LmRlbGV0ZSkge1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5kZWxldGUoa2V5KSk7XG4gICAgICByZXR1cm47XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB0cnkge1xuICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gIH0gY2F0Y2gge1xuICAgIC8vIElnbm9yZSBpbiBvcGFxdWUgaWZyYW1lcy5cbiAgfVxufVxuXG5mdW5jdGlvbiBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiB2b2lkIHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIHdyaXRlTG9jYWxTdG9yYWdlKG9wdGlvbnMua2V5LCBkYXRhKTtcbiAgfSBlbHNlIGlmICh0eXBlb2YgZGF0YSA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoZGF0YSkpIHtcbiAgICBmb3IgKGNvbnN0IFtrLCB2XSBvZiBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KSkge1xuICAgICAgaWYgKHYgIT09IHVuZGVmaW5lZCkgd3JpdGVMb2NhbFN0b3JhZ2Uoaywgdik7XG4gICAgfVxuICB9XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChcbiAgZGF0YTogdW5rbm93bixcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGlmIChkYXRhID09PSB1bmRlZmluZWQgfHwgZGF0YSA9PT0gbnVsbCkgcmV0dXJuO1xuICBpZiAob3B0aW9ucy5rZXkpIHtcbiAgICBhd2FpdCBzYXZlU3RhdGUob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGF3YWl0IFByb21pc2UuYWxsKFxuICAgICAgT2JqZWN0LmVudHJpZXMoZGF0YSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPilcbiAgICAgICAgLmZpbHRlcigoWywgdl0pID0+IHYgIT09IHVuZGVmaW5lZClcbiAgICAgICAgLm1hcCgoW2ssIHZdKSA9PiBzYXZlU3RhdGUoaywgdikpLFxuICAgICk7XG4gIH1cbn1cblxuLyoqXG4gKiBSZWdpc3RlcnMgYW4gYXV0by1zYXZlIGNhbGxiYWNrIHVzaW5nIGBwaWxsb3dmb3J0LnN0b3JhZ2Uub25BdXRvU2F2ZWAgd2hlblxuICogYXZhaWxhYmxlLCBvciBmYWxscyBiYWNrIHRvIGB2aXNpYmlsaXR5Y2hhbmdlYCwgYHBhZ2VoaWRlYCwgYW5kIGEgcGVyaW9kaWNcbiAqIHRpbWVyIHdyaXRpbmcgdGhyb3VnaCBgc2F2ZVN0YXRlYC4gUmV0dXJucyBgdW5zdWJzY3JpYmUoKWAuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlckF1dG9TYXZlKFxuICBjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjayxcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zID0ge30sXG4pOiAoKSA9PiB2b2lkIHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/Lm9uQXV0b1NhdmUgJiYgIXRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgcmV0dXJuIHN0b3JhZ2Uub25BdXRvU2F2ZShhc3luYyAocmVhc29uKSA9PiB7XG4gICAgICBjb25zdCBkYXRhID0gYXdhaXQgY2FsbGJhY2socmVhc29uKTtcbiAgICAgIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgICAgIHJldHVybiB1bmRlZmluZWQ7XG4gICAgICB9XG4gICAgICAvLyBNaXJyb3IgdG8gbG9jYWxTdG9yYWdlIChjYXVnaHQgbm8tb3AgaW4gcmVhbCBQaWxsb3dmb3J0IGdhbWUgaWZyYW1lcylcbiAgICAgIC8vIHNvIGhvc3RsZXNzIGlmcmFtZXMgc3RpbGwgcGVyc2lzdCBpZiBubyBlYXJsaWVyIHJlYWQgdGltZWQgb3V0LCB3aGlsZVxuICAgICAgLy8gcmV0dXJuaW5nIGBkYXRhYCBwcmVzZXJ2ZXMgc3RvcmFnZS5qcydzIHNldEJhdGNoICsgZmx1c2hJbW1lZGlhdGUuXG4gICAgICBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKGRhdGEsIG9wdGlvbnMpO1xuICAgICAgcmV0dXJuIGRhdGE7XG4gICAgfSwgb3B0aW9ucyk7XG4gIH1cblxuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgY29uc3QgcnVuID0gYXN5bmMgKHJlYXNvbjogc3RyaW5nKSA9PiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgYXdhaXQgcGVyc2lzdEF1dG9TYXZlUmVzdWx0KGRhdGEsIG9wdGlvbnMpO1xuICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICBjb25zb2xlLmVycm9yKCdbd2ViLWtpdF0gYXV0by1zYXZlOicsIGVycm9yKTtcbiAgICB9XG4gIH07XG5cbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIGNvbnN0IGxpc3RlbmVyT3B0cyA9IHtzaWduYWw6IGFib3J0LnNpZ25hbH07XG4gIGNvbnN0IGRvYyA9IChnbG9iYWxUaGlzIGFzIHtkb2N1bWVudD86IERvY3VtZW50fSkuZG9jdW1lbnQ7XG4gIGNvbnN0IHdpbiA9IChnbG9iYWxUaGlzIGFzIHt3aW5kb3c/OiBXaW5kb3d9KS53aW5kb3c7XG4gIGRvYz8uYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAndmlzaWJpbGl0eWNoYW5nZScsXG4gICAgKCkgPT4ge1xuICAgICAgaWYgKGRvYz8udmlzaWJpbGl0eVN0YXRlID09PSAnaGlkZGVuJykgdm9pZCBydW4oJ3Zpc2liaWxpdHljaGFuZ2UnKTtcbiAgICB9LFxuICAgIGxpc3RlbmVyT3B0cyxcbiAgKTtcbiAgd2luPy5hZGRFdmVudExpc3RlbmVyKCdwYWdlaGlkZScsICgpID0+IHZvaWQgcnVuKCdwYWdlaGlkZScpLCBsaXN0ZW5lck9wdHMpO1xuXG4gIGNvbnN0IHJhd0ludGVydmFsID0gb3B0aW9ucy5pbnRlcnZhbE1zID8/IDEwMDAwO1xuICBsZXQgdGltZXI6IFJldHVyblR5cGU8dHlwZW9mIHNldEludGVydmFsPiB8IG51bGwgPSBudWxsO1xuICBpZiAoTnVtYmVyLmlzRmluaXRlKHJhd0ludGVydmFsKSAmJiByYXdJbnRlcnZhbCA+IDApIHtcbiAgICBjb25zdCBjbGFtcGVkTXMgPSBNYXRoLm1heCgxMDAwLCByYXdJbnRlcnZhbCk7XG4gICAgdGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB2b2lkIHJ1bignaW50ZXJ2YWwnKSwgY2xhbXBlZE1zKTtcbiAgfVxuXG4gIHJldHVybiAoKSA9PiB7XG4gICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgIGFib3J0LmFib3J0KCk7XG4gICAgaWYgKHRpbWVyICE9PSBudWxsKSBjbGVhckludGVydmFsKHRpbWVyKTtcbiAgfTtcbn1cblxuLyoqXG4gKiBTaG93cyBvciB1cGRhdGVzIHRvdWNoIGNvbnRyb2xzIG9uIHBob25lcywgb3IgaGlkZXMgdGhlbSB3aGVuIGBudWxsYC5cbiAqIFNhZmUgbm8tb3Agd2hlbiB0aGUgdG91Y2gtZ2FtZXBhZCBzY3JpcHQgaXMgbm90IGxvYWRlZC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNldFRvdWNoQ29udHJvbHMoY29udHJvbHM6IEdhbWVwYWRDb250cm9scyB8IG51bGwpOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICAoXG4gICAgICBnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH1cbiAgICApLnBpbGxvd2ZvcnQ/LmdhbWVwYWQ/LnNldENvbnRyb2xzKGNvbnRyb2xzKTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGlmIHRvdWNoLWdhbWVwYWQgaG9zdCBzY3JpcHQgaXMgdW5hdmFpbGFibGUuXG4gIH1cbn1cbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgRW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBwbHVtYmluZyBmb3IgUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogSGFuZGxlcyBmaXJzdC1nZXN0dXJlIEF1ZGlvQ29udGV4dCB1bmxvY2ssIGlmcmFtZS1zYWZlIGBmZXRjaChzdHJpbmcpYCBhdWRpb1xuICogbG9hZGluZywgbG9vcGluZyBCR00gd2l0aCBjcm9zc2ZhZGUvc3RvcCwgcmF0ZS1saW1pdGVkIG9uZS1zaG90IFNGWCwgdm9sdW1lXG4gKiBidXNlcywgYW5kIG9wdGlvbmFsIG11dGUgcGVyc2lzdGVuY2UuIENvbnRhaW5zIG5vIHByZXNldCBzb3VuZHM7IGV4cG9zZXNcbiAqIGBjb250ZXh0YCBhbmQgYHNmeEdhaW5gL2BiZ21HYWluYCBzbyBnYW1lcyB3aXRoIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzIGNhblxuICogY29ubmVjdCBpbnRvIHRoZSBzYW1lIHVubG9ja2VkLCBtdXRlLWF3YXJlIGJ1cy5cbiAqL1xuXG5pbXBvcnQge2xvYWRTdGF0ZSwgc2F2ZVN0YXRlfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L3BsYXRmb3JtJztcblxuLyoqIE9wdGlvbnMgZm9yIGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvT3B0aW9ucyB7XG4gIC8qKiBJbml0aWFsIEJHTSBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC41LiAqL1xuICBiZ21Wb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIFNGWCBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC44LiAqL1xuICBzZnhWb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIG11dGUgc3RhdGUgKG92ZXJyaWRkZW4gaWYgYG11dGVTdG9yYWdlS2V5YCBoYXMgYSBzYXZlZCB2YWx1ZSkuICovXG4gIG11dGVkPzogYm9vbGVhbjtcbiAgLyoqIFdoZW4gc2V0LCBsb2FkcyBhbmQgcGVyc2lzdHMgdGhlIG11dGUgYm9vbGVhbiB1bmRlciB0aGlzIHN0b3JhZ2Uga2V5LiAqL1xuICBtdXRlU3RvcmFnZUtleT86IHN0cmluZztcbiAgLyoqIERlZmF1bHQgbWluaW11bSBtcyBiZXR3ZWVuIGlkZW50aWNhbCBTRlggcGxheXMuIERlZmF1bHQgNDAuICovXG4gIGRlZmF1bHRTZnhNaW5HYXBNcz86IG51bWJlcjtcbiAgLyoqIFRlc3QgaG9vayBmb3Igc3VwcGx5aW5nIGEgZmFrZSBBdWRpb0NvbnRleHQuICovXG4gIGNyZWF0ZUNvbnRleHQ/OiAoKSA9PiBBdWRpb0NvbnRleHQ7XG4gIC8qKiBUZXN0IGhvb2sgZm9yIHRoZSBtb25vdG9uaWMgY2xvY2sgKG1zKS4gRGVmYXVsdHMgdG8gYHBlcmZvcm1hbmNlLm5vd2AuICovXG4gIG5vdz86ICgpID0+IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlCZ20oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQmdtUGxheU9wdGlvbnMge1xuICBsb29wPzogYm9vbGVhbjtcbiAgLyoqIFBlci10cmFjayBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIE9wdGlvbmFsIGZhZGUtaW4vb3V0IGR1cmF0aW9uIGluIG1zLiBEZWZhdWx0IDAuICovXG4gIGZhZGVNcz86IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlTZngoKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgU2Z4UGxheU9wdGlvbnMge1xuICAvKiogUGVyLXBsYXkgZ2FpbiBtdWx0aXBsaWVyIGluIFswLCAxXS4gRGVmYXVsdCAxLiAqL1xuICB2b2x1bWU/OiBudW1iZXI7XG4gIC8qKiBCYXNlIHBsYXliYWNrIHJhdGUuIERlZmF1bHQgMS4gKi9cbiAgcmF0ZT86IG51bWJlcjtcbiAgLyoqIFJhbmRvbSBcdTAwQjEgcGxheWJhY2sgcmF0ZSBzcHJlYWQgKGUuZy4gMC4wOCBcdTIxOTIgW3JhdGUtMC4wOCwgcmF0ZSswLjA4XSkuICovXG4gIGppdHRlcj86IG51bWJlcjtcbiAgLyoqIE1pbmltdW0gbXMgYmV0d2VlbiBwbGF5cyBvZiB0aGUgc2FtZSBrZXkuIERlZmF1bHRzIHRvIGBkZWZhdWx0U2Z4TWluR2FwTXNgLiAqL1xuICBtaW5HYXBNcz86IG51bWJlcjtcbn1cblxuLyoqIEhhbmRsZSByZXR1cm5lZCBieSBjcmVhdGVBdWRpbygpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdWRpb01hbmFnZXIge1xuICAvKiogVW5sb2NrZWQgQXVkaW9Db250ZXh0IChudWxsIGJlZm9yZSBmaXJzdCB1bmxvY2sgb3Igd2hlbiB1bnN1cHBvcnRlZCkuICovXG4gIHJlYWRvbmx5IGNvbnRleHQ6IEF1ZGlvQ29udGV4dCB8IG51bGw7XG4gIC8qKiBCR00gZ2FpbiBidXMgZm9yIGN1c3RvbSByb3V0aW5nLiAqL1xuICByZWFkb25seSBiZ21HYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBTRlggZ2FpbiBidXMgZm9yIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzLiAqL1xuICByZWFkb25seSBzZnhHYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBMYXppbHkgY3JlYXRlcyBhbmQgcmVzdW1lcyB0aGUgQXVkaW9Db250ZXh0OyBzYWZlIHRvIGNhbGwgcmVwZWF0ZWRseS4gKi9cbiAgdW5sb2NrKCk6IFByb21pc2U8dm9pZD47XG4gIC8qKiBQcmVsb2FkcyBuYW1lZCBhdWRpbyBVUkxzIGluIHBhcmFsbGVsOyBuZXZlciByZWplY3RzIG9uIG1pc3NpbmcgZmlsZXMuICovXG4gIGxvYWQoXG4gICAgdHJhY2tzOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmcgfCBVUkw+LFxuICApOiBQcm9taXNlPHtsb2FkZWQ6IHN0cmluZ1tdOyBmYWlsZWQ6IHN0cmluZ1tdfT47XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGxvb3BpbmcgQkdNLiAqL1xuICBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBCZ21QbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhY3RpdmUgQkdNICh3aXRoIG9wdGlvbmFsIGZhZGUtb3V0IGluIG1zKS4gKi9cbiAgc3RvcEJnbShmYWRlTXM/OiBudW1iZXIpOiB2b2lkO1xuICAvKiogUGxheXMgYSBwcmVsb2FkZWQga2V5IG9yIFVSTCBhcyBhIG9uZS1zaG90IFNGWC4gKi9cbiAgcGxheVNmeChrZXlPclVybDogc3RyaW5nLCBvcHRpb25zPzogU2Z4UGxheU9wdGlvbnMpOiB2b2lkO1xuICBzZXRNdXRlZChtdXRlZDogYm9vbGVhbik6IHZvaWQ7XG4gIHRvZ2dsZU11dGUoKTogYm9vbGVhbjtcbiAgaXNNdXRlZCgpOiBib29sZWFuO1xuICBzZXRCZ21Wb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICBzZXRTZnhWb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICAvKiogU3RvcHMgYXVkaW8sIHJlbW92ZXMgZ2VzdHVyZSBsaXN0ZW5lcnMsIGFuZCBjbG9zZXMgdGhlIEF1ZGlvQ29udGV4dC4gKi9cbiAgZGlzcG9zZSgpOiB2b2lkO1xufVxuXG5mdW5jdGlvbiBjbGFtcDAxKHY6IG51bWJlcik6IG51bWJlciB7XG4gIHJldHVybiBOdW1iZXIuaXNGaW5pdGUodikgPyBNYXRoLm1pbigxLCBNYXRoLm1heCgwLCB2KSkgOiAwO1xufVxuXG5hc3luYyBmdW5jdGlvbiByZWFkU2F2ZWRNdXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTxib29sZWFuIHwgbnVsbD4ge1xuICBjb25zdCB2YWwgPSBhd2FpdCBsb2FkU3RhdGU8Ym9vbGVhbiB8IG51bGw+KGtleSwgbnVsbCk7XG4gIHJldHVybiB0eXBlb2YgdmFsID09PSAnYm9vbGVhbicgPyB2YWwgOiBudWxsO1xufVxuXG5mdW5jdGlvbiB3cml0ZVNhdmVkTXV0ZShrZXk6IHN0cmluZywgbXV0ZWQ6IGJvb2xlYW4pOiB2b2lkIHtcbiAgdm9pZCBzYXZlU3RhdGUoa2V5LCBtdXRlZCk7XG59XG5cbi8qKiBDcmVhdGVzIGFuIGVuZ2luZS1hZ25vc3RpYyBXZWIgQXVkaW8gbWFuYWdlciB3aXRoIGF1dG9tYXRpYyBnZXN0dXJlIHVubG9jay4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBdWRpbyhvcHRpb25zOiBBdWRpb09wdGlvbnMgPSB7fSk6IEF1ZGlvTWFuYWdlciB7XG4gIGxldCBiZ21Wb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuYmdtVm9sdW1lID8/IDAuNSk7XG4gIGxldCBzZnhWb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuc2Z4Vm9sdW1lID8/IDAuOCk7XG4gIGxldCBtdXRlZCA9IEJvb2xlYW4ob3B0aW9ucy5tdXRlZCA/PyBmYWxzZSk7XG4gIGNvbnN0IG11dGVTdG9yYWdlS2V5ID0gb3B0aW9ucy5tdXRlU3RvcmFnZUtleTtcbiAgY29uc3QgZGVmYXVsdFNmeE1pbkdhcE1zID0gTWF0aC5tYXgoMCwgb3B0aW9ucy5kZWZhdWx0U2Z4TWluR2FwTXMgPz8gNDApO1xuICBjb25zdCBub3cgPSBvcHRpb25zLm5vdyA/PyAoKCkgPT4gcGVyZm9ybWFuY2Uubm93KCkpO1xuXG4gIGxldCBjdHg6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xuICBsZXQgbWFzdGVyR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBzZnhHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgbGV0IG11dGVFeHBsaWNpdGx5U2V0ID0gZmFsc2U7XG5cbiAgY29uc3QgcmF3Qnl0ZXMgPSBuZXcgTWFwPHN0cmluZywgQXJyYXlCdWZmZXI+KCk7XG4gIGNvbnN0IGRlY29kZWQgPSBuZXcgTWFwPHN0cmluZywgQXVkaW9CdWZmZXI+KCk7XG4gIGNvbnN0IHBlbmRpbmdMb2FkcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPHZvaWQ+PigpO1xuICBjb25zdCByZWdpc3RlcmVkS2V5cyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBjb25zdCBwZW5kaW5nRGVjb2RlcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4+KCk7XG4gIGNvbnN0IGxhc3RTZnhBdCA9IG5ldyBNYXA8c3RyaW5nLCBudW1iZXI+KCk7XG5cbiAgbGV0IGN1cnJlbnRCZ206IHtcbiAgICBrZXk6IHN0cmluZztcbiAgICBzb3VyY2U6IEF1ZGlvQnVmZmVyU291cmNlTm9kZTtcbiAgICBnYWluOiBHYWluTm9kZTtcbiAgfSB8IG51bGwgPSBudWxsO1xuICBsZXQgcGVuZGluZ0JnbToge2tleTogc3RyaW5nOyBvcHRzOiBCZ21QbGF5T3B0aW9uc30gfCBudWxsID0gbnVsbDtcbiAgbGV0IGxvYWRpbmdCZ21LZXk6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2VuZXJhdGlvbiA9IDA7XG5cbiAgaWYgKG11dGVTdG9yYWdlS2V5KSB7XG4gICAgdm9pZCByZWFkU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5KS50aGVuKChzYXZlZCkgPT4ge1xuICAgICAgaWYgKCFkaXNwb3NlZCAmJiAhbXV0ZUV4cGxpY2l0bHlTZXQgJiYgc2F2ZWQgIT09IG51bGwpIHtcbiAgICAgICAgbXV0ZWQgPSBzYXZlZDtcbiAgICAgICAgc3luY0dhaW5zKCk7XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBzeW5jR2FpbnMoKTogdm9pZCB7XG4gICAgaWYgKG1hc3RlckdhaW4pIG1hc3RlckdhaW4uZ2Fpbi52YWx1ZSA9IG11dGVkID8gMCA6IDE7XG4gICAgaWYgKGJnbUdhaW4pIGJnbUdhaW4uZ2Fpbi52YWx1ZSA9IGJnbVZvbHVtZTtcbiAgICBpZiAoc2Z4R2Fpbikgc2Z4R2Fpbi5nYWluLnZhbHVlID0gc2Z4Vm9sdW1lO1xuICB9XG5cbiAgZnVuY3Rpb24gZW5zdXJlQ29udGV4dCgpOiBBdWRpb0NvbnRleHQgfCBudWxsIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgIGlmIChjdHgpIHJldHVybiBjdHg7XG4gICAgY29uc3QgY3RvciA9XG4gICAgICBvcHRpb25zLmNyZWF0ZUNvbnRleHQgPz9cbiAgICAgICgoKSA9PiB7XG4gICAgICAgIGNvbnN0IEF1ZGlvQ3R4ID1cbiAgICAgICAgICBnbG9iYWxUaGlzLkF1ZGlvQ29udGV4dCA/P1xuICAgICAgICAgIChnbG9iYWxUaGlzIGFzIHt3ZWJraXRBdWRpb0NvbnRleHQ/OiB0eXBlb2YgQXVkaW9Db250ZXh0fSlcbiAgICAgICAgICAgIC53ZWJraXRBdWRpb0NvbnRleHQ7XG4gICAgICAgIGlmICghQXVkaW9DdHgpIHRocm93IG5ldyBFcnJvcignQXVkaW9Db250ZXh0IHVuYXZhaWxhYmxlJyk7XG4gICAgICAgIHJldHVybiBuZXcgQXVkaW9DdHgoKTtcbiAgICAgIH0pO1xuICAgIHRyeSB7XG4gICAgICBjdHggPSBjdG9yKCk7XG4gICAgICBtYXN0ZXJHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgc2Z4R2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBiZ21HYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBzZnhHYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBtYXN0ZXJHYWluLmNvbm5lY3QoY3R4LmRlc3RpbmF0aW9uKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgcmV0dXJuIGN0eDtcbiAgICB9IGNhdGNoIHtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiBmZXRjaEJ5dGVzKHVybDogc3RyaW5nIHwgVVJMKTogUHJvbWlzZTxBcnJheUJ1ZmZlciB8IG51bGw+IHtcbiAgICB0cnkge1xuICAgICAgLy8gUGxhaW4gc3RyaW5nIGZldGNoKCkgd29ya3MgaW5zaWRlIHRoZSBibG9iOiBwcmV2aWV3IGlmcmFtZSBicmlkZ2UuXG4gICAgICBjb25zdCByZXMgPSBhd2FpdCBmZXRjaChTdHJpbmcodXJsKSk7XG4gICAgICBpZiAoIXJlcy5vaykgcmV0dXJuIG51bGw7XG4gICAgICByZXR1cm4gYXdhaXQgcmVzLmFycmF5QnVmZmVyKCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiByZXNvbHZlQnVmZmVyKGtleU9yVXJsOiBzdHJpbmcpOiBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgY2FjaGVkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChjYWNoZWQpIHJldHVybiBjYWNoZWQ7XG4gICAgY29uc3QgaW5mbGlnaHQgPSBwZW5kaW5nRGVjb2Rlcy5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChpbmZsaWdodCkgcmV0dXJuIGluZmxpZ2h0O1xuXG4gICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICB0cnkge1xuICAgICAgICBjb25zdCBwZW5kaW5nTG9hZCA9IHBlbmRpbmdMb2Fkcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAocGVuZGluZ0xvYWQpIHtcbiAgICAgICAgICBhd2FpdCBwZW5kaW5nTG9hZDtcbiAgICAgICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGFmdGVyTG9hZCA9IGRlY29kZWQuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoYWZ0ZXJMb2FkKSByZXR1cm4gYWZ0ZXJMb2FkO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgICAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm4gbnVsbDtcbiAgICAgICAgbGV0IGJ5dGVzID0gcmF3Qnl0ZXMuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgaWYgKCFieXRlcykge1xuICAgICAgICAgIGlmIChyZWdpc3RlcmVkS2V5cy5oYXMoa2V5T3JVcmwpKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBjb25zdCBmZXRjaGVkID0gYXdhaXQgZmV0Y2hCeXRlcyhrZXlPclVybCk7XG4gICAgICAgICAgaWYgKCFmZXRjaGVkIHx8IGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBieXRlcyA9IGZldGNoZWQ7XG4gICAgICAgIH1cbiAgICAgICAgLy8gU2xpY2Ugc28gZGVjb2RlQXVkaW9EYXRhIGRldGFjaGluZyB0aGUgYnVmZmVyIGRvZXMgbm90IGNvcnJ1cHQgY2FjaGUuXG4gICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGF1ZGlvQ3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIGRlY29kZWQuc2V0KGtleU9yVXJsLCBidWYpO1xuICAgICAgICByZXR1cm4gYnVmO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIHJldHVybiBudWxsO1xuICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgcGVuZGluZ0RlY29kZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHBlbmRpbmdEZWNvZGVzLnNldChrZXlPclVybCwgdGFzayk7XG4gICAgcmV0dXJuIHRhc2s7XG4gIH1cblxuICBmdW5jdGlvbiBzdG9wQmdtKGZhZGVNcyA9IDApOiB2b2lkIHtcbiAgICBiZ21HZW5lcmF0aW9uKys7XG4gICAgcGVuZGluZ0JnbSA9IG51bGw7XG4gICAgbG9hZGluZ0JnbUtleSA9IG51bGw7XG4gICAgaWYgKCFjdXJyZW50QmdtKSByZXR1cm47XG4gICAgY29uc3QgYWN0aXZlID0gY3VycmVudEJnbTtcbiAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICB0cnkge1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgY3R4ICYmIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5jYW5jZWxTY2hlZHVsZWRWYWx1ZXM/Lih0KTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKGFjdGl2ZS5nYWluLmdhaW4udmFsdWUsIHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFjdGl2ZS5zb3VyY2Uuc3RvcCgpO1xuICAgICAgfVxuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gU291cmNlIG1heSBhbHJlYWR5IGhhdmUgZW5kZWQuXG4gICAgfVxuICB9XG5cbiAgZnVuY3Rpb24gc3RhcnRCZ21Ob3coa2V5OiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zLCBnZW46IG51bWJlcik6IHZvaWQge1xuICAgIGxvYWRpbmdCZ21LZXkgPSBrZXk7XG4gICAgdm9pZCByZXNvbHZlQnVmZmVyKGtleSkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICBpZiAoZ2VuID09PSBiZ21HZW5lcmF0aW9uICYmIGxvYWRpbmdCZ21LZXkgPT09IGtleSkge1xuICAgICAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICAgIH1cbiAgICAgIGlmIChkaXNwb3NlZCB8fCBnZW4gIT09IGJnbUdlbmVyYXRpb24gfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFiZ21HYWluKSB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChjdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICAgIHBlbmRpbmdCZ20gPSB7a2V5LCBvcHRzfTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBjb25zdCB0YXJnZXRWb2wgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgIHNvdXJjZS5sb29wID0gb3B0cy5sb29wID8/IHRydWU7XG4gICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgIGdhaW4uY29ubmVjdChiZ21HYWluKTtcbiAgICAgIGNvbnN0IGZhZGVNcyA9IE1hdGgubWF4KDAsIG9wdHMuZmFkZU1zID8/IDApO1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKDAsIHQpO1xuICAgICAgICBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUodGFyZ2V0Vm9sLCB0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSB0YXJnZXRWb2w7XG4gICAgICB9XG4gICAgICBzb3VyY2Uub25lbmRlZCA9ICgpID0+IHtcbiAgICAgICAgaWYgKGN1cnJlbnRCZ20/LnNvdXJjZSA9PT0gc291cmNlKSB7XG4gICAgICAgICAgY3VycmVudEJnbSA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgIH07XG4gICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIGN1cnJlbnRCZ20gPSB7a2V5LCBzb3VyY2UsIGdhaW59O1xuICAgIH0pO1xuICB9XG5cbiAgZnVuY3Rpb24gcGxheUJnbShrZXlPclVybDogc3RyaW5nLCBvcHRzOiBCZ21QbGF5T3B0aW9ucyA9IHt9KTogdm9pZCB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgaWYgKGN1cnJlbnRCZ20/LmtleSA9PT0ga2V5T3JVcmwgfHwgbG9hZGluZ0JnbUtleSA9PT0ga2V5T3JVcmwpIHJldHVybjtcbiAgICBzdG9wQmdtKG9wdHMuZmFkZU1zID8/IDApO1xuICAgIGNvbnN0IGdlbiA9ICsrYmdtR2VuZXJhdGlvbjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgcGVuZGluZ0JnbSA9IHtrZXk6IGtleU9yVXJsLCBvcHRzfTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgc3RhcnRCZ21Ob3coa2V5T3JVcmwsIG9wdHMsIGdlbik7XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiB1bmxvY2soKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgaWYgKCFhdWRpb0N0eCkgcmV0dXJuO1xuICAgIGlmIChhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGF3YWl0IGF1ZGlvQ3R4LnJlc3VtZSgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAncnVubmluZycpIHtcbiAgICAgIGFib3J0LmFib3J0KCk7XG4gICAgICBpZiAocGVuZGluZ0JnbSAmJiAhZGlzcG9zZWQpIHtcbiAgICAgICAgY29uc3Qge2tleSwgb3B0c30gPSBwZW5kaW5nQmdtO1xuICAgICAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICAgICAgc3RhcnRCZ21Ob3coa2V5LCBvcHRzLCBiZ21HZW5lcmF0aW9uKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgaWYgKHdpbj8uYWRkRXZlbnRMaXN0ZW5lcikge1xuICAgIGNvbnN0IG9uR2VzdHVyZSA9ICgpID0+IHtcbiAgICAgIHZvaWQgdW5sb2NrKCk7XG4gICAgfTtcbiAgICB3aW4uYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgb25HZXN0dXJlLCB7c2lnbmFsOiBhYm9ydC5zaWduYWx9KTtcbiAgfVxuXG4gIHJldHVybiB7XG4gICAgZ2V0IGNvbnRleHQoKSB7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0sXG4gICAgZ2V0IGJnbUdhaW4oKSB7XG4gICAgICByZXR1cm4gYmdtR2FpbjtcbiAgICB9LFxuICAgIGdldCBzZnhHYWluKCkge1xuICAgICAgcmV0dXJuIHNmeEdhaW47XG4gICAgfSxcbiAgICB1bmxvY2ssXG4gICAgYXN5bmMgbG9hZCh0cmFja3MpIHtcbiAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIHtsb2FkZWQ6IFtdLCBmYWlsZWQ6IE9iamVjdC5rZXlzKHRyYWNrcyl9O1xuICAgICAgY29uc3QgbG9hZGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgY29uc3QgZmFpbGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICAgIE9iamVjdC5lbnRyaWVzKHRyYWNrcykubWFwKChba2V5LCB1cmxdKSA9PiB7XG4gICAgICAgICAgcmVnaXN0ZXJlZEtleXMuYWRkKGtleSk7XG4gICAgICAgICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBieXRlcyA9IGF3YWl0IGZldGNoQnl0ZXModXJsKTtcbiAgICAgICAgICAgIGlmICghYnl0ZXMgfHwgZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGN0eCkge1xuICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGN0eC5kZWNvZGVBdWRpb0RhdGEoYnl0ZXMuc2xpY2UoMCkpO1xuICAgICAgICAgICAgICAgIGlmIChkaXNwb3NlZCkge1xuICAgICAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgZGVjb2RlZC5zZXQoa2V5LCBidWYpO1xuICAgICAgICAgICAgICAgIGxvYWRlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9IGNhdGNoIHtcbiAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmF3Qnl0ZXMuc2V0KGtleSwgYnl0ZXMpO1xuICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICB9KSgpO1xuICAgICAgICAgIGNvbnN0IHRyYWNrZWQgPSB0YXNrLmZpbmFsbHkoKCkgPT4ge1xuICAgICAgICAgICAgaWYgKHBlbmRpbmdMb2Fkcy5nZXQoa2V5KSA9PT0gdHJhY2tlZCkge1xuICAgICAgICAgICAgICBwZW5kaW5nTG9hZHMuZGVsZXRlKGtleSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfSk7XG4gICAgICAgICAgcGVuZGluZ0xvYWRzLnNldChrZXksIHRyYWNrZWQpO1xuICAgICAgICAgIHJldHVybiB0cmFja2VkO1xuICAgICAgICB9KSxcbiAgICAgICk7XG4gICAgICByZXR1cm4ge2xvYWRlZCwgZmFpbGVkfTtcbiAgICB9LFxuICAgIHBsYXlCZ20sXG4gICAgc3RvcEJnbSxcbiAgICBwbGF5U2Z4KGtleU9yVXJsLCBvcHRzID0ge30pIHtcbiAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCkgcmV0dXJuO1xuICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJyB8fCAhc2Z4R2FpbikgcmV0dXJuO1xuICAgICAgY29uc3QgbWluR2FwID0gb3B0cy5taW5HYXBNcyA/PyBkZWZhdWx0U2Z4TWluR2FwTXM7XG4gICAgICBjb25zdCB0ID0gbm93KCk7XG4gICAgICBjb25zdCBwcmV2ID0gbGFzdFNmeEF0LmdldChrZXlPclVybCk7XG4gICAgICBpZiAobWluR2FwID4gMCAmJiBwcmV2ICE9PSB1bmRlZmluZWQgJiYgdCAtIHByZXYgPCBtaW5HYXApIHJldHVybjtcbiAgICAgIGxhc3RTZnhBdC5zZXQoa2V5T3JVcmwsIHQpO1xuXG4gICAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5T3JVcmwpLnRoZW4oKGJ1ZmZlcikgPT4ge1xuICAgICAgICBpZiAoZGlzcG9zZWQgfHwgbXV0ZWQgfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICAgIGNvbnN0IHNvdXJjZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICAgIHNvdXJjZS5idWZmZXIgPSBidWZmZXI7XG4gICAgICAgIGNvbnN0IGJhc2VSYXRlID0gb3B0cy5yYXRlID8/IDE7XG4gICAgICAgIGNvbnN0IGppdHRlciA9IG9wdHMuaml0dGVyID8/IDA7XG4gICAgICAgIGlmIChzb3VyY2UucGxheWJhY2tSYXRlKSB7XG4gICAgICAgICAgc291cmNlLnBsYXliYWNrUmF0ZS52YWx1ZSA9XG4gICAgICAgICAgICBqaXR0ZXIgPiAwXG4gICAgICAgICAgICAgID8gTWF0aC5tYXgoMC4yNSwgYmFzZVJhdGUgKyAoTWF0aC5yYW5kb20oKSAqIDIgLSAxKSAqIGppdHRlcilcbiAgICAgICAgICAgICAgOiBiYXNlUmF0ZTtcbiAgICAgICAgfVxuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgICAgZ2Fpbi5jb25uZWN0KHNmeEdhaW4pO1xuICAgICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIH0pO1xuICAgIH0sXG4gICAgc2V0TXV0ZWQobmV4dCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSBCb29sZWFuKG5leHQpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHdyaXRlU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5LCBtdXRlZCk7XG4gICAgfSxcbiAgICB0b2dnbGVNdXRlKCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSAhbXV0ZWQ7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICAgIHJldHVybiBtdXRlZDtcbiAgICB9LFxuICAgIGlzTXV0ZWQ6ICgpID0+IG11dGVkLFxuICAgIHNldEJnbVZvbHVtZSh2b2x1bWUpIHtcbiAgICAgIGJnbVZvbHVtZSA9IGNsYW1wMDEodm9sdW1lKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgIH0sXG4gICAgc2V0U2Z4Vm9sdW1lKHZvbHVtZSkge1xuICAgICAgc2Z4Vm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBkaXNwb3NlKCkge1xuICAgICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgICAgc3RvcEJnbSgpO1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGNvbnN0IHRvQ2xvc2UgPSBjdHg7XG4gICAgICBjdHggPSBudWxsO1xuICAgICAgbWFzdGVyR2FpbiA9IG51bGw7XG4gICAgICBiZ21HYWluID0gbnVsbDtcbiAgICAgIHNmeEdhaW4gPSBudWxsO1xuICAgICAgdm9pZCB0b0Nsb3NlPy5jbG9zZT8uKCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIH0sXG4gIH07XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHsgRWZmZWN0Q29tcG9zZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvcG9zdHByb2Nlc3NpbmcvRWZmZWN0Q29tcG9zZXIuanMnO1xuaW1wb3J0IHsgUmVuZGVyUGFzcyB9IGZyb20gJ3RocmVlL2FkZG9ucy9wb3N0cHJvY2Vzc2luZy9SZW5kZXJQYXNzLmpzJztcbmltcG9ydCB7IFVucmVhbEJsb29tUGFzcyB9IGZyb20gJ3RocmVlL2FkZG9ucy9wb3N0cHJvY2Vzc2luZy9VbnJlYWxCbG9vbVBhc3MuanMnO1xuaW1wb3J0IHsgT3V0cHV0UGFzcyB9IGZyb20gJ3RocmVlL2FkZG9ucy9wb3N0cHJvY2Vzc2luZy9PdXRwdXRQYXNzLmpzJztcblxuZXhwb3J0IGNvbnN0IFdBVEVSX1kgPSAwO1xuZXhwb3J0IGNvbnN0IExFREdFX1kgPSAzLjI7XG5leHBvcnQgY29uc3QgTEVER0VfRlJPTlRfWiA9IDUuMDsgLy8gV2F0ZXIgc3RhcnRzIGF0IHogPCA1LjAsIHBlbmd1aW4gc3RhbmRzIGFyb3VuZCB6ID0gNy40XG5leHBvcnQgY29uc3QgUEVOR1VJTl9QT1MgPSBuZXcgVEhSRUUuVmVjdG9yMygwLCBMRURHRV9ZLCA3LjYpO1xuXG5leHBvcnQgY29uc3QgQUlNX0JPVU5EUyA9IHtcbiAgbWluWDogLTE4LFxuICBtYXhYOiAxOCxcbiAgbWluWjogLTM0LFxuICBtYXhaOiAyLjIsXG59O1xuXG5leHBvcnQgaW50ZXJmYWNlIEZsb2F0aW5nRmxvZSB7XG4gIG1lc2g6IFRIUkVFLk9iamVjdDNEO1xuICBiYXNlWTogbnVtYmVyO1xuICBwaGFzZTogbnVtYmVyO1xuICBzcGVlZDogbnVtYmVyO1xuICByb3RTcGVlZDogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFdvcmxkU2NlbmUge1xuICByZW5kZXJlcjogVEhSRUUuV2ViR0xSZW5kZXJlcjtcbiAgY29tcG9zZXI6IEVmZmVjdENvbXBvc2VyO1xuICBibG9vbVBhc3M6IFVucmVhbEJsb29tUGFzcztcbiAgc2NlbmU6IFRIUkVFLlNjZW5lO1xuICBjYW1lcmE6IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhO1xuICBiYXNlQ2FtUG9zOiBUSFJFRS5WZWN0b3IzO1xuICBiYXNlQ2FtVGFyZ2V0OiBUSFJFRS5WZWN0b3IzO1xuICB3YXRlck1hdGVyaWFsOiBUSFJFRS5TaGFkZXJNYXRlcmlhbDtcbiAgcmV0aWNsZUdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgcmV0aWNsZVJpbmc6IFRIUkVFLk1lc2g7XG4gIHJldGljbGVPdXRlcjogVEhSRUUuTWVzaDtcbiAgYXJjRG90czogVEhSRUUuSW5zdGFuY2VkTWVzaDtcbiAgZmxvYXRpbmdGbG9lczogRmxvYXRpbmdGbG9lW107XG4gIGdsYWNpZXJFZGdlTWVzaDogVEhSRUUuTWVzaDtcbiAgdXBkYXRlKGR0OiBudW1iZXIsIGVsYXBzZWQ6IG51bWJlciwgc2hha2VJbnRlbnNpdHk6IG51bWJlciwgZm92S2ljazogbnVtYmVyKTogdm9pZDtcbiAgdXBkYXRlQWltVmlzdWFscyhzdGFydDogVEhSRUUuVmVjdG9yMywgdGFyZ2V0OiBUSFJFRS5WZWN0b3IzLCBmbGlnaHRUaW1lOiBudW1iZXIsIGdyYXZpdHk6IG51bWJlciwgcmVhZHlSYXRpbzogbnVtYmVyKTogdm9pZDtcbiAgcmVzaXplKCk6IHZvaWQ7XG4gIGRpc3Bvc2UoKTogdm9pZDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZVdvcmxkU2NlbmUoXG4gIGNhbnZhczogSFRNTENhbnZhc0VsZW1lbnQsXG4gIGljZVByb3BzU2NlbmU6IFRIUkVFLkdyb3VwXG4pOiBXb3JsZFNjZW5lIHtcbiAgY29uc3QgcmVuZGVyZXIgPSBuZXcgVEhSRUUuV2ViR0xSZW5kZXJlcih7XG4gICAgY2FudmFzLFxuICAgIGFudGlhbGlhczogdHJ1ZSxcbiAgICBwb3dlclByZWZlcmVuY2U6ICdoaWdoLXBlcmZvcm1hbmNlJyxcbiAgfSk7XG4gIHJlbmRlcmVyLnNldFBpeGVsUmF0aW8oTWF0aC5taW4od2luZG93LmRldmljZVBpeGVsUmF0aW8gfHwgMSwgMS41KSk7XG4gIHJlbmRlcmVyLnNldFNpemUod2luZG93LmlubmVyV2lkdGgsIHdpbmRvdy5pbm5lckhlaWdodCwgZmFsc2UpO1xuICByZW5kZXJlci5vdXRwdXRDb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gIHJlbmRlcmVyLnRvbmVNYXBwaW5nID0gVEhSRUUuQUNFU0ZpbG1pY1RvbmVNYXBwaW5nO1xuICByZW5kZXJlci50b25lTWFwcGluZ0V4cG9zdXJlID0gMS4wNjtcbiAgcmVuZGVyZXIuc2hhZG93TWFwLmVuYWJsZWQgPSB0cnVlO1xuICByZW5kZXJlci5zaGFkb3dNYXAudHlwZSA9IFRIUkVFLlBDRlNoYWRvd01hcDtcblxuICBjb25zdCBzY2VuZSA9IG5ldyBUSFJFRS5TY2VuZSgpO1xuICBzY2VuZS5mb2cgPSBuZXcgVEhSRUUuRm9nRXhwMigweDhiZTJmZiwgMC4wMDg1KTtcblxuICBjb25zdCBjYW1lcmEgPSBuZXcgVEhSRUUuUGVyc3BlY3RpdmVDYW1lcmEoXG4gICAgNTIsXG4gICAgd2luZG93LmlubmVyV2lkdGggLyBNYXRoLm1heCgxLCB3aW5kb3cuaW5uZXJIZWlnaHQpLFxuICAgIDAuNSxcbiAgICAyNDBcbiAgKTtcbiAgY29uc3QgYmFzZUNhbVBvcyA9IG5ldyBUSFJFRS5WZWN0b3IzKDAsIDkuNCwgMTUuMik7XG4gIGNvbnN0IGJhc2VDYW1UYXJnZXQgPSBuZXcgVEhSRUUuVmVjdG9yMygwLCAxLjQsIC0xMC41KTtcbiAgY2FtZXJhLnBvc2l0aW9uLmNvcHkoYmFzZUNhbVBvcyk7XG4gIGNhbWVyYS5sb29rQXQoYmFzZUNhbVRhcmdldCk7XG5cbiAgLy8gUG9zdC1wcm9jZXNzaW5nIHdpdGggZGlzY2lwbGluZWQgc2VsZWN0aXZlIGJsb29tXG4gIGNvbnN0IGNvbXBvc2VyID0gbmV3IEVmZmVjdENvbXBvc2VyKHJlbmRlcmVyKTtcbiAgY29uc3QgcmVuZGVyUGFzcyA9IG5ldyBSZW5kZXJQYXNzKHNjZW5lLCBjYW1lcmEpO1xuICBjb21wb3Nlci5hZGRQYXNzKHJlbmRlclBhc3MpO1xuXG4gIGNvbnN0IGJsb29tUGFzcyA9IG5ldyBVbnJlYWxCbG9vbVBhc3MoXG4gICAgbmV3IFRIUkVFLlZlY3RvcjIoTWF0aC5mbG9vcih3aW5kb3cuaW5uZXJXaWR0aCAqIDAuNSksIE1hdGguZmxvb3Iod2luZG93LmlubmVySGVpZ2h0ICogMC41KSksXG4gICAgMC4zNCxcbiAgICAwLjQyLFxuICAgIDAuODhcbiAgKTtcbiAgY29tcG9zZXIuYWRkUGFzcyhibG9vbVBhc3MpO1xuICBjb21wb3Nlci5hZGRQYXNzKG5ldyBPdXRwdXRQYXNzKCkpO1xuXG4gIC8vIC0tLSAxLiBQT0xBUiBBVE1PU1BIRVJJQyBTS1kgRE9NRSAtLS1cbiAgY29uc3Qgc2t5R2VvID0gbmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDE2MCwgMjQsIDE2KTtcbiAgY29uc3Qgc2t5TWF0ID0gbmV3IFRIUkVFLlNoYWRlck1hdGVyaWFsKHtcbiAgICBzaWRlOiBUSFJFRS5CYWNrU2lkZSxcbiAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICBmb2c6IGZhbHNlLFxuICAgIHVuaWZvcm1zOiB7XG4gICAgICB1WmVuaXRoOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyMxMzc0ZDYnKSB9LFxuICAgICAgdU1pZDogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjNDdjNGZmJykgfSxcbiAgICAgIHVIb3Jpem9uOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyNjNGY0ZmYnKSB9LFxuICAgICAgdUdyb3VuZDogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMGM0YzhhJykgfSxcbiAgICAgIHVTdW5EaXI6IHsgdmFsdWU6IG5ldyBUSFJFRS5WZWN0b3IzKDAuNDUsIDAuNDIsIC0wLjc4KS5ub3JtYWxpemUoKSB9LFxuICAgIH0sXG4gICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkRGlyO1xuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICB2ZWM0IHdwID0gbW9kZWxNYXRyaXggKiB2ZWM0KHBvc2l0aW9uLCAxLjApO1xuICAgICAgICB2V29ybGREaXIgPSBub3JtYWxpemUocG9zaXRpb24pO1xuICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiB2aWV3TWF0cml4ICogd3A7XG4gICAgICB9XG4gICAgYCxcbiAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgdW5pZm9ybSB2ZWMzIHVaZW5pdGg7XG4gICAgICB1bmlmb3JtIHZlYzMgdU1pZDtcbiAgICAgIHVuaWZvcm0gdmVjMyB1SG9yaXpvbjtcbiAgICAgIHVuaWZvcm0gdmVjMyB1R3JvdW5kO1xuICAgICAgdW5pZm9ybSB2ZWMzIHVTdW5EaXI7XG4gICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkRGlyO1xuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICB2ZWMzIGQgPSBub3JtYWxpemUodldvcmxkRGlyKTtcbiAgICAgICAgZmxvYXQgaCA9IGNsYW1wKGQueSwgLTEuMCwgMS4wKTtcbiAgICAgICAgdmVjMyBjb2w7XG4gICAgICAgIGlmIChoID49IDAuMCkge1xuICAgICAgICAgIHZlYzMgbG93ID0gbWl4KHVIb3Jpem9uLCB1TWlkLCBzbW9vdGhzdGVwKDAuMCwgMC4yOCwgaCkpO1xuICAgICAgICAgIGNvbCA9IG1peChsb3csIHVaZW5pdGgsIHBvdyhzbW9vdGhzdGVwKDAuMTgsIDAuOTUsIGgpLCAwLjg1KSk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY29sID0gbWl4KHVIb3Jpem9uLCB1R3JvdW5kLCBwb3cobWF4KC1oLCAxZS00KSwgMC40NSkpO1xuICAgICAgICB9XG4gICAgICAgIC8vIENyaXNwIHBvbGFyIHN1biBoYWxvXG4gICAgICAgIGZsb2F0IHN1bkFtdCA9IG1heChkb3QoZCwgdVN1bkRpciksIDAuMCk7XG4gICAgICAgIGNvbCArPSB2ZWMzKDEuMCwgMC45NiwgMC44MikgKiBwb3coc3VuQW10LCA0OC4wKSAqIDAuNTU7XG4gICAgICAgIGNvbCArPSB2ZWMzKDEuMCwgMC45NCwgMC44MCkgKiBwb3coc3VuQW10LCA2LjApICogMC4xNDtcbiAgICAgICAgZ2xfRnJhZ0NvbG9yID0gdmVjNChjb2wsIDEuMCk7XG4gICAgICAgICNpbmNsdWRlIDx0b25lbWFwcGluZ19mcmFnbWVudD5cbiAgICAgICAgI2luY2x1ZGUgPGNvbG9yc3BhY2VfZnJhZ21lbnQ+XG4gICAgICB9XG4gICAgYCxcbiAgfSk7XG4gIGNvbnN0IHNreURvbWUgPSBuZXcgVEhSRUUuTWVzaChza3lHZW8sIHNreU1hdCk7XG4gIHNjZW5lLmFkZChza3lEb21lKTtcblxuICAvLyAtLS0gMi4gMy1QT0lOVCBQT0xBUiBMSUdIVElORyBSSUcgLS0tXG4gIGNvbnN0IGhlbWlMaWdodCA9IG5ldyBUSFJFRS5IZW1pc3BoZXJlTGlnaHQoMHhkOGY1ZmYsIDB4MWI2Y2E4LCAxLjM1KTtcbiAgc2NlbmUuYWRkKGhlbWlMaWdodCk7XG5cbiAgY29uc3Qgc3VuTGlnaHQgPSBuZXcgVEhSRUUuRGlyZWN0aW9uYWxMaWdodCgweGZmZjZlNSwgMi41NSk7XG4gIHN1bkxpZ2h0LnBvc2l0aW9uLnNldCgxOCwgMjgsIDE2KTtcbiAgc3VuTGlnaHQuY2FzdFNoYWRvdyA9IHRydWU7XG4gIHN1bkxpZ2h0LnNoYWRvdy5tYXBTaXplLnNldCgxMDI0LCAxMDI0KTtcbiAgc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5uZWFyID0gNDtcbiAgc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5mYXIgPSA3MDtcbiAgc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5sZWZ0ID0gLTIyO1xuICBzdW5MaWdodC5zaGFkb3cuY2FtZXJhLnJpZ2h0ID0gMjI7XG4gIHN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEudG9wID0gMjI7XG4gIHN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEuYm90dG9tID0gLTIyO1xuICBzdW5MaWdodC5zaGFkb3cuYmlhcyA9IC0wLjAwMDg7XG4gIHNjZW5lLmFkZChzdW5MaWdodCk7XG5cbiAgY29uc3QgcmltTGlnaHQgPSBuZXcgVEhSRUUuRGlyZWN0aW9uYWxMaWdodCgweDZiZThmZiwgMC43NSk7XG4gIHJpbUxpZ2h0LnBvc2l0aW9uLnNldCgtMTYsIDEwLCAtMjQpO1xuICBzY2VuZS5hZGQocmltTGlnaHQpO1xuXG4gIC8vIC0tLSAzLiBTVFlMSVpFRCBBTklNQVRFRCBMT1ctUE9MWSBBTlRBUkNUSUMgV0FURVIgLS0tXG4gIGNvbnN0IHdhdGVyR2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMTgwLCAxNTAsIDcyLCA2NCk7XG4gIHdhdGVyR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgY29uc3Qgd2F0ZXJNYXRlcmlhbCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgdW5pZm9ybXM6IHtcbiAgICAgIHVUaW1lOiB7IHZhbHVlOiAwIH0sXG4gICAgICB1U2hhbGxvd0NvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyMxM2M0ZjUnKSB9LFxuICAgICAgdURlZXBDb2xvcjogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMDc1OGE4JykgfSxcbiAgICAgIHVGb2FtQ29sb3I6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignI2U2ZmJmZicpIH0sXG4gICAgICB1U3VuRGlyOiB7IHZhbHVlOiBuZXcgVEhSRUUuVmVjdG9yMygwLjQ1LCAwLjU1LCAwLjQ1KS5ub3JtYWxpemUoKSB9LFxuICAgICAgdUZvZ0NvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoMHg4YmUyZmYpIH0sXG4gICAgICB1Rm9nRGVuc2l0eTogeyB2YWx1ZTogMC4wMDg1IH0sXG4gICAgfSxcbiAgICB2ZXJ0ZXhTaGFkZXI6IGBcbiAgICAgIHVuaWZvcm0gZmxvYXQgdVRpbWU7XG4gICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkUG9zO1xuICAgICAgdmFyeWluZyBmbG9hdCB2V2F2ZTtcbiAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgdmVjMyBwID0gcG9zaXRpb247XG4gICAgICAgIGZsb2F0IHcxID0gc2luKHAueCAqIDAuMjggKyB1VGltZSAqIDEuOSArIHAueiAqIDAuMTYpICogMC4xNjtcbiAgICAgICAgZmxvYXQgdzIgPSBjb3MocC56ICogMC4zNCAtIHVUaW1lICogMS40NSAtIHAueCAqIDAuMTIpICogMC4xMjtcbiAgICAgICAgZmxvYXQgdzMgPSBzaW4oKHAueCArIHAueikgKiAwLjUyICsgdVRpbWUgKiAyLjUpICogMC4wNjtcbiAgICAgICAgcC55ICs9IHcxICsgdzIgKyB3MztcbiAgICAgICAgdldhdmUgPSB3MSArIHcyICsgdzM7XG4gICAgICAgIHZlYzQgd3AgPSBtb2RlbE1hdHJpeCAqIHZlYzQocCwgMS4wKTtcbiAgICAgICAgdldvcmxkUG9zID0gd3AueHl6O1xuICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiB2aWV3TWF0cml4ICogd3A7XG4gICAgICB9XG4gICAgYCxcbiAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgdW5pZm9ybSBmbG9hdCB1VGltZTtcbiAgICAgIHVuaWZvcm0gdmVjMyB1U2hhbGxvd0NvbG9yO1xuICAgICAgdW5pZm9ybSB2ZWMzIHVEZWVwQ29sb3I7XG4gICAgICB1bmlmb3JtIHZlYzMgdUZvYW1Db2xvcjtcbiAgICAgIHVuaWZvcm0gdmVjMyB1U3VuRGlyO1xuICAgICAgdW5pZm9ybSB2ZWMzIHVGb2dDb2xvcjtcbiAgICAgIHVuaWZvcm0gZmxvYXQgdUZvZ0RlbnNpdHk7XG4gICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkUG9zO1xuICAgICAgdmFyeWluZyBmbG9hdCB2V2F2ZTtcblxuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAvLyBGYWNldGVkIGxvdy1wb2x5IHdhdGVyIG5vcm1hbCB2aWEgc2NyZWVuLXNwYWNlIGRlcml2YXRpdmVzXG4gICAgICAgIHZlYzMgZHggPSBkRmR4KHZXb3JsZFBvcyk7XG4gICAgICAgIHZlYzMgZHkgPSBkRmR5KHZXb3JsZFBvcyk7XG4gICAgICAgIHZlYzMgTiA9IG5vcm1hbGl6ZShjcm9zcyhkeCwgZHkpKTtcblxuICAgICAgICBmbG9hdCBkaXN0RmFjdG9yID0gY2xhbXAoKC12V29ybGRQb3MueiArIDQuMCkgLyA0OC4wLCAwLjAsIDEuMCk7XG4gICAgICAgIHZlYzMgYmFzZUNvbCA9IG1peCh1U2hhbGxvd0NvbG9yLCB1RGVlcENvbG9yLCBkaXN0RmFjdG9yKTtcblxuICAgICAgICAvLyBTcGVjdWxhciBzdW4gc3BhcmtsZVxuICAgICAgICB2ZWMzIFYgPSBub3JtYWxpemUoY2FtZXJhUG9zaXRpb24gLSB2V29ybGRQb3MpO1xuICAgICAgICB2ZWMzIEggPSBub3JtYWxpemUodVN1bkRpciArIFYpO1xuICAgICAgICBmbG9hdCBkaWZmID0gbWF4KGRvdChOLCB1U3VuRGlyKSwgMC4wKSAqIDAuNDUgKyAwLjU1O1xuICAgICAgICBmbG9hdCBzcGVjID0gcG93KG1heChkb3QoTiwgSCksIDAuMCksIDM2LjApICogMC41NTtcblxuICAgICAgICAvLyBXYXZlIGNyZXN0ICsgc2hvcmVsaW5lIGZvYW0gbmVhciBnbGFjaWVyIGxlZGdlICh6IH4gNS4wKVxuICAgICAgICBmbG9hdCBjcmVzdCA9IHNtb290aHN0ZXAoMC4xOCwgMC4zMiwgdldhdmUpO1xuICAgICAgICBmbG9hdCBzaG9yZVdhdmUgPSBzaW4odldvcmxkUG9zLnggKiAwLjcgKyB1VGltZSAqIDMuMCkgKiAwLjM1O1xuICAgICAgICBmbG9hdCBzaG9yZUZvYW0gPSBzbW9vdGhzdGVwKDMuMiwgNC45LCB2V29ybGRQb3MueiArIHNob3JlV2F2ZSkgKiAwLjg1O1xuICAgICAgICBmbG9hdCBzcGFya2xlTGluZSA9IHNtb290aHN0ZXAoMC44NiwgMC45OCwgc2luKHZXb3JsZFBvcy54ICogMC45ICsgdVRpbWUgKiAxLjMpICogY29zKHZXb3JsZFBvcy56ICogMC45IC0gdVRpbWUgKiAxLjEpKTtcblxuICAgICAgICB2ZWMzIGNvbCA9IGJhc2VDb2wgKiBkaWZmICsgdmVjMygwLjg1LCAwLjk3LCAxLjApICogc3BlYztcbiAgICAgICAgY29sID0gbWl4KGNvbCwgdUZvYW1Db2xvciwgY2xhbXAoY3Jlc3QgKiAwLjM4ICsgc2hvcmVGb2FtICsgc3BhcmtsZUxpbmUgKiAwLjI1LCAwLjAsIDAuOTIpKTtcblxuICAgICAgICAvLyBFeHBvbmVudGlhbCBzcXVhcmVkIGZvZyBtYXRjaGluZyBzY2VuZS5mb2dcbiAgICAgICAgZmxvYXQgZGVwdGggPSBsZW5ndGgoY2FtZXJhUG9zaXRpb24gLSB2V29ybGRQb3MpO1xuICAgICAgICBmbG9hdCBmb2dGYWN0b3IgPSAxLjAgLSBleHAoLXVGb2dEZW5zaXR5ICogdUZvZ0RlbnNpdHkgKiBkZXB0aCAqIGRlcHRoKTtcbiAgICAgICAgY29sID0gbWl4KGNvbCwgdUZvZ0NvbG9yLCBjbGFtcChmb2dGYWN0b3IsIDAuMCwgMS4wKSk7XG5cbiAgICAgICAgZ2xfRnJhZ0NvbG9yID0gdmVjNChjb2wsIDEuMCk7XG4gICAgICAgICNpbmNsdWRlIDx0b25lbWFwcGluZ19mcmFnbWVudD5cbiAgICAgICAgI2luY2x1ZGUgPGNvbG9yc3BhY2VfZnJhZ21lbnQ+XG4gICAgICB9XG4gICAgYCxcbiAgfSk7XG4gIGNvbnN0IHdhdGVyTWVzaCA9IG5ldyBUSFJFRS5NZXNoKHdhdGVyR2VvLCB3YXRlck1hdGVyaWFsKTtcbiAgd2F0ZXJNZXNoLnBvc2l0aW9uLnNldCgwLCBXQVRFUl9ZLCAtMzQpO1xuICB3YXRlck1lc2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gIHNjZW5lLmFkZCh3YXRlck1lc2gpO1xuXG4gIC8vIC0tLSA0LiBBTlRBUkNUSUMgR0xBQ0lFUiBMRURHRSAmIENMSUZGIC0tLVxuICBjb25zdCBsZWRnZUdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHNjZW5lLmFkZChsZWRnZUdyb3VwKTtcblxuICBjb25zdCBzbm93TWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBjb2xvcjogMHhiZmUzZjgsXG4gICAgcm91Z2huZXNzOiAwLjgsXG4gICAgbWV0YWxuZXNzOiAwLjAsXG4gICAgZmxhdFNoYWRpbmc6IHRydWUsXG4gIH0pO1xuICBjb25zdCBnbGFjaWVySWNlTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBjb2xvcjogMHg2MmQxZjcsXG4gICAgcm91Z2huZXNzOiAwLjI4LFxuICAgIG1ldGFsbmVzczogMC4wNSxcbiAgICBmbGF0U2hhZGluZzogdHJ1ZSxcbiAgfSk7XG4gIGNvbnN0IGRlZXBJY2VNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweDI2ODViZixcbiAgICByb3VnaG5lc3M6IDAuMzUsXG4gICAgbWV0YWxuZXNzOiAwLjA1LFxuICAgIGZsYXRTaGFkaW5nOiB0cnVlLFxuICB9KTtcblxuICAvLyBNYWluIGdsYWNpZXIgY2xpZmYgc2xhYiAoc2N1bHB0ZWQgZmFjZXRlZCBnZW9tZXRyeSlcbiAgY29uc3QgY2xpZmZHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMzYsIDQuMiwgMTEuNSwgMTQsIDMsIDUpO1xuICBjb25zdCBjbGlmZlBvcyA9IGNsaWZmR2VvLmF0dHJpYnV0ZXMucG9zaXRpb247XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgY2xpZmZQb3MuY291bnQ7IGkrKykge1xuICAgIGNvbnN0IHggPSBjbGlmZlBvcy5nZXRYKGkpO1xuICAgIGNvbnN0IHkgPSBjbGlmZlBvcy5nZXRZKGkpO1xuICAgIGNvbnN0IHogPSBjbGlmZlBvcy5nZXRaKGkpO1xuICAgIC8vIEphZ2dlZCBmcm9udCBlZGdlIGZhY2luZyB0aGUgd2F0ZXIgKGxvY2FsIHogbmVhciAtNS43NSlcbiAgICBpZiAoeiA8IC00LjUpIHtcbiAgICAgIGNvbnN0IGphZyA9IE1hdGguc2luKHggKiAwLjU1KSAqIDAuNjUgKyBNYXRoLmNvcyh4ICogMS4xNSkgKiAwLjM1O1xuICAgICAgY2xpZmZQb3Muc2V0WihpLCB6ICsgamFnIC0gKHkgPCAwID8gMC41IDogMCkpO1xuICAgIH1cbiAgICAvLyBTbGlnaHQgdW5kdWxhdGluZyBzbm93IG1vdW5kcyBvbiBzaWRlcywga2VlcGluZyBjZW50ZXIgZmxhdCB3aGVyZSBwZW5ndWluIHN0YW5kc1xuICAgIGlmICh5ID4gMS41ICYmIE1hdGguYWJzKHgpID4gMy41KSB7XG4gICAgICBjbGlmZlBvcy5zZXRZKGksIHkgKyBNYXRoLnNpbih4ICogMC40ICsgeiAqIDAuMykgKiAwLjMyKTtcbiAgICB9XG4gIH1cbiAgY2xpZmZHZW8uY29tcHV0ZVZlcnRleE5vcm1hbHMoKTtcbiAgY29uc3QgZ2xhY2llckVkZ2VNZXNoID0gbmV3IFRIUkVFLk1lc2goY2xpZmZHZW8sIGdsYWNpZXJJY2VNYXQpO1xuICBnbGFjaWVyRWRnZU1lc2gucG9zaXRpb24uc2V0KDAsIExFREdFX1kgLSAyLjE1LCBMRURHRV9GUk9OVF9aICsgNS43NSk7XG4gIGdsYWNpZXJFZGdlTWVzaC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgZ2xhY2llckVkZ2VNZXNoLmNhc3RTaGFkb3cgPSB0cnVlO1xuICBsZWRnZUdyb3VwLmFkZChnbGFjaWVyRWRnZU1lc2gpO1xuXG4gIC8vIENyaXNwIHNub3cgY2FwIG9uIHRvcCBvZiB0aGUgbGVkZ2VcbiAgY29uc3Qgc25vd0NhcEdlbyA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgzNi4yLCAwLjU1LCAxMS40LCAxNCwgMSwgNSk7XG4gIGNvbnN0IGNhcFBvcyA9IHNub3dDYXBHZW8uYXR0cmlidXRlcy5wb3NpdGlvbjtcbiAgZm9yIChsZXQgaSA9IDA7IGkgPCBjYXBQb3MuY291bnQ7IGkrKykge1xuICAgIGNvbnN0IHggPSBjYXBQb3MuZ2V0WChpKTtcbiAgICBjb25zdCB6ID0gY2FwUG9zLmdldFooaSk7XG4gICAgaWYgKHogPCAtNC41KSB7XG4gICAgICBjb25zdCBqYWcgPSBNYXRoLnNpbih4ICogMC41NSkgKiAwLjY1ICsgTWF0aC5jb3MoeCAqIDEuMTUpICogMC4zNTtcbiAgICAgIGNhcFBvcy5zZXRaKGksIHogKyBqYWcpO1xuICAgIH1cbiAgfVxuICBzbm93Q2FwR2VvLmNvbXB1dGVWZXJ0ZXhOb3JtYWxzKCk7XG4gIGNvbnN0IHNub3dDYXBNZXNoID0gbmV3IFRIUkVFLk1lc2goc25vd0NhcEdlbywgc25vd01hdCk7XG4gIHNub3dDYXBNZXNoLnBvc2l0aW9uLnNldCgwLCBMRURHRV9ZIC0gMC4yNSwgTEVER0VfRlJPTlRfWiArIDUuNzUpO1xuICBzbm93Q2FwTWVzaC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgbGVkZ2VHcm91cC5hZGQoc25vd0NhcE1lc2gpO1xuXG4gIC8vIEZsYW5rIGdsYWNpZXIgcmlkZ2VzIGZyYW1pbmcgdGhlIHZpZXdwb3J0IGVkZ2VzXG4gIGNvbnN0IHJpZGdlR2VvID0gbmV3IFRIUkVFLkNvbmVHZW9tZXRyeSg0LjgsIDYuMiwgNik7XG4gIGNvbnN0IGxlZnRSaWRnZSA9IG5ldyBUSFJFRS5NZXNoKHJpZGdlR2VvLCBkZWVwSWNlTWF0KTtcbiAgbGVmdFJpZGdlLnBvc2l0aW9uLnNldCgtMTQuNSwgTEVER0VfWSArIDEuOCwgOS41KTtcbiAgbGVmdFJpZGdlLnJvdGF0aW9uLnkgPSAwLjQ7XG4gIGxlZnRSaWRnZS5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgbGVkZ2VHcm91cC5hZGQobGVmdFJpZGdlKTtcblxuICBjb25zdCByaWdodFJpZGdlID0gbmV3IFRIUkVFLk1lc2gocmlkZ2VHZW8sIGRlZXBJY2VNYXQpO1xuICByaWdodFJpZGdlLnBvc2l0aW9uLnNldCgxNC44LCBMRURHRV9ZICsgMi4yLCAxMC4yKTtcbiAgcmlnaHRSaWRnZS5yb3RhdGlvbi55ID0gLTAuNztcbiAgcmlnaHRSaWRnZS5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgbGVkZ2VHcm91cC5hZGQocmlnaHRSaWRnZSk7XG5cbiAgLy8gLS0tIDUuIFBMQUNFIEJMRU5ERVIgSUNFIFBST1BTIChJQ0VCRVJHUywgRkxPRVMsIEdSRU5BREUgQ1JBVEUpIC0tLVxuICBjb25zdCBiZXJnVGVtcGxhdGUgPSBpY2VQcm9wc1NjZW5lLmdldE9iamVjdEJ5TmFtZSgnSWNlYmVyZycpO1xuICBjb25zdCBmbG9lVGVtcGxhdGUgPSBpY2VQcm9wc1NjZW5lLmdldE9iamVjdEJ5TmFtZSgnSWNlRmxvZScpO1xuICBjb25zdCBjcmF0ZVRlbXBsYXRlID0gaWNlUHJvcHNTY2VuZS5nZXRPYmplY3RCeU5hbWUoJ0dyZW5hZGVDcmF0ZScpO1xuXG4gIGNvbnN0IGZsb2F0aW5nRmxvZXM6IEZsb2F0aW5nRmxvZVtdID0gW107XG5cbiAgaWYgKGJlcmdUZW1wbGF0ZSkge1xuICAgIGNvbnN0IGJlcmdQbGFjZW1lbnRzID0gW1xuICAgICAgeyB4OiAtMzQsIHo6IC01NiwgczogMy4xLCByeTogMC40IH0sXG4gICAgICB7IHg6IC0xMiwgejogLTY0LCBzOiAzLjgsIHJ5OiAxLjkgfSxcbiAgICAgIHsgeDogMTYsIHo6IC02MCwgczogMy40LCByeTogLTAuOCB9LFxuICAgICAgeyB4OiAzOCwgejogLTUyLCBzOiAyLjksIHJ5OiAyLjMgfSxcbiAgICAgIHsgeDogLTQ2LCB6OiAtMzQsIHM6IDIuNCwgcnk6IDEuMSB9LFxuICAgICAgeyB4OiA0NiwgejogLTMyLCBzOiAyLjUsIHJ5OiAtMS40IH0sXG4gICAgICB7IHg6IDAsIHo6IC03NiwgczogNC42LCByeTogMC4yIH0sXG4gICAgXTtcbiAgICBmb3IgKGNvbnN0IGJwIG9mIGJlcmdQbGFjZW1lbnRzKSB7XG4gICAgICBjb25zdCBiID0gYmVyZ1RlbXBsYXRlLmNsb25lKHRydWUpO1xuICAgICAgYi5wb3NpdGlvbi5zZXQoYnAueCwgLTAuMzUsIGJwLnopO1xuICAgICAgYi5zY2FsZS5zZXRTY2FsYXIoYnAucyk7XG4gICAgICBiLnJvdGF0aW9uLnkgPSBicC5yeTtcbiAgICAgIHNjZW5lLmFkZChiKTtcbiAgICB9XG4gIH1cblxuICBpZiAoZmxvZVRlbXBsYXRlKSB7XG4gICAgY29uc3QgZmxvZVBsYWNlbWVudHMgPSBbXG4gICAgICB7IHg6IC0xNy41LCB6OiAtOC41LCBzOiAwLjk1IH0sXG4gICAgICB7IHg6IDE4LjIsIHo6IC0xMS4wLCBzOiAxLjA1IH0sXG4gICAgICB7IHg6IC0yMi4wLCB6OiAtMjQuNSwgczogMS4zNSB9LFxuICAgICAgeyB4OiAyMy4wLCB6OiAtMjYuMCwgczogMS4yNSB9LFxuICAgICAgeyB4OiAtMTQuMCwgejogLTM3LjAsIHM6IDEuNCB9LFxuICAgICAgeyB4OiAxMy41LCB6OiAtMzkuMCwgczogMS4zIH0sXG4gICAgICB7IHg6IDAuNSwgejogLTQ0LjAsIHM6IDEuNTUgfSxcbiAgICBdO1xuICAgIGZsb2VQbGFjZW1lbnRzLmZvckVhY2goKGZwLCBpZHgpID0+IHtcbiAgICAgIGNvbnN0IGYgPSBmbG9lVGVtcGxhdGUuY2xvbmUodHJ1ZSk7XG4gICAgICBmLnBvc2l0aW9uLnNldChmcC54LCAtMC4xOCwgZnAueik7XG4gICAgICBmLnNjYWxlLnNldFNjYWxhcihmcC5zKTtcbiAgICAgIGYucm90YXRpb24ueSA9IGlkeCAqIDEuMTU7XG4gICAgICBmLnRyYXZlcnNlKChjKSA9PiB7XG4gICAgICAgIGlmICgoYyBhcyBUSFJFRS5NZXNoKS5pc01lc2gpIHtcbiAgICAgICAgICBjLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIHNjZW5lLmFkZChmKTtcbiAgICAgIGZsb2F0aW5nRmxvZXMucHVzaCh7XG4gICAgICAgIG1lc2g6IGYsXG4gICAgICAgIGJhc2VZOiAtMC4xOCxcbiAgICAgICAgcGhhc2U6IGlkeCAqIDEuMyxcbiAgICAgICAgc3BlZWQ6IDEuNCArIChpZHggJSAzKSAqIDAuMjUsXG4gICAgICAgIHJvdFNwZWVkOiAoaWR4ICUgMiA9PT0gMCA/IDEgOiAtMSkgKiAwLjA2LFxuICAgICAgfSk7XG4gICAgfSk7XG4gIH1cblxuICBpZiAoY3JhdGVUZW1wbGF0ZSkge1xuICAgIGNvbnN0IGNyYXRlMSA9IGNyYXRlVGVtcGxhdGUuY2xvbmUodHJ1ZSk7XG4gICAgY3JhdGUxLnBvc2l0aW9uLnNldCgyLjM1LCBMRURHRV9ZLCA4LjIpO1xuICAgIGNyYXRlMS5yb3RhdGlvbi55ID0gLTAuMzg7XG4gICAgY3JhdGUxLnNjYWxlLnNldFNjYWxhcigxLjA1KTtcbiAgICBjcmF0ZTEudHJhdmVyc2UoKGMpID0+IHtcbiAgICAgIGlmICgoYyBhcyBUSFJFRS5NZXNoKS5pc01lc2gpIHtcbiAgICAgICAgYy5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgYy5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgIH1cbiAgICB9KTtcbiAgICBzY2VuZS5hZGQoY3JhdGUxKTtcblxuICAgIGNvbnN0IGNyYXRlMiA9IGNyYXRlVGVtcGxhdGUuY2xvbmUodHJ1ZSk7XG4gICAgY3JhdGUyLnBvc2l0aW9uLnNldCgtMi42NSwgTEVER0VfWSwgOC42KTtcbiAgICBjcmF0ZTIucm90YXRpb24ueSA9IDAuNTI7XG4gICAgY3JhdGUyLnNjYWxlLnNldFNjYWxhcigwLjk1KTtcbiAgICBjcmF0ZTIudHJhdmVyc2UoKGMpID0+IHtcbiAgICAgIGlmICgoYyBhcyBUSFJFRS5NZXNoKS5pc01lc2gpIHtcbiAgICAgICAgYy5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgYy5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgIH1cbiAgICB9KTtcbiAgICBzY2VuZS5hZGQoY3JhdGUyKTtcbiAgfVxuXG4gIC8vIC0tLSA2LiAzRCBBSU1JTkcgUkVUSUNMRSAmIFBBUkFCT0xJQyBBUkMgRE9UUyAtLS1cbiAgY29uc3QgcmV0aWNsZUdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHJldGljbGVHcm91cC5wb3NpdGlvbi5zZXQoMCwgV0FURVJfWSArIDAuMTIsIC0xNCk7XG4gIHNjZW5lLmFkZChyZXRpY2xlR3JvdXApO1xuXG4gIGNvbnN0IHJpbmdHZW8gPSBuZXcgVEhSRUUuUmluZ0dlb21ldHJ5KDEuMDUsIDEuNDIsIDI4KTtcbiAgcmluZ0dlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gIGNvbnN0IHJpbmdNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGZmZWIzYixcbiAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICBvcGFjaXR5OiAwLjkyLFxuICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gIH0pO1xuICBjb25zdCByZXRpY2xlUmluZyA9IG5ldyBUSFJFRS5NZXNoKHJpbmdHZW8sIHJpbmdNYXQpO1xuICByZXRpY2xlR3JvdXAuYWRkKHJldGljbGVSaW5nKTtcblxuICBjb25zdCBvdXRlckdlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMi4xNSwgMi4zOCwgMzIpO1xuICBvdXRlckdlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gIGNvbnN0IG91dGVyTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICBjb2xvcjogMHhmZjVhMWYsXG4gICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgb3BhY2l0eTogMC43MixcbiAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICB9KTtcbiAgY29uc3QgcmV0aWNsZU91dGVyID0gbmV3IFRIUkVFLk1lc2gob3V0ZXJHZW8sIG91dGVyTWF0KTtcbiAgcmV0aWNsZUdyb3VwLmFkZChyZXRpY2xlT3V0ZXIpO1xuXG4gIC8vIENlbnRlciBjcm9zc2hhaXIgZG90XG4gIGNvbnN0IGNlbnRlckRvdEdlbyA9IG5ldyBUSFJFRS5DaXJjbGVHZW9tZXRyeSgwLjMyLCAxNik7XG4gIGNlbnRlckRvdEdlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gIGNvbnN0IGNlbnRlckRvdCA9IG5ldyBUSFJFRS5NZXNoKFxuICAgIGNlbnRlckRvdEdlbyxcbiAgICBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZmZmZmLFxuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBvcGFjaXR5OiAwLjk1LFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgfSlcbiAgKTtcbiAgY2VudGVyRG90LnBvc2l0aW9uLnkgPSAwLjAyO1xuICByZXRpY2xlR3JvdXAuYWRkKGNlbnRlckRvdCk7XG5cbiAgLy8gUGFyYWJvbGljIHRyYWplY3RvcnkgcHJldmlldyBkb3RzIChJbnN0YW5jZWRNZXNoKVxuICBjb25zdCBBUkNfRE9UX0NPVU5UID0gMTI7XG4gIGNvbnN0IGRvdEdlbyA9IG5ldyBUSFJFRS5JY29zYWhlZHJvbkdlb21ldHJ5KDAuMTYsIDApO1xuICBjb25zdCBkb3RNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGZmZjA3YSxcbiAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICBvcGFjaXR5OiAwLjg1LFxuICB9KTtcbiAgY29uc3QgYXJjRG90cyA9IG5ldyBUSFJFRS5JbnN0YW5jZWRNZXNoKGRvdEdlbywgZG90TWF0LCBBUkNfRE9UX0NPVU5UKTtcbiAgYXJjRG90cy5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gIGNvbnN0IHRtcE1hdCA9IG5ldyBUSFJFRS5NYXRyaXg0KCk7XG4gIGNvbnN0IHRtcENvbG9yID0gbmV3IFRIUkVFLkNvbG9yKDB4ZmZmMDdhKTtcbiAgZm9yIChsZXQgaSA9IDA7IGkgPCBBUkNfRE9UX0NPVU5UOyBpKyspIHtcbiAgICB0bXBNYXQubWFrZVRyYW5zbGF0aW9uKDAsIC0xMDAsIDApO1xuICAgIGFyY0RvdHMuc2V0TWF0cml4QXQoaSwgdG1wTWF0KTtcbiAgICBhcmNEb3RzLnNldENvbG9yQXQoaSwgdG1wQ29sb3IpO1xuICB9XG4gIGFyY0RvdHMuaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICBpZiAoYXJjRG90cy5pbnN0YW5jZUNvbG9yKSBhcmNEb3RzLmluc3RhbmNlQ29sb3IubmVlZHNVcGRhdGUgPSB0cnVlO1xuICBzY2VuZS5hZGQoYXJjRG90cyk7XG5cbiAgY29uc3QgZHVtbXkgPSBuZXcgVEhSRUUuT2JqZWN0M0QoKTtcblxuICBmdW5jdGlvbiB1cGRhdGVDYW1lcmFGcmFtaW5nKCkge1xuICAgIGNvbnN0IHcgPSB3aW5kb3cuaW5uZXJXaWR0aDtcbiAgICBjb25zdCBoID0gTWF0aC5tYXgoMSwgd2luZG93LmlubmVySGVpZ2h0KTtcbiAgICBjb25zdCBhc3BlY3QgPSB3IC8gaDtcbiAgICBjYW1lcmEuYXNwZWN0ID0gYXNwZWN0O1xuICAgIC8vIFNsaWdodGx5IHdpZGVyIEZPViBvbiBwb3J0cmFpdCBwaG9uZXMgc28gdGhlIGZ1bGwgYmF5IHN0YXlzIHJlYWRhYmxlXG4gICAgY2FtZXJhLmZvdiA9IGFzcGVjdCA8IDAuODUgPyA2NCA6IGFzcGVjdCA8IDEuMTUgPyA1NyA6IDUwO1xuICAgIGNhbWVyYS51cGRhdGVQcm9qZWN0aW9uTWF0cml4KCk7XG4gIH1cbiAgdXBkYXRlQ2FtZXJhRnJhbWluZygpO1xuXG4gIGZ1bmN0aW9uIHJlc2l6ZSgpIHtcbiAgICBjb25zdCB3ID0gd2luZG93LmlubmVyV2lkdGg7XG4gICAgY29uc3QgaCA9IE1hdGgubWF4KDEsIHdpbmRvdy5pbm5lckhlaWdodCk7XG4gICAgcmVuZGVyZXIuc2V0UGl4ZWxSYXRpbyhNYXRoLm1pbih3aW5kb3cuZGV2aWNlUGl4ZWxSYXRpbyB8fCAxLCAxLjUpKTtcbiAgICByZW5kZXJlci5zZXRTaXplKHcsIGgsIGZhbHNlKTtcbiAgICBjb21wb3Nlci5zZXRTaXplKHcsIGgpO1xuICAgIGJsb29tUGFzcy5zZXRTaXplKE1hdGguZmxvb3IodyAqIDAuNSksIE1hdGguZmxvb3IoaCAqIDAuNSkpO1xuICAgIHVwZGF0ZUNhbWVyYUZyYW1pbmcoKTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHVwZGF0ZShkdDogbnVtYmVyLCBlbGFwc2VkOiBudW1iZXIsIHNoYWtlSW50ZW5zaXR5OiBudW1iZXIsIGZvdktpY2s6IG51bWJlcikge1xuICAgIHdhdGVyTWF0ZXJpYWwudW5pZm9ybXMudVRpbWUudmFsdWUgPSBlbGFwc2VkO1xuXG4gICAgLy8gR2VudGxlIGJvYmJpbmcgaWNlIGZsb2VzXG4gICAgZm9yIChjb25zdCBmIG9mIGZsb2F0aW5nRmxvZXMpIHtcbiAgICAgIGYubWVzaC5wb3NpdGlvbi55ID0gZi5iYXNlWSArIE1hdGguc2luKGVsYXBzZWQgKiBmLnNwZWVkICsgZi5waGFzZSkgKiAwLjE0O1xuICAgICAgZi5tZXNoLnJvdGF0aW9uLnogPSBNYXRoLnNpbihlbGFwc2VkICogZi5zcGVlZCAqIDAuNyArIGYucGhhc2UpICogMC4wMzU7XG4gICAgICBmLm1lc2gucm90YXRpb24ueSArPSBmLnJvdFNwZWVkICogZHQ7XG4gICAgfVxuXG4gICAgLy8gUHVsc2UgYWltaW5nIHJldGljbGVcbiAgICBjb25zdCBwdWxzZSA9IDEuMCArIE1hdGguc2luKGVsYXBzZWQgKiA3LjUpICogMC4wODtcbiAgICByZXRpY2xlUmluZy5zY2FsZS5zZXRTY2FsYXIocHVsc2UpO1xuICAgIHJldGljbGVPdXRlci5yb3RhdGlvbi55ID0gZWxhcHNlZCAqIDEuMTtcblxuICAgIC8vIENhbWVyYSBzaGFrZSAmIHB1bmNoeSBGT1Yga2lja1xuICAgIGNvbnN0IHN4ID0gKE1hdGguc2luKGVsYXBzZWQgKiA2My4wKSAqIDAuNjUgKyBNYXRoLmNvcyhlbGFwc2VkICogNDEuMCkgKiAwLjM1KSAqIHNoYWtlSW50ZW5zaXR5O1xuICAgIGNvbnN0IHN5ID0gKE1hdGguY29zKGVsYXBzZWQgKiA1Ny4wKSAqIDAuNjUgKyBNYXRoLnNpbihlbGFwc2VkICogMzcuMCkgKiAwLjM1KSAqIHNoYWtlSW50ZW5zaXR5O1xuICAgIGNhbWVyYS5wb3NpdGlvbi5zZXQoYmFzZUNhbVBvcy54ICsgc3gsIGJhc2VDYW1Qb3MueSArIHN5LCBiYXNlQ2FtUG9zLnopO1xuICAgIGNhbWVyYS5sb29rQXQoYmFzZUNhbVRhcmdldC54ICsgc3ggKiAwLjM1LCBiYXNlQ2FtVGFyZ2V0LnkgKyBzeSAqIDAuMzUsIGJhc2VDYW1UYXJnZXQueik7XG5cbiAgICBjb25zdCBhc3BlY3QgPSB3aW5kb3cuaW5uZXJXaWR0aCAvIE1hdGgubWF4KDEsIHdpbmRvdy5pbm5lckhlaWdodCk7XG4gICAgY29uc3QgYmFzZUZvdiA9IGFzcGVjdCA8IDAuODUgPyA2NCA6IGFzcGVjdCA8IDEuMTUgPyA1NyA6IDUwO1xuICAgIGNvbnN0IHRhcmdldEZvdiA9IGJhc2VGb3YgKyBmb3ZLaWNrO1xuICAgIGlmIChNYXRoLmFicyhjYW1lcmEuZm92IC0gdGFyZ2V0Rm92KSA+IDAuMDUpIHtcbiAgICAgIGNhbWVyYS5mb3YgPSB0YXJnZXRGb3Y7XG4gICAgICBjYW1lcmEudXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgIH1cbiAgfVxuXG4gIGZ1bmN0aW9uIHVwZGF0ZUFpbVZpc3VhbHMoXG4gICAgc3RhcnQ6IFRIUkVFLlZlY3RvcjMsXG4gICAgdGFyZ2V0OiBUSFJFRS5WZWN0b3IzLFxuICAgIGZsaWdodFRpbWU6IG51bWJlcixcbiAgICBncmF2aXR5OiBudW1iZXIsXG4gICAgcmVhZHlSYXRpbzogbnVtYmVyXG4gICkge1xuICAgIHJldGljbGVHcm91cC5wb3NpdGlvbi5zZXQodGFyZ2V0LngsIFdBVEVSX1kgKyAwLjE0LCB0YXJnZXQueik7XG4gICAgY29uc3QgcmluZ01hdFJlZiA9IHJldGljbGVSaW5nLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICAgIHJpbmdNYXRSZWYuY29sb3Iuc2V0SGV4KHJlYWR5UmF0aW8gPj0gMSA/IDB4ZmZlYjNiIDogMHg4ZGVhZmYpO1xuXG4gICAgY29uc3QgdnggPSAodGFyZ2V0LnggLSBzdGFydC54KSAvIGZsaWdodFRpbWU7XG4gICAgY29uc3QgdnogPSAodGFyZ2V0LnogLSBzdGFydC56KSAvIGZsaWdodFRpbWU7XG4gICAgY29uc3QgdnkgPSAodGFyZ2V0LnkgLSBzdGFydC55ICsgMC41ICogZ3Jhdml0eSAqIGZsaWdodFRpbWUgKiBmbGlnaHRUaW1lKSAvIGZsaWdodFRpbWU7XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IEFSQ19ET1RfQ09VTlQ7IGkrKykge1xuICAgICAgY29uc3QgZnJhYyA9IChpICsgMSkgLyAoQVJDX0RPVF9DT1VOVCArIDEpO1xuICAgICAgY29uc3QgdCA9IGZyYWMgKiBmbGlnaHRUaW1lO1xuICAgICAgY29uc3QgcHggPSBzdGFydC54ICsgdnggKiB0O1xuICAgICAgY29uc3QgcHkgPSBzdGFydC55ICsgdnkgKiB0IC0gMC41ICogZ3Jhdml0eSAqIHQgKiB0O1xuICAgICAgY29uc3QgcHogPSBzdGFydC56ICsgdnogKiB0O1xuICAgICAgY29uc3QgcyA9IDAuNjUgKyBNYXRoLnNpbihmcmFjICogTWF0aC5QSSkgKiAwLjY1O1xuICAgICAgZHVtbXkucG9zaXRpb24uc2V0KHB4LCBweSwgcHopO1xuICAgICAgZHVtbXkuc2NhbGUuc2V0U2NhbGFyKHMpO1xuICAgICAgZHVtbXkudXBkYXRlTWF0cml4KCk7XG4gICAgICBhcmNEb3RzLnNldE1hdHJpeEF0KGksIGR1bW15Lm1hdHJpeCk7XG4gICAgfVxuICAgIGFyY0RvdHMuaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICB9XG5cbiAgZnVuY3Rpb24gZGlzcG9zZSgpIHtcbiAgICBjb21wb3Nlci5kaXNwb3NlKCk7XG4gICAgcmVuZGVyZXIuZGlzcG9zZSgpO1xuICB9XG5cbiAgcmV0dXJuIHtcbiAgICByZW5kZXJlcixcbiAgICBjb21wb3NlcixcbiAgICBibG9vbVBhc3MsXG4gICAgc2NlbmUsXG4gICAgY2FtZXJhLFxuICAgIGJhc2VDYW1Qb3MsXG4gICAgYmFzZUNhbVRhcmdldCxcbiAgICB3YXRlck1hdGVyaWFsLFxuICAgIHJldGljbGVHcm91cCxcbiAgICByZXRpY2xlUmluZyxcbiAgICByZXRpY2xlT3V0ZXIsXG4gICAgYXJjRG90cyxcbiAgICBmbG9hdGluZ0Zsb2VzLFxuICAgIGdsYWNpZXJFZGdlTWVzaCxcbiAgICB1cGRhdGUsXG4gICAgdXBkYXRlQWltVmlzdWFscyxcbiAgICByZXNpemUsXG4gICAgZGlzcG9zZSxcbiAgfTtcbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5cbmludGVyZmFjZSBQYXJ0aWNsZSB7XG4gIGFjdGl2ZTogYm9vbGVhbjtcbiAgcG9zOiBUSFJFRS5WZWN0b3IzO1xuICB2ZWw6IFRIUkVFLlZlY3RvcjM7XG4gIGFnZTogbnVtYmVyO1xuICBtYXhBZ2U6IG51bWJlcjtcbiAgc3RhcnRTY2FsZTogbnVtYmVyO1xuICBlbmRTY2FsZTogbnVtYmVyO1xuICBncmF2aXR5OiBudW1iZXI7XG4gIGRyYWc6IG51bWJlcjtcbiAgcm90U3BlZWQ6IG51bWJlcjtcbiAgcm90OiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBTaG9ja3dhdmVSaW5nIHtcbiAgYWN0aXZlOiBib29sZWFuO1xuICBtZXNoOiBUSFJFRS5NZXNoO1xuICBtYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBhZ2U6IG51bWJlcjtcbiAgbWF4QWdlOiBudW1iZXI7XG4gIHN0YXJ0U2NhbGU6IG51bWJlcjtcbiAgZW5kU2NhbGU6IG51bWJlcjtcbn1cblxuaW50ZXJmYWNlIEZsYXNoTGlnaHQge1xuICBsaWdodDogVEhSRUUuUG9pbnRMaWdodDtcbiAgYWdlOiBudW1iZXI7XG4gIG1heEFnZTogbnVtYmVyO1xuICBwZWFrSW50ZW5zaXR5OiBudW1iZXI7XG59XG5cbmV4cG9ydCBjbGFzcyBWZnhTeXN0ZW0ge1xuICBwcml2YXRlIHJlYWRvbmx5IGZpcmVQb29sOiBQYXJ0aWNsZVtdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgc21va2VQb29sOiBQYXJ0aWNsZVtdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgc3BsYXNoUG9vbDogUGFydGljbGVbXSA9IFtdO1xuICBwcml2YXRlIHJlYWRvbmx5IGZpcmVJbnN0YW5jZWQ6IFRIUkVFLkluc3RhbmNlZE1lc2g7XG4gIHByaXZhdGUgcmVhZG9ubHkgc21va2VJbnN0YW5jZWQ6IFRIUkVFLkluc3RhbmNlZE1lc2g7XG4gIHByaXZhdGUgcmVhZG9ubHkgc3BsYXNoSW5zdGFuY2VkOiBUSFJFRS5JbnN0YW5jZWRNZXNoO1xuICBwcml2YXRlIHJlYWRvbmx5IHJpbmdzOiBTaG9ja3dhdmVSaW5nW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSBmbGFzaExpZ2h0czogRmxhc2hMaWdodFtdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgc25vd1BvaW50czogVEhSRUUuUG9pbnRzO1xuICBwcml2YXRlIHJlYWRvbmx5IHNub3dQb3NpdGlvbnM6IEZsb2F0MzJBcnJheTtcbiAgcHJpdmF0ZSByZWFkb25seSBkdW1teSA9IG5ldyBUSFJFRS5PYmplY3QzRCgpO1xuICBwcml2YXRlIHJlYWRvbmx5IGNvbG9yRmlyZUEgPSBuZXcgVEhSRUUuQ29sb3IoMHhmZmY1NmIpO1xuICBwcml2YXRlIHJlYWRvbmx5IGNvbG9yRmlyZUIgPSBuZXcgVEhSRUUuQ29sb3IoMHhmZjViMTIpO1xuICBwcml2YXRlIHJlYWRvbmx5IGNvbG9yU21va2VBID0gbmV3IFRIUkVFLkNvbG9yKDB4M2UzYjQ4KTtcbiAgcHJpdmF0ZSByZWFkb25seSBjb2xvclNtb2tlQiA9IG5ldyBUSFJFRS5Db2xvcigweDljYTRiMyk7XG4gIHByaXZhdGUgcmVhZG9ubHkgY29sb3JTcGxhc2hBID0gbmV3IFRIUkVFLkNvbG9yKDB4ZThmY2ZmKTtcbiAgcHJpdmF0ZSByZWFkb25seSBjb2xvclNwbGFzaEIgPSBuZXcgVEhSRUUuQ29sb3IoMHgyOGM3ZmYpO1xuICBwcml2YXRlIHJlYWRvbmx5IHRtcENvbG9yID0gbmV3IFRIUkVFLkNvbG9yKCk7XG5cbiAgcHJpdmF0ZSBmaXJlQ3Vyc29yID0gMDtcbiAgcHJpdmF0ZSBzbW9rZUN1cnNvciA9IDA7XG4gIHByaXZhdGUgc3BsYXNoQ3Vyc29yID0gMDtcbiAgcHJpdmF0ZSByaW5nQ3Vyc29yID0gMDtcbiAgcHJpdmF0ZSBsaWdodEN1cnNvciA9IDA7XG5cbiAgY29uc3RydWN0b3Ioc2NlbmU6IFRIUkVFLlNjZW5lKSB7XG4gICAgLy8gLS0tIDEuIENBUlRPT04gRklSRUJBTEwgLyBTUEFSSyBJTlNUQU5DRUQgUE9PTCAtLS1cbiAgICBjb25zdCBGSVJFX0NBUCA9IDE4MDtcbiAgICBjb25zdCBmaXJlR2VvID0gbmV3IFRIUkVFLkljb3NhaGVkcm9uR2VvbWV0cnkoMC41NSwgMCk7XG4gICAgY29uc3QgZmlyZU1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmZmZmYsXG4gICAgICB0b25lTWFwcGVkOiBmYWxzZSxcbiAgICB9KTtcbiAgICB0aGlzLmZpcmVJbnN0YW5jZWQgPSBuZXcgVEhSRUUuSW5zdGFuY2VkTWVzaChmaXJlR2VvLCBmaXJlTWF0LCBGSVJFX0NBUCk7XG4gICAgdGhpcy5maXJlSW5zdGFuY2VkLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcbiAgICB0aGlzLmluaXRQb29sKHRoaXMuZmlyZVBvb2wsIHRoaXMuZmlyZUluc3RhbmNlZCwgRklSRV9DQVAsIHRoaXMuY29sb3JGaXJlQSk7XG4gICAgc2NlbmUuYWRkKHRoaXMuZmlyZUluc3RhbmNlZCk7XG5cbiAgICAvLyAtLS0gMi4gQ0hVTktZIENBUlRPT04gU01PS0UgQ0xPVUQgSU5TVEFOQ0VEIFBPT0wgLS0tXG4gICAgY29uc3QgU01PS0VfQ0FQID0gMTQwO1xuICAgIGNvbnN0IHNtb2tlR2VvID0gbmV3IFRIUkVFLkRvZGVjYWhlZHJvbkdlb21ldHJ5KDAuNjIsIDApO1xuICAgIGNvbnN0IHNtb2tlTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmZmZmZixcbiAgICAgIHJvdWdobmVzczogMC45MixcbiAgICAgIG1ldGFsbmVzczogMC4wLFxuICAgICAgZmxhdFNoYWRpbmc6IHRydWUsXG4gICAgfSk7XG4gICAgdGhpcy5zbW9rZUluc3RhbmNlZCA9IG5ldyBUSFJFRS5JbnN0YW5jZWRNZXNoKHNtb2tlR2VvLCBzbW9rZU1hdCwgU01PS0VfQ0FQKTtcbiAgICB0aGlzLnNtb2tlSW5zdGFuY2VkLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcbiAgICB0aGlzLmluaXRQb29sKHRoaXMuc21va2VQb29sLCB0aGlzLnNtb2tlSW5zdGFuY2VkLCBTTU9LRV9DQVAsIHRoaXMuY29sb3JTbW9rZUEpO1xuICAgIHNjZW5lLmFkZCh0aGlzLnNtb2tlSW5zdGFuY2VkKTtcblxuICAgIC8vIC0tLSAzLiBXQVRFUiBTUExBU0ggLyBJQ0UgU0hBUkQgSU5TVEFOQ0VEIFBPT0wgLS0tXG4gICAgY29uc3QgU1BMQVNIX0NBUCA9IDE0MDtcbiAgICBjb25zdCBzcGxhc2hHZW8gPSBuZXcgVEhSRUUuT2N0YWhlZHJvbkdlb21ldHJ5KDAuMzIsIDApO1xuICAgIGNvbnN0IHNwbGFzaE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmZmZmYsXG4gICAgICByb3VnaG5lc3M6IDAuMjUsXG4gICAgICBtZXRhbG5lc3M6IDAuMDUsXG4gICAgICBmbGF0U2hhZGluZzogdHJ1ZSxcbiAgICB9KTtcbiAgICB0aGlzLnNwbGFzaEluc3RhbmNlZCA9IG5ldyBUSFJFRS5JbnN0YW5jZWRNZXNoKHNwbGFzaEdlbywgc3BsYXNoTWF0LCBTUExBU0hfQ0FQKTtcbiAgICB0aGlzLnNwbGFzaEluc3RhbmNlZC5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgdGhpcy5pbml0UG9vbCh0aGlzLnNwbGFzaFBvb2wsIHRoaXMuc3BsYXNoSW5zdGFuY2VkLCBTUExBU0hfQ0FQLCB0aGlzLmNvbG9yU3BsYXNoQSk7XG4gICAgc2NlbmUuYWRkKHRoaXMuc3BsYXNoSW5zdGFuY2VkKTtcblxuICAgIC8vIC0tLSA0LiBTSE9DS1dBVkUgUklOR1MgT04gV0FURVIgLS0tXG4gICAgY29uc3QgcmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC42NSwgMS4wLCAyNCk7XG4gICAgcmluZ0dlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAxNDsgaSsrKSB7XG4gICAgICBjb25zdCBtYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHhmZmU0NWUsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKHJpbmdHZW8sIG1hdCk7XG4gICAgICBtZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHNjZW5lLmFkZChtZXNoKTtcbiAgICAgIHRoaXMucmluZ3MucHVzaCh7XG4gICAgICAgIGFjdGl2ZTogZmFsc2UsXG4gICAgICAgIG1lc2gsXG4gICAgICAgIG1hdCxcbiAgICAgICAgYWdlOiAwLFxuICAgICAgICBtYXhBZ2U6IDAuNDUsXG4gICAgICAgIHN0YXJ0U2NhbGU6IDAuOCxcbiAgICAgICAgZW5kU2NhbGU6IDUuNSxcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIC8vIC0tLSA1LiBQT09MRUQgQUxXQVlTLVZJU0lCTEUgRVhQTE9TSU9OIExJR0hUUyAoQ2FwcGVkIGF0IDMsIHRvZ2dsZWQgdmlhIGludGVuc2l0eSA9IDApIC0tLVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMzsgaSsrKSB7XG4gICAgICBjb25zdCBsaWdodCA9IG5ldyBUSFJFRS5Qb2ludExpZ2h0KDB4ZmY4YzJiLCAwLCAyMiwgMS42KTtcbiAgICAgIGxpZ2h0LnBvc2l0aW9uLnNldCgwLCAtMTAsIDApO1xuICAgICAgbGlnaHQudmlzaWJsZSA9IHRydWU7XG4gICAgICBzY2VuZS5hZGQobGlnaHQpO1xuICAgICAgdGhpcy5mbGFzaExpZ2h0cy5wdXNoKHtcbiAgICAgICAgbGlnaHQsXG4gICAgICAgIGFnZTogMSxcbiAgICAgICAgbWF4QWdlOiAwLjM1LFxuICAgICAgICBwZWFrSW50ZW5zaXR5OiAzOCxcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIC8vIC0tLSA2LiBBTUJJRU5UIEFOVEFSQ1RJQyBTTk9XRkxBS0VTIC0tLVxuICAgIGNvbnN0IFNOT1dfQ09VTlQgPSAyMjA7XG4gICAgdGhpcy5zbm93UG9zaXRpb25zID0gbmV3IEZsb2F0MzJBcnJheShTTk9XX0NPVU5UICogMyk7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBTTk9XX0NPVU5UOyBpKyspIHtcbiAgICAgIHRoaXMuc25vd1Bvc2l0aW9uc1tpICogM10gPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA2MDtcbiAgICAgIHRoaXMuc25vd1Bvc2l0aW9uc1tpICogMyArIDFdID0gTWF0aC5yYW5kb20oKSAqIDI0O1xuICAgICAgdGhpcy5zbm93UG9zaXRpb25zW2kgKiAzICsgMl0gPSAtMzYgKyBNYXRoLnJhbmRvbSgpICogNTQ7XG4gICAgfVxuICAgIGNvbnN0IHNub3dHZW8gPSBuZXcgVEhSRUUuQnVmZmVyR2VvbWV0cnkoKTtcbiAgICBzbm93R2VvLnNldEF0dHJpYnV0ZSgncG9zaXRpb24nLCBuZXcgVEhSRUUuQnVmZmVyQXR0cmlidXRlKHRoaXMuc25vd1Bvc2l0aW9ucywgMykpO1xuICAgIGNvbnN0IHNub3dNYXQgPSBuZXcgVEhSRUUuUG9pbnRzTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZmZmZmLFxuICAgICAgc2l6ZTogMC4yMixcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC43MixcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIH0pO1xuICAgIHRoaXMuc25vd1BvaW50cyA9IG5ldyBUSFJFRS5Qb2ludHMoc25vd0dlbywgc25vd01hdCk7XG4gICAgc2NlbmUuYWRkKHRoaXMuc25vd1BvaW50cyk7XG4gIH1cblxuICBwcml2YXRlIGluaXRQb29sKFxuICAgIHBvb2w6IFBhcnRpY2xlW10sXG4gICAgaW5zdGFuY2VkOiBUSFJFRS5JbnN0YW5jZWRNZXNoLFxuICAgIGNhcDogbnVtYmVyLFxuICAgIGluaXRDb2xvcjogVEhSRUUuQ29sb3JcbiAgKSB7XG4gICAgY29uc3QgbSA9IG5ldyBUSFJFRS5NYXRyaXg0KCkubWFrZVRyYW5zbGF0aW9uKDAsIC0yMDAsIDApO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY2FwOyBpKyspIHtcbiAgICAgIHBvb2wucHVzaCh7XG4gICAgICAgIGFjdGl2ZTogZmFsc2UsXG4gICAgICAgIHBvczogbmV3IFRIUkVFLlZlY3RvcjMoMCwgLTIwMCwgMCksXG4gICAgICAgIHZlbDogbmV3IFRIUkVFLlZlY3RvcjMoKSxcbiAgICAgICAgYWdlOiAwLFxuICAgICAgICBtYXhBZ2U6IDAuNSxcbiAgICAgICAgc3RhcnRTY2FsZTogMSxcbiAgICAgICAgZW5kU2NhbGU6IDAsXG4gICAgICAgIGdyYXZpdHk6IDAsXG4gICAgICAgIGRyYWc6IDEsXG4gICAgICAgIHJvdFNwZWVkOiAwLFxuICAgICAgICByb3Q6IDAsXG4gICAgICB9KTtcbiAgICAgIGluc3RhbmNlZC5zZXRNYXRyaXhBdChpLCBtKTtcbiAgICAgIGluc3RhbmNlZC5zZXRDb2xvckF0KGksIGluaXRDb2xvcik7XG4gICAgfVxuICAgIGluc3RhbmNlZC5pbnN0YW5jZU1hdHJpeC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgaWYgKGluc3RhbmNlZC5pbnN0YW5jZUNvbG9yKSBpbnN0YW5jZWQuaW5zdGFuY2VDb2xvci5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gIH1cblxuICBwcml2YXRlIHNwYXduUGFydGljbGUoXG4gICAgcG9vbDogUGFydGljbGVbXSxcbiAgICBjdXJzb3JOYW1lOiAnZmlyZUN1cnNvcicgfCAnc21va2VDdXJzb3InIHwgJ3NwbGFzaEN1cnNvcicsXG4gICAgcG9zOiBUSFJFRS5WZWN0b3IzLFxuICAgIHZlbDogVEhSRUUuVmVjdG9yMyxcbiAgICBtYXhBZ2U6IG51bWJlcixcbiAgICBzdGFydFNjYWxlOiBudW1iZXIsXG4gICAgZW5kU2NhbGU6IG51bWJlcixcbiAgICBncmF2aXR5OiBudW1iZXIsXG4gICAgZHJhZzogbnVtYmVyXG4gICkge1xuICAgIGNvbnN0IGlkeCA9IHRoaXNbY3Vyc29yTmFtZV0gJSBwb29sLmxlbmd0aDtcbiAgICB0aGlzW2N1cnNvck5hbWVdID0gKGlkeCArIDEpICUgcG9vbC5sZW5ndGg7XG4gICAgY29uc3QgcCA9IHBvb2xbaWR4XTtcbiAgICBwLmFjdGl2ZSA9IHRydWU7XG4gICAgcC5wb3MuY29weShwb3MpO1xuICAgIHAudmVsLmNvcHkodmVsKTtcbiAgICBwLmFnZSA9IDA7XG4gICAgcC5tYXhBZ2UgPSBtYXhBZ2U7XG4gICAgcC5zdGFydFNjYWxlID0gc3RhcnRTY2FsZTtcbiAgICBwLmVuZFNjYWxlID0gZW5kU2NhbGU7XG4gICAgcC5ncmF2aXR5ID0gZ3Jhdml0eTtcbiAgICBwLmRyYWcgPSBkcmFnO1xuICAgIHAucm90ID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgIHAucm90U3BlZWQgPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA5O1xuICB9XG5cbiAgcHJpdmF0ZSBzcGF3blJpbmcoeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlciwgY29sb3JIZXg6IG51bWJlciwgc3RhcnRTY2FsZTogbnVtYmVyLCBlbmRTY2FsZTogbnVtYmVyLCBtYXhBZ2U6IG51bWJlcikge1xuICAgIGNvbnN0IHIgPSB0aGlzLnJpbmdzW3RoaXMucmluZ0N1cnNvciAlIHRoaXMucmluZ3MubGVuZ3RoXTtcbiAgICB0aGlzLnJpbmdDdXJzb3IgPSAodGhpcy5yaW5nQ3Vyc29yICsgMSkgJSB0aGlzLnJpbmdzLmxlbmd0aDtcbiAgICByLmFjdGl2ZSA9IHRydWU7XG4gICAgci5hZ2UgPSAwO1xuICAgIHIubWF4QWdlID0gbWF4QWdlO1xuICAgIHIuc3RhcnRTY2FsZSA9IHN0YXJ0U2NhbGU7XG4gICAgci5lbmRTY2FsZSA9IGVuZFNjYWxlO1xuICAgIHIubWF0LmNvbG9yLnNldEhleChjb2xvckhleCk7XG4gICAgci5tYXQub3BhY2l0eSA9IDAuOTI7XG4gICAgci5tZXNoLnBvc2l0aW9uLnNldCh4LCB5LCB6KTtcbiAgICByLm1lc2guc2NhbGUuc2V0U2NhbGFyKHN0YXJ0U2NhbGUpO1xuICAgIHIubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgfVxuXG4gIHByaXZhdGUgc3Bhd25GbGFzaCh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBwZWFrSW50ZW5zaXR5OiBudW1iZXIsIG1heEFnZTogbnVtYmVyKSB7XG4gICAgY29uc3QgZiA9IHRoaXMuZmxhc2hMaWdodHNbdGhpcy5saWdodEN1cnNvciAlIHRoaXMuZmxhc2hMaWdodHMubGVuZ3RoXTtcbiAgICB0aGlzLmxpZ2h0Q3Vyc29yID0gKHRoaXMubGlnaHRDdXJzb3IgKyAxKSAlIHRoaXMuZmxhc2hMaWdodHMubGVuZ3RoO1xuICAgIGYubGlnaHQucG9zaXRpb24uc2V0KHgsIHkgKyAxLjgsIHopO1xuICAgIGYuYWdlID0gMDtcbiAgICBmLm1heEFnZSA9IG1heEFnZTtcbiAgICBmLnBlYWtJbnRlbnNpdHkgPSBwZWFrSW50ZW5zaXR5O1xuICAgIGYubGlnaHQuaW50ZW5zaXR5ID0gcGVha0ludGVuc2l0eTtcbiAgfVxuXG4gIHB1YmxpYyBzcGF3bkJpZ0V4cGxvc2lvbih4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyKSB7XG4gICAgY29uc3Qgb3JpZ2luID0gbmV3IFRIUkVFLlZlY3RvcjMoeCwgTWF0aC5tYXgoMC40NSwgeSksIHopO1xuICAgIGNvbnN0IHZlbCA9IG5ldyBUSFJFRS5WZWN0b3IzKCk7XG5cbiAgICAvLyBCaWcgZmllcnkgY29yZSAmIGJ1cnN0aW5nIGNhcnRvb24gZmlyZWJhbGxzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAyNDsgaSsrKSB7XG4gICAgICBjb25zdCBhbmcgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgICBjb25zdCBzcGQgPSAyLjIgKyBNYXRoLnJhbmRvbSgpICogOS4wO1xuICAgICAgdmVsLnNldChNYXRoLmNvcyhhbmcpICogc3BkLCAzLjggKyBNYXRoLnJhbmRvbSgpICogOS4yLCBNYXRoLnNpbihhbmcpICogc3BkKTtcbiAgICAgIHRoaXMuc3Bhd25QYXJ0aWNsZShcbiAgICAgICAgdGhpcy5maXJlUG9vbCxcbiAgICAgICAgJ2ZpcmVDdXJzb3InLFxuICAgICAgICBvcmlnaW4sXG4gICAgICAgIHZlbCxcbiAgICAgICAgMC40MiArIE1hdGgucmFuZG9tKCkgKiAwLjI4LFxuICAgICAgICAxLjg1ICsgTWF0aC5yYW5kb20oKSAqIDEuMzUsXG4gICAgICAgIDAuMTgsXG4gICAgICAgIDkuNSxcbiAgICAgICAgMC45MlxuICAgICAgKTtcbiAgICB9XG5cbiAgICAvLyBUaGljayBiaWxsb3d5IGNhcnRvb24gc21va2UgcHVmZnMgcmlzaW5nIHVwd2FyZFxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTY7IGkrKykge1xuICAgICAgY29uc3QgYW5nID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgICAgY29uc3Qgc3BkID0gMS41ICsgTWF0aC5yYW5kb20oKSAqIDUuMjtcbiAgICAgIHZlbC5zZXQoTWF0aC5jb3MoYW5nKSAqIHNwZCwgNC4yICsgTWF0aC5yYW5kb20oKSAqIDYuMiwgTWF0aC5zaW4oYW5nKSAqIHNwZCk7XG4gICAgICB0aGlzLnNwYXduUGFydGljbGUoXG4gICAgICAgIHRoaXMuc21va2VQb29sLFxuICAgICAgICAnc21va2VDdXJzb3InLFxuICAgICAgICBvcmlnaW4sXG4gICAgICAgIHZlbCxcbiAgICAgICAgMC43MCArIE1hdGgucmFuZG9tKCkgKiAwLjQ1LFxuICAgICAgICAxLjE1ICsgTWF0aC5yYW5kb20oKSAqIDAuOSxcbiAgICAgICAgMi41LFxuICAgICAgICAtMS44LFxuICAgICAgICAwLjk0XG4gICAgICApO1xuICAgIH1cblxuICAgIC8vIFdhdGVyIHNwbGFzaCBmb3VudGFpbiBhcm91bmQgYmxhc3RcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDE0OyBpKyspIHtcbiAgICAgIGNvbnN0IGFuZyA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICAgIGNvbnN0IHNwZCA9IDMuNSArIE1hdGgucmFuZG9tKCkgKiA3LjU7XG4gICAgICB2ZWwuc2V0KE1hdGguY29zKGFuZykgKiBzcGQsIDUuNSArIE1hdGgucmFuZG9tKCkgKiA3LjAsIE1hdGguc2luKGFuZykgKiBzcGQpO1xuICAgICAgdGhpcy5zcGF3blBhcnRpY2xlKFxuICAgICAgICB0aGlzLnNwbGFzaFBvb2wsXG4gICAgICAgICdzcGxhc2hDdXJzb3InLFxuICAgICAgICBvcmlnaW4sXG4gICAgICAgIHZlbCxcbiAgICAgICAgMC41NSArIE1hdGgucmFuZG9tKCkgKiAwLjMsXG4gICAgICAgIDAuOTUgKyBNYXRoLnJhbmRvbSgpICogMC42LFxuICAgICAgICAwLjE1LFxuICAgICAgICAyMixcbiAgICAgICAgMC45OFxuICAgICAgKTtcbiAgICB9XG5cbiAgICB0aGlzLnNwYXduUmluZyh4LCAwLjE2LCB6LCAweGZmZTQ1ZSwgMS4wLCA2LjQsIDAuNDYpO1xuICAgIHRoaXMuc3Bhd25SaW5nKHgsIDAuMTIsIHosIDB4ZmY1YTFmLCAwLjYsIDUuMCwgMC4zOCk7XG4gICAgdGhpcy5zcGF3bkZsYXNoKHgsIHksIHosIDU4LCAwLjM2KTtcbiAgfVxuXG4gIHB1YmxpYyBzcGF3bk1pbmlFeHBsb3Npb24oeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlcikge1xuICAgIGNvbnN0IG9yaWdpbiA9IG5ldyBUSFJFRS5WZWN0b3IzKHgsIE1hdGgubWF4KDAuNCwgeSksIHopO1xuICAgIGNvbnN0IHZlbCA9IG5ldyBUSFJFRS5WZWN0b3IzKCk7XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDE0OyBpKyspIHtcbiAgICAgIGNvbnN0IGFuZyA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICAgIGNvbnN0IHNwZCA9IDIuMCArIE1hdGgucmFuZG9tKCkgKiA2LjI7XG4gICAgICB2ZWwuc2V0KE1hdGguY29zKGFuZykgKiBzcGQsIDMuMCArIE1hdGgucmFuZG9tKCkgKiA2LjYsIE1hdGguc2luKGFuZykgKiBzcGQpO1xuICAgICAgdGhpcy5zcGF3blBhcnRpY2xlKFxuICAgICAgICB0aGlzLmZpcmVQb29sLFxuICAgICAgICAnZmlyZUN1cnNvcicsXG4gICAgICAgIG9yaWdpbixcbiAgICAgICAgdmVsLFxuICAgICAgICAwLjM0ICsgTWF0aC5yYW5kb20oKSAqIDAuMjIsXG4gICAgICAgIDEuMzUgKyBNYXRoLnJhbmRvbSgpICogMC45LFxuICAgICAgICAwLjEyLFxuICAgICAgICA5LFxuICAgICAgICAwLjkxXG4gICAgICApO1xuICAgIH1cblxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgOTsgaSsrKSB7XG4gICAgICBjb25zdCBhbmcgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgICBjb25zdCBzcGQgPSAxLjAgKyBNYXRoLnJhbmRvbSgpICogMy41O1xuICAgICAgdmVsLnNldChNYXRoLmNvcyhhbmcpICogc3BkLCAzLjIgKyBNYXRoLnJhbmRvbSgpICogNC41LCBNYXRoLnNpbihhbmcpICogc3BkKTtcbiAgICAgIHRoaXMuc3Bhd25QYXJ0aWNsZShcbiAgICAgICAgdGhpcy5zbW9rZVBvb2wsXG4gICAgICAgICdzbW9rZUN1cnNvcicsXG4gICAgICAgIG9yaWdpbixcbiAgICAgICAgdmVsLFxuICAgICAgICAwLjUyICsgTWF0aC5yYW5kb20oKSAqIDAuMzIsXG4gICAgICAgIDAuODUgKyBNYXRoLnJhbmRvbSgpICogMC41NSxcbiAgICAgICAgMS43NSxcbiAgICAgICAgLTEuNCxcbiAgICAgICAgMC45NFxuICAgICAgKTtcbiAgICB9XG5cbiAgICB0aGlzLnNwYXduUmluZyh4LCAwLjE1LCB6LCAweGZmOWYxYywgMC42LCA0LjQsIDAuMzYpO1xuICAgIHRoaXMuc3Bhd25GbGFzaCh4LCB5LCB6LCAzNiwgMC4yNik7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25TcGxhc2goeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlciwgY291bnQgPSAxMCkge1xuICAgIGNvbnN0IG9yaWdpbiA9IG5ldyBUSFJFRS5WZWN0b3IzKHgsIE1hdGgubWF4KDAuMTUsIHkpLCB6KTtcbiAgICBjb25zdCB2ZWwgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY291bnQ7IGkrKykge1xuICAgICAgY29uc3QgYW5nID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgICAgY29uc3Qgc3BkID0gMS42ICsgTWF0aC5yYW5kb20oKSAqIDQuNjtcbiAgICAgIHZlbC5zZXQoTWF0aC5jb3MoYW5nKSAqIHNwZCwgNC4yICsgTWF0aC5yYW5kb20oKSAqIDUuMiwgTWF0aC5zaW4oYW5nKSAqIHNwZCk7XG4gICAgICB0aGlzLnNwYXduUGFydGljbGUoXG4gICAgICAgIHRoaXMuc3BsYXNoUG9vbCxcbiAgICAgICAgJ3NwbGFzaEN1cnNvcicsXG4gICAgICAgIG9yaWdpbixcbiAgICAgICAgdmVsLFxuICAgICAgICAwLjQ1ICsgTWF0aC5yYW5kb20oKSAqIDAuMjUsXG4gICAgICAgIDAuNzUgKyBNYXRoLnJhbmRvbSgpICogMC41LFxuICAgICAgICAwLjEsXG4gICAgICAgIDIwLFxuICAgICAgICAwLjk4XG4gICAgICApO1xuICAgIH1cbiAgICB0aGlzLnNwYXduUmluZyh4LCAwLjEzLCB6LCAweGQ4ZjhmZiwgMC41LCAzLjIsIDAuMzgpO1xuICB9XG5cbiAgcHVibGljIHNwYXduR3JlbmFkZVRyYWlsKHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpIHtcbiAgICBjb25zdCBvcmlnaW4gPSBuZXcgVEhSRUUuVmVjdG9yMyh4LCB5LCB6KTtcbiAgICBjb25zdCB2ZWwgPSBuZXcgVEhSRUUuVmVjdG9yMyhcbiAgICAgIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuOCxcbiAgICAgIDAuNSArIE1hdGgucmFuZG9tKCkgKiAwLjgsXG4gICAgICAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjhcbiAgICApO1xuICAgIHRoaXMuc3Bhd25QYXJ0aWNsZSh0aGlzLmZpcmVQb29sLCAnZmlyZUN1cnNvcicsIG9yaWdpbiwgdmVsLCAwLjE4LCAwLjMyLCAwLjA0LCAwLCAwLjk1KTtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGUoZHQ6IG51bWJlciwgZWxhcHNlZDogbnVtYmVyKSB7XG4gICAgdGhpcy51cGRhdGVQb29sKGR0LCB0aGlzLmZpcmVQb29sLCB0aGlzLmZpcmVJbnN0YW5jZWQsIHRoaXMuY29sb3JGaXJlQSwgdGhpcy5jb2xvckZpcmVCKTtcbiAgICB0aGlzLnVwZGF0ZVBvb2woZHQsIHRoaXMuc21va2VQb29sLCB0aGlzLnNtb2tlSW5zdGFuY2VkLCB0aGlzLmNvbG9yU21va2VBLCB0aGlzLmNvbG9yU21va2VCKTtcbiAgICB0aGlzLnVwZGF0ZVBvb2woZHQsIHRoaXMuc3BsYXNoUG9vbCwgdGhpcy5zcGxhc2hJbnN0YW5jZWQsIHRoaXMuY29sb3JTcGxhc2hBLCB0aGlzLmNvbG9yU3BsYXNoQik7XG5cbiAgICBmb3IgKGNvbnN0IHIgb2YgdGhpcy5yaW5ncykge1xuICAgICAgaWYgKCFyLmFjdGl2ZSkgY29udGludWU7XG4gICAgICByLmFnZSArPSBkdDtcbiAgICAgIGNvbnN0IHQgPSByLmFnZSAvIHIubWF4QWdlO1xuICAgICAgaWYgKHQgPj0gMSkge1xuICAgICAgICByLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICByLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc3QgZWFzZSA9IDEgLSBNYXRoLnBvdygxIC0gdCwgMyk7XG4gICAgICAgIHIubWVzaC5zY2FsZS5zZXRTY2FsYXIoci5zdGFydFNjYWxlICsgKHIuZW5kU2NhbGUgLSByLnN0YXJ0U2NhbGUpICogZWFzZSk7XG4gICAgICAgIHIubWF0Lm9wYWNpdHkgPSAoMSAtIHQpICogMC44NTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IGYgb2YgdGhpcy5mbGFzaExpZ2h0cykge1xuICAgICAgaWYgKGYuYWdlID49IGYubWF4QWdlKSB7XG4gICAgICAgIGlmIChmLmxpZ2h0LmludGVuc2l0eSAhPT0gMCkgZi5saWdodC5pbnRlbnNpdHkgPSAwO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIGYuYWdlICs9IGR0O1xuICAgICAgY29uc3QgdCA9IE1hdGgubWluKDEsIGYuYWdlIC8gZi5tYXhBZ2UpO1xuICAgICAgZi5saWdodC5pbnRlbnNpdHkgPSBmLnBlYWtJbnRlbnNpdHkgKiBNYXRoLnBvdygxIC0gdCwgMik7XG4gICAgfVxuXG4gICAgLy8gR2VudGxlIGZhbGxpbmcgQW50YXJjdGljIHNub3dcbiAgICBjb25zdCBhcnIgPSB0aGlzLnNub3dQb3NpdGlvbnM7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBhcnIubGVuZ3RoOyBpICs9IDMpIHtcbiAgICAgIGFycltpXSArPSBNYXRoLnNpbihlbGFwc2VkICogMC44ICsgaSkgKiAwLjQ1ICogZHQ7XG4gICAgICBhcnJbaSArIDFdIC09IDIuMSAqIGR0O1xuICAgICAgaWYgKGFycltpICsgMV0gPCAtMC41KSB7XG4gICAgICAgIGFycltpICsgMV0gPSAyMy41O1xuICAgICAgICBhcnJbaV0gPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA2MDtcbiAgICAgIH1cbiAgICB9XG4gICAgdGhpcy5zbm93UG9pbnRzLmdlb21ldHJ5LmF0dHJpYnV0ZXMucG9zaXRpb24ubmVlZHNVcGRhdGUgPSB0cnVlO1xuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVQb29sKFxuICAgIGR0OiBudW1iZXIsXG4gICAgcG9vbDogUGFydGljbGVbXSxcbiAgICBpbnN0YW5jZWQ6IFRIUkVFLkluc3RhbmNlZE1lc2gsXG4gICAgY29sb3JTdGFydDogVEhSRUUuQ29sb3IsXG4gICAgY29sb3JFbmQ6IFRIUkVFLkNvbG9yXG4gICkge1xuICAgIGxldCBkaXJ0eSA9IGZhbHNlO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcG9vbC5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgcCA9IHBvb2xbaV07XG4gICAgICBpZiAoIXAuYWN0aXZlKSBjb250aW51ZTtcbiAgICAgIGRpcnR5ID0gdHJ1ZTtcbiAgICAgIHAuYWdlICs9IGR0O1xuICAgICAgaWYgKHAuYWdlID49IHAubWF4QWdlKSB7XG4gICAgICAgIHAuYWN0aXZlID0gZmFsc2U7XG4gICAgICAgIHRoaXMuZHVtbXkucG9zaXRpb24uc2V0KDAsIC0yMDAsIDApO1xuICAgICAgICB0aGlzLmR1bW15LnNjYWxlLnNldFNjYWxhcigwLjAwMSk7XG4gICAgICAgIHRoaXMuZHVtbXkudXBkYXRlTWF0cml4KCk7XG4gICAgICAgIGluc3RhbmNlZC5zZXRNYXRyaXhBdChpLCB0aGlzLmR1bW15Lm1hdHJpeCk7XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuICAgICAgY29uc3QgdCA9IHAuYWdlIC8gcC5tYXhBZ2U7XG4gICAgICBwLnZlbC55IC09IHAuZ3Jhdml0eSAqIGR0O1xuICAgICAgY29uc3QgZGFtcGluZyA9IE1hdGgucG93KHAuZHJhZywgZHQgKiA2MCk7XG4gICAgICBwLnZlbC5tdWx0aXBseVNjYWxhcihkYW1waW5nKTtcbiAgICAgIHAucG9zLmFkZFNjYWxlZFZlY3RvcihwLnZlbCwgZHQpO1xuICAgICAgcC5yb3QgKz0gcC5yb3RTcGVlZCAqIGR0O1xuXG4gICAgICBjb25zdCBzID0gcC5zdGFydFNjYWxlICsgKHAuZW5kU2NhbGUgLSBwLnN0YXJ0U2NhbGUpICogdDtcbiAgICAgIHRoaXMuZHVtbXkucG9zaXRpb24uY29weShwLnBvcyk7XG4gICAgICB0aGlzLmR1bW15LnJvdGF0aW9uLnNldChwLnJvdCwgcC5yb3QgKiAwLjcsIDApO1xuICAgICAgdGhpcy5kdW1teS5zY2FsZS5zZXRTY2FsYXIoTWF0aC5tYXgoMC4wMSwgcykpO1xuICAgICAgdGhpcy5kdW1teS51cGRhdGVNYXRyaXgoKTtcbiAgICAgIGluc3RhbmNlZC5zZXRNYXRyaXhBdChpLCB0aGlzLmR1bW15Lm1hdHJpeCk7XG5cbiAgICAgIHRoaXMudG1wQ29sb3IuY29weShjb2xvclN0YXJ0KS5sZXJwKGNvbG9yRW5kLCB0KTtcbiAgICAgIGluc3RhbmNlZC5zZXRDb2xvckF0KGksIHRoaXMudG1wQ29sb3IpO1xuICAgIH1cbiAgICBpZiAoZGlydHkpIHtcbiAgICAgIGluc3RhbmNlZC5pbnN0YW5jZU1hdHJpeC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgICBpZiAoaW5zdGFuY2VkLmluc3RhbmNlQ29sb3IpIGluc3RhbmNlZC5pbnN0YW5jZUNvbG9yLm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB9XG4gIH1cbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBMRURHRV9GUk9OVF9aLCBQRU5HVUlOX1BPUywgV0FURVJfWSB9IGZyb20gJy4vc2NlbmUnO1xuaW1wb3J0IHR5cGUgeyBPcmNhVHlwZSB9IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgR1JFTkFERV9HUkFWSVRZID0gMzg7XG5cbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuLy8gMS4gUEVOR1VJTiBDT05UUk9MTEVSIChJZGxlIGJvdW5jZSwgYWltIHRyYWNraW5nLCB0aHJvdyBzd2luZywgZ3JlbmFkZSBpbiBoYW5kKVxuLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5leHBvcnQgY2xhc3MgUGVuZ3VpbkNvbnRyb2xsZXIge1xuICBwdWJsaWMgcmVhZG9ubHkgcm9vdDogVEhSRUUuR3JvdXA7XG4gIHByaXZhdGUgcmVhZG9ubHkgaGVhZFBpdm90OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHByaXZhdGUgcmVhZG9ubHkgbGVmdEZsaXBwZXI6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSByaWdodEZsaXBwZXI6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSBncmVuYWRlTW91bnQ6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSBoZWxkR3JlbmFkZTogVEhSRUUuT2JqZWN0M0Q7XG5cbiAgcHJpdmF0ZSB0aHJvd0FuaW1UaW1lciA9IDA7XG4gIHByaXZhdGUgcmVhZG9ubHkgdGhyb3dBbmltRHVyYXRpb24gPSAwLjI4O1xuICBwcml2YXRlIGN1cnJlbnRZYXcgPSAwO1xuICBwcml2YXRlIHRhcmdldFlhdyA9IDA7XG5cbiAgY29uc3RydWN0b3IocGVuZ3VpblNjZW5lOiBUSFJFRS5Hcm91cCwgZ3JlbmFkZVRlbXBsYXRlOiBUSFJFRS5Hcm91cCkge1xuICAgIHRoaXMucm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgIHRoaXMucm9vdC5wb3NpdGlvbi5jb3B5KFBFTkdVSU5fUE9TKTtcblxuICAgIGNvbnN0IG1vZGVsID0gcGVuZ3VpblNjZW5lLmNsb25lKHRydWUpO1xuICAgIG1vZGVsLnNjYWxlLnNldFNjYWxhcigxLjM4KTtcbiAgICBtb2RlbC50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICBpZiAoKG9iaiBhcyBUSFJFRS5NZXNoKS5pc01lc2gpIHtcbiAgICAgICAgb2JqLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICBvYmoucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICB9XG4gICAgfSk7XG4gICAgdGhpcy5yb290LmFkZChtb2RlbCk7XG5cbiAgICB0aGlzLmhlYWRQaXZvdCA9IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnSGVhZFBpdm90JykgPz8gbnVsbDtcbiAgICB0aGlzLmxlZnRGbGlwcGVyID0gbW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdMZWZ0RmxpcHBlclBpdm90JykgPz8gbnVsbDtcbiAgICB0aGlzLnJpZ2h0RmxpcHBlciA9IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnUmlnaHRGbGlwcGVyUGl2b3QnKSA/PyBudWxsO1xuICAgIHRoaXMuZ3JlbmFkZU1vdW50ID0gbW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdHcmVuYWRlTW91bnQnKSA/PyBudWxsO1xuXG4gICAgLy8gVmlzaWJsZSBzbm93LWdyZW5hZGUgaGVsZCBpbiB0aGUgcGVuZ3VpbidzIHJpZ2h0IGZsaXBwZXIhXG4gICAgdGhpcy5oZWxkR3JlbmFkZSA9IGdyZW5hZGVUZW1wbGF0ZS5jbG9uZSh0cnVlKTtcbiAgICB0aGlzLmhlbGRHcmVuYWRlLnNjYWxlLnNldFNjYWxhcigwLjY4KTtcbiAgICB0aGlzLmhlbGRHcmVuYWRlLnBvc2l0aW9uLnNldCgwLjA2LCAtMC4wNSwgLTAuMDYpO1xuICAgIGlmICh0aGlzLmdyZW5hZGVNb3VudCkge1xuICAgICAgdGhpcy5ncmVuYWRlTW91bnQuYWRkKHRoaXMuaGVsZEdyZW5hZGUpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmhlbGRHcmVuYWRlLnBvc2l0aW9uLnNldCgwLjg1LCAxLjM1LCAtMC4zNSk7XG4gICAgICB0aGlzLnJvb3QuYWRkKHRoaXMuaGVsZEdyZW5hZGUpO1xuICAgIH1cblxuICAgIC8vIEdyb3VuZGVkIGNvbnRhY3Qgc2hhZG93IGRlY2FsIGJlbmVhdGggdGhlIHBlbmd1aW5cbiAgICBjb25zdCBzaGFkb3dHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgyLjQsIDIuNCk7XG4gICAgc2hhZG93R2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBjb25zdCBzaGFkb3dNYXQgPSBuZXcgVEhSRUUuU2hhZGVyTWF0ZXJpYWwoe1xuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgIHBvbHlnb25PZmZzZXQ6IHRydWUsXG4gICAgICBwb2x5Z29uT2Zmc2V0RmFjdG9yOiAtMSxcbiAgICAgIHVuaWZvcm1zOiB7IHVPcGFjaXR5OiB7IHZhbHVlOiAwLjQyIH0gfSxcbiAgICAgIHZlcnRleFNoYWRlcjogYFxuICAgICAgICB2YXJ5aW5nIHZlYzIgdlV2O1xuICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgdlV2ID0gdXY7XG4gICAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3NpdGlvbiwgMS4wKTtcbiAgICAgICAgfVxuICAgICAgYCxcbiAgICAgIGZyYWdtZW50U2hhZGVyOiBgXG4gICAgICAgIHVuaWZvcm0gZmxvYXQgdU9wYWNpdHk7XG4gICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICBmbG9hdCBkID0gbGVuZ3RoKHZVdiAtIDAuNSkgKiAyLjA7XG4gICAgICAgICAgZmxvYXQgYWxwaGEgPSAoMS4wIC0gc21vb3Roc3RlcCgwLjE1LCAxLjAsIGQpKSAqIHVPcGFjaXR5O1xuICAgICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoMC4wMiwgMC4wOCwgMC4xOCwgYWxwaGEpO1xuICAgICAgICB9XG4gICAgICBgLFxuICAgIH0pO1xuICAgIGNvbnN0IHNoYWRvdyA9IG5ldyBUSFJFRS5NZXNoKHNoYWRvd0dlbywgc2hhZG93TWF0KTtcbiAgICBzaGFkb3cucG9zaXRpb24ueSA9IDAuMDQ7XG4gICAgdGhpcy5yb290LmFkZChzaGFkb3cpO1xuICB9XG5cbiAgcHVibGljIGFpbUF0KHRhcmdldFg6IG51bWJlciwgdGFyZ2V0WjogbnVtYmVyKSB7XG4gICAgY29uc3QgZHggPSB0YXJnZXRYIC0gdGhpcy5yb290LnBvc2l0aW9uLng7XG4gICAgY29uc3QgZHogPSB0YXJnZXRaIC0gdGhpcy5yb290LnBvc2l0aW9uLno7XG4gICAgLy8gTW9kZWwgZmFjZXMgLVogd2hlbiByb3RhdGlvbi55ID0gMFxuICAgIHRoaXMudGFyZ2V0WWF3ID0gTWF0aC5hdGFuMigtZHgsIC1keik7XG4gICAgdGhpcy50YXJnZXRZYXcgPSBNYXRoLm1heCgtMC45NSwgTWF0aC5taW4oMC45NSwgdGhpcy50YXJnZXRZYXcpKTtcbiAgfVxuXG4gIHB1YmxpYyB0cmlnZ2VyVGhyb3coKSB7XG4gICAgdGhpcy50aHJvd0FuaW1UaW1lciA9IHRoaXMudGhyb3dBbmltRHVyYXRpb247XG4gICAgdGhpcy5oZWxkR3JlbmFkZS52aXNpYmxlID0gZmFsc2U7XG4gIH1cblxuICBwdWJsaWMgZ2V0SGFuZFdvcmxkUG9zaXRpb24ob3V0OiBUSFJFRS5WZWN0b3IzKTogVEhSRUUuVmVjdG9yMyB7XG4gICAgdGhpcy5yb290LnVwZGF0ZU1hdHJpeFdvcmxkKHRydWUpO1xuICAgIGlmICh0aGlzLmdyZW5hZGVNb3VudCkge1xuICAgICAgdGhpcy5ncmVuYWRlTW91bnQuZ2V0V29ybGRQb3NpdGlvbihvdXQpO1xuICAgICAgb3V0LnkgKz0gMC4yNTtcbiAgICAgIHJldHVybiBvdXQ7XG4gICAgfVxuICAgIHJldHVybiBvdXQuc2V0KHRoaXMucm9vdC5wb3NpdGlvbi54ICsgMC44LCB0aGlzLnJvb3QucG9zaXRpb24ueSArIDEuOCwgdGhpcy5yb290LnBvc2l0aW9uLnogLSAwLjQpO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZShkdDogbnVtYmVyLCBlbGFwc2VkOiBudW1iZXIsIGNvb2xkb3duUmF0aW86IG51bWJlcikge1xuICAgIC8vIFNtb290aCB5YXcgdHJhY2tpbmcgdG93YXJkIGFpbSBwb2ludFxuICAgIHRoaXMuY3VycmVudFlhdyArPSAodGhpcy50YXJnZXRZYXcgLSB0aGlzLmN1cnJlbnRZYXcpICogTWF0aC5taW4oMSwgZHQgKiAxNCk7XG4gICAgdGhpcy5yb290LnJvdGF0aW9uLnkgPSB0aGlzLmN1cnJlbnRZYXc7XG5cbiAgICAvLyBFbmVyZ2V0aWMgY2FydG9vbiBpZGxlIGJvdW5jZVxuICAgIGNvbnN0IGJvdW5jZSA9IE1hdGguYWJzKE1hdGguc2luKGVsYXBzZWQgKiA0LjYpKTtcbiAgICBsZXQgc2NhbGVZID0gMS4wICsgYm91bmNlICogMC4wNDU7XG4gICAgbGV0IHNjYWxlWFogPSAxLjAgLSBib3VuY2UgKiAwLjAyNTtcbiAgICBsZXQgcG9zWSA9IFBFTkdVSU5fUE9TLnkgKyBib3VuY2UgKiAwLjA4O1xuXG4gICAgLy8gVGhyb3cgYW5pbWF0aW9uICh3aW5kLXVwIC0+IHdoaXAgZm9yd2FyZCAtPiBzcXVhc2ggcmVjb3ZlcnkpXG4gICAgaWYgKHRoaXMudGhyb3dBbmltVGltZXIgPiAwKSB7XG4gICAgICB0aGlzLnRocm93QW5pbVRpbWVyID0gTWF0aC5tYXgoMCwgdGhpcy50aHJvd0FuaW1UaW1lciAtIGR0KTtcbiAgICAgIGNvbnN0IHAgPSAxIC0gdGhpcy50aHJvd0FuaW1UaW1lciAvIHRoaXMudGhyb3dBbmltRHVyYXRpb247IC8vIDAgLT4gMVxuICAgICAgaWYgKHRoaXMucmlnaHRGbGlwcGVyKSB7XG4gICAgICAgIGlmIChwIDwgMC4yOCkge1xuICAgICAgICAgIC8vIFNuYXBweSB3aW5kdXAgYmFja1xuICAgICAgICAgIGNvbnN0IGsgPSBwIC8gMC4yODtcbiAgICAgICAgICB0aGlzLnJpZ2h0RmxpcHBlci5yb3RhdGlvbi54ID0gLTEuOSAqIGs7XG4gICAgICAgICAgdGhpcy5yaWdodEZsaXBwZXIucm90YXRpb24ueiA9IDAuNTUgKiBrO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIC8vIFdoaXAgZm9yd2FyZCBhbmQgcmV0dXJuXG4gICAgICAgICAgY29uc3QgayA9IChwIC0gMC4yOCkgLyAwLjcyO1xuICAgICAgICAgIGNvbnN0IHdoaXAgPSBNYXRoLnNpbihrICogTWF0aC5QSSk7XG4gICAgICAgICAgdGhpcy5yaWdodEZsaXBwZXIucm90YXRpb24ueCA9IC0xLjkgKiAoMSAtIGspICsgMi4zNSAqIHdoaXA7XG4gICAgICAgICAgdGhpcy5yaWdodEZsaXBwZXIucm90YXRpb24ueiA9IDAuMjUgKiAoMSAtIGspO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBpZiAodGhpcy5sZWZ0RmxpcHBlcikge1xuICAgICAgICB0aGlzLmxlZnRGbGlwcGVyLnJvdGF0aW9uLnggPSAtMC42ICogTWF0aC5zaW4ocCAqIE1hdGguUEkpO1xuICAgICAgICB0aGlzLmxlZnRGbGlwcGVyLnJvdGF0aW9uLnogPSAtMC4zNSAqIE1hdGguc2luKHAgKiBNYXRoLlBJKTtcbiAgICAgIH1cbiAgICAgIC8vIFJlY29pbCBzcXVhc2gtYW5kLXN0cmV0Y2hcbiAgICAgIGNvbnN0IHB1bmNoID0gTWF0aC5zaW4ocCAqIE1hdGguUEkpO1xuICAgICAgc2NhbGVZICs9IHB1bmNoICogMC4wOTtcbiAgICAgIHNjYWxlWFogLT0gcHVuY2ggKiAwLjA1O1xuICAgICAgcG9zWSArPSBwdW5jaCAqIDAuMTI7XG4gICAgfSBlbHNlIHtcbiAgICAgIC8vIFJlYWR5IHN0YW5jZSBob2xkaW5nIGdyZW5hZGUgdXAgc2xpZ2h0bHlcbiAgICAgIGlmICh0aGlzLnJpZ2h0RmxpcHBlcikge1xuICAgICAgICB0aGlzLnJpZ2h0RmxpcHBlci5yb3RhdGlvbi54ID0gLTAuODUgKyBNYXRoLnNpbihlbGFwc2VkICogNC42KSAqIDAuMTI7XG4gICAgICAgIHRoaXMucmlnaHRGbGlwcGVyLnJvdGF0aW9uLnogPSAwLjM1O1xuICAgICAgfVxuICAgICAgaWYgKHRoaXMubGVmdEZsaXBwZXIpIHtcbiAgICAgICAgdGhpcy5sZWZ0RmxpcHBlci5yb3RhdGlvbi54ID0gMC4xMiArIE1hdGguY29zKGVsYXBzZWQgKiA0LjYpICogMC4xO1xuICAgICAgICB0aGlzLmxlZnRGbGlwcGVyLnJvdGF0aW9uLnogPSAtMC4yMjtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBQb3AgbmV4dCBzbm93LWdyZW5hZGUgdmlzaWJseSBiYWNrIGludG8gaGFuZCBvbmNlIHJlYWR5XG4gICAgaWYgKGNvb2xkb3duUmF0aW8gPj0gMC42NSAmJiB0aGlzLnRocm93QW5pbVRpbWVyIDw9IDAuMDQpIHtcbiAgICAgIHRoaXMuaGVsZEdyZW5hZGUudmlzaWJsZSA9IHRydWU7XG4gICAgICBjb25zdCBwb3BTY2FsZSA9IE1hdGgubWluKDEsIChjb29sZG93blJhdGlvIC0gMC42NSkgLyAwLjM1KTtcbiAgICAgIHRoaXMuaGVsZEdyZW5hZGUuc2NhbGUuc2V0U2NhbGFyKDAuNjggKiAoMC40ICsgMC42ICogcG9wU2NhbGUpKTtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5oZWFkUGl2b3QpIHtcbiAgICAgIHRoaXMuaGVhZFBpdm90LnJvdGF0aW9uLnogPSBNYXRoLnNpbihlbGFwc2VkICogMi4zKSAqIDAuMDU7XG4gICAgICB0aGlzLmhlYWRQaXZvdC5yb3RhdGlvbi54ID0gLTAuMDYgKyBNYXRoLnNpbihlbGFwc2VkICogNC42KSAqIDAuMDM7XG4gICAgfVxuXG4gICAgdGhpcy5yb290LnBvc2l0aW9uLnkgPSBwb3NZO1xuICAgIHRoaXMucm9vdC5zY2FsZS5zZXQoc2NhbGVYWiwgc2NhbGVZLCBzY2FsZVhaKTtcbiAgfVxufVxuXG4vLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbi8vIDIuIEdSRU5BREUgJiBDTFVTVEVSIE1JTkktQk9NQiBTWVNURU1cbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuZXhwb3J0IGludGVyZmFjZSBHcmVuYWRlRW50aXR5IHtcbiAgYWN0aXZlOiBib29sZWFuO1xuICBpc0NsdXN0ZXI6IGJvb2xlYW47XG4gIG1lc2g6IFRIUkVFLk9iamVjdDNEO1xuICBwb3M6IFRIUkVFLlZlY3RvcjM7XG4gIHZlbDogVEhSRUUuVmVjdG9yMztcbiAgYWdlOiBudW1iZXI7XG4gIHRyYWlsQWNjdW06IG51bWJlcjtcbiAgYmxhc3RJZDogbnVtYmVyO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIERldG9uYXRpb25FdmVudCB7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIGlzQ2x1c3RlcjogYm9vbGVhbjtcbiAgcmFkaXVzOiBudW1iZXI7XG4gIGJsYXN0SWQ6IG51bWJlcjtcbiAgZGlyZWN0T3JjYUlkPzogbnVtYmVyO1xufVxuXG5leHBvcnQgY2xhc3MgR3JlbmFkZU1hbmFnZXIge1xuICBwcml2YXRlIHJlYWRvbmx5IHBvb2w6IEdyZW5hZGVFbnRpdHlbXSA9IFtdO1xuICBwcml2YXRlIG5leHRCbGFzdElkID0gMTtcblxuICBjb25zdHJ1Y3RvcihzY2VuZTogVEhSRUUuU2NlbmUsIGdyZW5hZGVUZW1wbGF0ZTogVEhSRUUuR3JvdXApIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDM2OyBpKyspIHtcbiAgICAgIGNvbnN0IG1lc2ggPSBncmVuYWRlVGVtcGxhdGUuY2xvbmUodHJ1ZSk7XG4gICAgICBtZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIG1lc2gudHJhdmVyc2UoKGMpID0+IHtcbiAgICAgICAgaWYgKChjIGFzIFRIUkVFLk1lc2gpLmlzTWVzaCkge1xuICAgICAgICAgIGMuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuICAgICAgc2NlbmUuYWRkKG1lc2gpO1xuICAgICAgdGhpcy5wb29sLnB1c2goe1xuICAgICAgICBhY3RpdmU6IGZhbHNlLFxuICAgICAgICBpc0NsdXN0ZXI6IGZhbHNlLFxuICAgICAgICBtZXNoLFxuICAgICAgICBwb3M6IG5ldyBUSFJFRS5WZWN0b3IzKCksXG4gICAgICAgIHZlbDogbmV3IFRIUkVFLlZlY3RvcjMoKSxcbiAgICAgICAgYWdlOiAwLFxuICAgICAgICB0cmFpbEFjY3VtOiAwLFxuICAgICAgICBibGFzdElkOiAwLFxuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIGdldCBhY3RpdmVDb3VudCgpOiBudW1iZXIge1xuICAgIGxldCBuID0gMDtcbiAgICBmb3IgKGNvbnN0IGcgb2YgdGhpcy5wb29sKSBpZiAoZy5hY3RpdmUpIG4rKztcbiAgICByZXR1cm4gbjtcbiAgfVxuXG4gIHB1YmxpYyBjbGVhckFsbCgpIHtcbiAgICBmb3IgKGNvbnN0IGcgb2YgdGhpcy5wb29sKSB7XG4gICAgICBnLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgZy5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgY29tcHV0ZUZsaWdodFRpbWUoc3RhcnQ6IFRIUkVFLlZlY3RvcjMsIHRhcmdldDogVEhSRUUuVmVjdG9yMyk6IG51bWJlciB7XG4gICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QodGFyZ2V0LnggLSBzdGFydC54LCB0YXJnZXQueiAtIHN0YXJ0LnopO1xuICAgIHJldHVybiBNYXRoLm1heCgwLjQ2LCBNYXRoLm1pbigwLjc2LCAwLjM4ICsgZGlzdCAqIDAuMDExKSk7XG4gIH1cblxuICBwdWJsaWMgbGF1bmNoTWFpbihzdGFydDogVEhSRUUuVmVjdG9yMywgdGFyZ2V0OiBUSFJFRS5WZWN0b3IzKTogbnVtYmVyIHtcbiAgICBjb25zdCBzbG90ID0gdGhpcy5wb29sLmZpbmQoKGcpID0+ICFnLmFjdGl2ZSk7XG4gICAgaWYgKCFzbG90KSByZXR1cm4gMDtcblxuICAgIGNvbnN0IGZsaWdodFRpbWUgPSB0aGlzLmNvbXB1dGVGbGlnaHRUaW1lKHN0YXJ0LCB0YXJnZXQpO1xuICAgIGNvbnN0IHZ4ID0gKHRhcmdldC54IC0gc3RhcnQueCkgLyBmbGlnaHRUaW1lO1xuICAgIGNvbnN0IHZ6ID0gKHRhcmdldC56IC0gc3RhcnQueikgLyBmbGlnaHRUaW1lO1xuICAgIGNvbnN0IHZ5ID0gKHRhcmdldC55IC0gc3RhcnQueSArIDAuNSAqIEdSRU5BREVfR1JBVklUWSAqIGZsaWdodFRpbWUgKiBmbGlnaHRUaW1lKSAvIGZsaWdodFRpbWU7XG5cbiAgICBzbG90LmFjdGl2ZSA9IHRydWU7XG4gICAgc2xvdC5pc0NsdXN0ZXIgPSBmYWxzZTtcbiAgICBzbG90LnBvcy5jb3B5KHN0YXJ0KTtcbiAgICBzbG90LnZlbC5zZXQodngsIHZ5LCB2eik7XG4gICAgc2xvdC5hZ2UgPSAwO1xuICAgIHNsb3QudHJhaWxBY2N1bSA9IDA7XG4gICAgc2xvdC5ibGFzdElkID0gdGhpcy5uZXh0Qmxhc3RJZCsrO1xuICAgIHNsb3QubWVzaC5zY2FsZS5zZXRTY2FsYXIoMS4wNSk7XG4gICAgc2xvdC5tZXNoLnBvc2l0aW9uLmNvcHkoc3RhcnQpO1xuICAgIHNsb3QubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICByZXR1cm4gZmxpZ2h0VGltZTtcbiAgfVxuXG4gIHB1YmxpYyBzcGF3bkNsdXN0ZXJCb21ibGV0cyh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBibGFzdElkOiBudW1iZXIpIHtcbiAgICBjb25zdCBiYXNlQW5nbGUgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAzOyBpKyspIHtcbiAgICAgIGNvbnN0IHNsb3QgPSB0aGlzLnBvb2wuZmluZCgoZykgPT4gIWcuYWN0aXZlKTtcbiAgICAgIGlmICghc2xvdCkgYnJlYWs7XG4gICAgICBjb25zdCBhbmdsZSA9IGJhc2VBbmdsZSArIChpICogTWF0aC5QSSAqIDIpIC8gMyArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuMjU7XG4gICAgICBjb25zdCBvdXRTcGVlZCA9IDYuOCArIE1hdGgucmFuZG9tKCkgKiAyLjQ7XG4gICAgICBjb25zdCB1cFNwZWVkID0gOC40ICsgTWF0aC5yYW5kb20oKSAqIDEuODtcblxuICAgICAgc2xvdC5hY3RpdmUgPSB0cnVlO1xuICAgICAgc2xvdC5pc0NsdXN0ZXIgPSB0cnVlO1xuICAgICAgc2xvdC5wb3Muc2V0KHgsIE1hdGgubWF4KDAuNTUsIHkgKyAwLjQpLCB6KTtcbiAgICAgIHNsb3QudmVsLnNldChNYXRoLmNvcyhhbmdsZSkgKiBvdXRTcGVlZCwgdXBTcGVlZCwgTWF0aC5zaW4oYW5nbGUpICogb3V0U3BlZWQpO1xuICAgICAgc2xvdC5hZ2UgPSAwO1xuICAgICAgc2xvdC50cmFpbEFjY3VtID0gMDtcbiAgICAgIHNsb3QuYmxhc3RJZCA9IGJsYXN0SWQ7XG4gICAgICBzbG90Lm1lc2guc2NhbGUuc2V0U2NhbGFyKDAuNzIpO1xuICAgICAgc2xvdC5tZXNoLnBvc2l0aW9uLmNvcHkoc2xvdC5wb3MpO1xuICAgICAgc2xvdC5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGUoXG4gICAgZHQ6IG51bWJlcixcbiAgICBjaGVja09yY2FEaXJlY3RIaXQ6IChwb3M6IFRIUkVFLlZlY3RvcjMsIHJhZGl1czogbnVtYmVyKSA9PiBudW1iZXIgfCB1bmRlZmluZWQsXG4gICAgb25UcmFpbDogKHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpID0+IHZvaWRcbiAgKTogRGV0b25hdGlvbkV2ZW50W10ge1xuICAgIGNvbnN0IGRldG9uYXRpb25zOiBEZXRvbmF0aW9uRXZlbnRbXSA9IFtdO1xuXG4gICAgZm9yIChjb25zdCBnIG9mIHRoaXMucG9vbCkge1xuICAgICAgaWYgKCFnLmFjdGl2ZSkgY29udGludWU7XG4gICAgICBnLmFnZSArPSBkdDtcbiAgICAgIGcudmVsLnkgLT0gR1JFTkFERV9HUkFWSVRZICogZHQ7XG4gICAgICBnLnBvcy5hZGRTY2FsZWRWZWN0b3IoZy52ZWwsIGR0KTtcbiAgICAgIGcubWVzaC5wb3NpdGlvbi5jb3B5KGcucG9zKTtcbiAgICAgIGcubWVzaC5yb3RhdGlvbi54ICs9IChnLmlzQ2x1c3RlciA/IDE0IDogMTApICogZHQ7XG4gICAgICBnLm1lc2gucm90YXRpb24ueiArPSAoZy5pc0NsdXN0ZXIgPyAxMSA6IDcpICogZHQ7XG5cbiAgICAgIGcudHJhaWxBY2N1bSArPSBkdDtcbiAgICAgIGlmIChnLnRyYWlsQWNjdW0gPj0gMC4wMzIpIHtcbiAgICAgICAgZy50cmFpbEFjY3VtID0gMDtcbiAgICAgICAgb25UcmFpbChnLnBvcy54LCBnLnBvcy55LCBnLnBvcy56KTtcbiAgICAgIH1cblxuICAgICAgLy8gQ2hlY2sgZGlyZWN0IGhpdCBvbiBhbiBvcmNhIChhZnRlciBhIGJyaWVmIGdyYWNlIHBlcmlvZCBmb3IgY2x1c3RlcnMpXG4gICAgICBsZXQgZGlyZWN0T3JjYUlkOiBudW1iZXIgfCB1bmRlZmluZWQ7XG4gICAgICBpZiAoIWcuaXNDbHVzdGVyIHx8IGcuYWdlID4gMC4xNCkge1xuICAgICAgICBkaXJlY3RPcmNhSWQgPSBjaGVja09yY2FEaXJlY3RIaXQoZy5wb3MsIGcuaXNDbHVzdGVyID8gMS4wIDogMS4zNSk7XG4gICAgICB9XG5cbiAgICAgIC8vIEltcGFjdCB3YXRlciBzdXJmYWNlIG9yIG9yY2EhXG4gICAgICBpZiAoZGlyZWN0T3JjYUlkICE9PSB1bmRlZmluZWQgfHwgZy5wb3MueSA8PSBXQVRFUl9ZICsgMC4yNSkge1xuICAgICAgICBnLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICBnLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICBjb25zdCBkZXRZID0gTWF0aC5tYXgoV0FURVJfWSArIDAuMjUsIGcucG9zLnkpO1xuICAgICAgICBkZXRvbmF0aW9ucy5wdXNoKHtcbiAgICAgICAgICB4OiBnLnBvcy54LFxuICAgICAgICAgIHk6IGRldFksXG4gICAgICAgICAgejogZy5wb3MueixcbiAgICAgICAgICBpc0NsdXN0ZXI6IGcuaXNDbHVzdGVyLFxuICAgICAgICAgIHJhZGl1czogZy5pc0NsdXN0ZXIgPyAzLjggOiA1LjIsXG4gICAgICAgICAgYmxhc3RJZDogZy5ibGFzdElkLFxuICAgICAgICAgIGRpcmVjdE9yY2FJZCxcbiAgICAgICAgfSk7XG4gICAgICAgIGlmICghZy5pc0NsdXN0ZXIpIHtcbiAgICAgICAgICB0aGlzLnNwYXduQ2x1c3RlckJvbWJsZXRzKGcucG9zLngsIGRldFksIGcucG9zLnosIGcuYmxhc3RJZCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICByZXR1cm4gZGV0b25hdGlvbnM7XG4gIH1cbn1cblxuLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4vLyAzLiBPUkNBIEVORU1ZIE1BTkFHRVIgKFdhdmVzLCBzd2ltbWluZyBwYXR0ZXJucywgaGl0IGZsYXNoLCBjYXJ0b29ueSBsYXVuY2gpXG4vLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbmV4cG9ydCBpbnRlcmZhY2UgT3JjYUVudGl0eSB7XG4gIGlkOiBudW1iZXI7XG4gIGFjdGl2ZTogYm9vbGVhbjtcbiAgZHlpbmc6IGJvb2xlYW47XG4gIHR5cGU6IE9yY2FUeXBlO1xuICBtZXNoOiBUSFJFRS5PYmplY3QzRDtcbiAgdGFpbFBpdm90OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHBvczogVEhSRUUuVmVjdG9yMztcbiAgdmVsOiBUSFJFRS5WZWN0b3IzO1xuICBocDogbnVtYmVyO1xuICBtYXhIcDogbnVtYmVyO1xuICBzcGVlZDogbnVtYmVyO1xuICBiYXNlWDogbnVtYmVyO1xuICB3ZWF2ZUFtcDogbnVtYmVyO1xuICB3ZWF2ZUZyZXE6IG51bWJlcjtcbiAgcGhhc2U6IG51bWJlcjtcbiAgaGl0UmFkaXVzOiBudW1iZXI7XG4gIHBvaW50czogbnVtYmVyO1xuICBmbGFzaFRpbWVyOiBudW1iZXI7XG4gIGRlYXRoVGltZXI6IG51bWJlcjtcbiAgc2NhbGU6IG51bWJlcjtcbiAgbWF0ZXJpYWxzOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbFtdO1xuICBiYXNlRW1pc3NpdmVIZXg6IG51bWJlcjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBPcmNhSGl0UmVzdWx0IHtcbiAgb3JjYUlkOiBudW1iZXI7XG4gIGtpbGxlZDogYm9vbGVhbjtcbiAgcG9pbnRzOiBudW1iZXI7XG4gIHR5cGU6IE9yY2FUeXBlO1xuICB4OiBudW1iZXI7XG4gIHk6IG51bWJlcjtcbiAgejogbnVtYmVyO1xuICBpc0xlYWRlckNoYWluOiBib29sZWFuO1xufVxuXG5leHBvcnQgY2xhc3MgT3JjYU1hbmFnZXIge1xuICBwcml2YXRlIHJlYWRvbmx5IHBvb2w6IE9yY2FFbnRpdHlbXSA9IFtdO1xuICBwcml2YXRlIG5leHRJZCA9IDE7XG5cbiAgY29uc3RydWN0b3Ioc2NlbmU6IFRIUkVFLlNjZW5lLCBvcmNhVGVtcGxhdGU6IFRIUkVFLkdyb3VwKSB7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAyNDsgaSsrKSB7XG4gICAgICBjb25zdCBtZXNoID0gb3JjYVRlbXBsYXRlLmNsb25lKHRydWUpO1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICBjb25zdCBtYXRlcmlhbHM6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsW10gPSBbXTtcbiAgICAgIG1lc2gudHJhdmVyc2UoKGMpID0+IHtcbiAgICAgICAgaWYgKChjIGFzIFRIUkVFLk1lc2gpLmlzTWVzaCkge1xuICAgICAgICAgIGNvbnN0IG0gPSBjIGFzIFRIUkVFLk1lc2g7XG4gICAgICAgICAgbS5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICBtLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIC8vIENsb25lIG1hdGVyaWFsIHBlciBwb29sZWQgb3JjYSBvbmNlIGF0IHN0YXJ0dXAgc28gaGl0IGZsYXNoZXMgZG9uJ3QgYWZmZWN0IG90aGVyc1xuICAgICAgICAgIGlmIChBcnJheS5pc0FycmF5KG0ubWF0ZXJpYWwpKSB7XG4gICAgICAgICAgICBtLm1hdGVyaWFsID0gbS5tYXRlcmlhbC5tYXAoKG1hdCkgPT4ge1xuICAgICAgICAgICAgICBjb25zdCBjbG9uZWQgPSAobWF0IGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKS5jbG9uZSgpO1xuICAgICAgICAgICAgICBtYXRlcmlhbHMucHVzaChjbG9uZWQpO1xuICAgICAgICAgICAgICByZXR1cm4gY2xvbmVkO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGNvbnN0IGNsb25lZCA9IChtLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKS5jbG9uZSgpO1xuICAgICAgICAgICAgbS5tYXRlcmlhbCA9IGNsb25lZDtcbiAgICAgICAgICAgIG1hdGVyaWFscy5wdXNoKGNsb25lZCk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHRhaWxQaXZvdCA9IG1lc2guZ2V0T2JqZWN0QnlOYW1lKCdUYWlsUGl2b3QnKSA/PyBudWxsO1xuICAgICAgc2NlbmUuYWRkKG1lc2gpO1xuXG4gICAgICB0aGlzLnBvb2wucHVzaCh7XG4gICAgICAgIGlkOiAwLFxuICAgICAgICBhY3RpdmU6IGZhbHNlLFxuICAgICAgICBkeWluZzogZmFsc2UsXG4gICAgICAgIHR5cGU6ICdzY291dCcsXG4gICAgICAgIG1lc2gsXG4gICAgICAgIHRhaWxQaXZvdCxcbiAgICAgICAgcG9zOiBuZXcgVEhSRUUuVmVjdG9yMygpLFxuICAgICAgICB2ZWw6IG5ldyBUSFJFRS5WZWN0b3IzKCksXG4gICAgICAgIGhwOiAxLFxuICAgICAgICBtYXhIcDogMSxcbiAgICAgICAgc3BlZWQ6IDQsXG4gICAgICAgIGJhc2VYOiAwLFxuICAgICAgICB3ZWF2ZUFtcDogMixcbiAgICAgICAgd2VhdmVGcmVxOiAxLjUsXG4gICAgICAgIHBoYXNlOiAwLFxuICAgICAgICBoaXRSYWRpdXM6IDIuMCxcbiAgICAgICAgcG9pbnRzOiAxMDAsXG4gICAgICAgIGZsYXNoVGltZXI6IDAsXG4gICAgICAgIGRlYXRoVGltZXI6IDAsXG4gICAgICAgIHNjYWxlOiAxLFxuICAgICAgICBtYXRlcmlhbHMsXG4gICAgICAgIGJhc2VFbWlzc2l2ZUhleDogMHgwMDAwMDAsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgZ2V0IGFjdGl2ZUxpdmluZ0NvdW50KCk6IG51bWJlciB7XG4gICAgbGV0IG4gPSAwO1xuICAgIGZvciAoY29uc3QgbyBvZiB0aGlzLnBvb2wpIGlmIChvLmFjdGl2ZSAmJiAhby5keWluZykgbisrO1xuICAgIHJldHVybiBuO1xuICB9XG5cbiAgcHVibGljIGdldExpdmluZ1Bvc2l0aW9ucygpOiBBcnJheTx7IGlkOiBudW1iZXI7IHg6IG51bWJlcjsgejogbnVtYmVyOyB0eXBlOiBPcmNhVHlwZSB9PiB7XG4gICAgY29uc3Qgb3V0OiBBcnJheTx7IGlkOiBudW1iZXI7IHg6IG51bWJlcjsgejogbnVtYmVyOyB0eXBlOiBPcmNhVHlwZSB9PiA9IFtdO1xuICAgIGZvciAoY29uc3QgbyBvZiB0aGlzLnBvb2wpIHtcbiAgICAgIGlmIChvLmFjdGl2ZSAmJiAhby5keWluZykge1xuICAgICAgICBvdXQucHVzaCh7IGlkOiBvLmlkLCB4OiBvLnBvcy54LCB6OiBvLnBvcy56LCB0eXBlOiBvLnR5cGUgfSk7XG4gICAgICB9XG4gICAgfVxuICAgIHJldHVybiBvdXQ7XG4gIH1cblxuICBwdWJsaWMgY2xlYXJBbGwoKSB7XG4gICAgZm9yIChjb25zdCBvIG9mIHRoaXMucG9vbCkge1xuICAgICAgby5hY3RpdmUgPSBmYWxzZTtcbiAgICAgIG8uZHlpbmcgPSBmYWxzZTtcbiAgICAgIG8ubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNwYXduKHR5cGU6IE9yY2FUeXBlLCB3YXZlOiBudW1iZXIpOiBib29sZWFuIHtcbiAgICBjb25zdCBvID0gdGhpcy5wb29sLmZpbmQoKGl0ZW0pID0+ICFpdGVtLmFjdGl2ZSk7XG4gICAgaWYgKCFvKSByZXR1cm4gZmFsc2U7XG5cbiAgICBjb25zdCB3YXZlQm9vc3QgPSAxICsgKHdhdmUgLSAxKSAqIDAuMDg1O1xuICAgIG8uaWQgPSB0aGlzLm5leHRJZCsrO1xuICAgIG8uYWN0aXZlID0gdHJ1ZTtcbiAgICBvLmR5aW5nID0gZmFsc2U7XG4gICAgby50eXBlID0gdHlwZTtcbiAgICBvLmZsYXNoVGltZXIgPSAwO1xuICAgIG8uZGVhdGhUaW1lciA9IDA7XG4gICAgby5waGFzZSA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcblxuICAgIGNvbnN0IHNwYXduWCA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDI4O1xuICAgIGNvbnN0IHNwYXduWiA9IC0zNSAtIE1hdGgucmFuZG9tKCkgKiA4O1xuICAgIG8uYmFzZVggPSBNYXRoLm1heCgtMTMsIE1hdGgubWluKDEzLCBzcGF3blgpKTtcbiAgICBvLnBvcy5zZXQoby5iYXNlWCwgV0FURVJfWSAtIDAuMzUsIHNwYXduWik7XG4gICAgby52ZWwuc2V0KDAsIDAsIDApO1xuXG4gICAgaWYgKHR5cGUgPT09ICdzY291dCcpIHtcbiAgICAgIG8uaHAgPSAxO1xuICAgICAgby5tYXhIcCA9IDE7XG4gICAgICBvLnNwZWVkID0gKDMuNiArIE1hdGgucmFuZG9tKCkgKiAwLjkpICogd2F2ZUJvb3N0O1xuICAgICAgby53ZWF2ZUFtcCA9IDIuNCArIE1hdGgucmFuZG9tKCkgKiAxLjQ7XG4gICAgICBvLndlYXZlRnJlcSA9IDEuMSArIE1hdGgucmFuZG9tKCkgKiAwLjQ7XG4gICAgICBvLnNjYWxlID0gMS4wNTtcbiAgICAgIG8uaGl0UmFkaXVzID0gMi4wNTtcbiAgICAgIG8ucG9pbnRzID0gMTAwO1xuICAgICAgby5iYXNlRW1pc3NpdmVIZXggPSAweDAwMDAwMDtcbiAgICB9IGVsc2UgaWYgKHR5cGUgPT09ICd3ZWF2ZXInKSB7XG4gICAgICBvLmhwID0gMTtcbiAgICAgIG8ubWF4SHAgPSAxO1xuICAgICAgby5zcGVlZCA9ICg0LjMgKyBNYXRoLnJhbmRvbSgpICogMC45KSAqIHdhdmVCb29zdDtcbiAgICAgIG8ud2VhdmVBbXAgPSA1LjAgKyBNYXRoLnJhbmRvbSgpICogMi4wO1xuICAgICAgby53ZWF2ZUZyZXEgPSAxLjggKyBNYXRoLnJhbmRvbSgpICogMC41O1xuICAgICAgby5zY2FsZSA9IDAuOTY7XG4gICAgICBvLmhpdFJhZGl1cyA9IDEuOTU7XG4gICAgICBvLnBvaW50cyA9IDE0MDtcbiAgICAgIG8uYmFzZUVtaXNzaXZlSGV4ID0gMHgwNTIwMzg7XG4gICAgfSBlbHNlIGlmICh0eXBlID09PSAnY2hhcmdlcicpIHtcbiAgICAgIG8uaHAgPSAyO1xuICAgICAgby5tYXhIcCA9IDI7XG4gICAgICBvLnNwZWVkID0gKDQuOSArIE1hdGgucmFuZG9tKCkgKiAwLjcpICogd2F2ZUJvb3N0O1xuICAgICAgby53ZWF2ZUFtcCA9IDAuODtcbiAgICAgIG8ud2VhdmVGcmVxID0gMC45O1xuICAgICAgby5zY2FsZSA9IDEuMjQ7XG4gICAgICBvLmhpdFJhZGl1cyA9IDIuMzU7XG4gICAgICBvLnBvaW50cyA9IDIyMDtcbiAgICAgIG8uYmFzZUVtaXNzaXZlSGV4ID0gMHgzYjA5MDQ7XG4gICAgfSBlbHNlIHtcbiAgICAgIC8vIFBvZCBsZWFkZXJcbiAgICAgIG8uaHAgPSAzO1xuICAgICAgby5tYXhIcCA9IDM7XG4gICAgICBvLnNwZWVkID0gKDMuMyArIE1hdGgucmFuZG9tKCkgKiAwLjUpICogd2F2ZUJvb3N0O1xuICAgICAgby53ZWF2ZUFtcCA9IDIuMDtcbiAgICAgIG8ud2VhdmVGcmVxID0gMC45O1xuICAgICAgby5zY2FsZSA9IDEuNTI7XG4gICAgICBvLmhpdFJhZGl1cyA9IDIuODU7XG4gICAgICBvLnBvaW50cyA9IDQwMDtcbiAgICAgIG8uYmFzZUVtaXNzaXZlSGV4ID0gMHgzYTI0MDA7XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBtYXQgb2Ygby5tYXRlcmlhbHMpIHtcbiAgICAgIG1hdC5lbWlzc2l2ZS5zZXRIZXgoby5iYXNlRW1pc3NpdmVIZXgpO1xuICAgICAgbWF0LmVtaXNzaXZlSW50ZW5zaXR5ID0gby5iYXNlRW1pc3NpdmVIZXggPT09IDAgPyAwIDogMC40NTtcbiAgICB9XG5cbiAgICBvLm1lc2gucG9zaXRpb24uY29weShvLnBvcyk7XG4gICAgby5tZXNoLnJvdGF0aW9uLnNldCgwLCBNYXRoLlBJLCAwKTsgLy8gRmFjaW5nICtaIHRvd2FyZCB0aGUgZ2xhY2llciBsZWRnZVxuICAgIG8ubWVzaC5zY2FsZS5zZXRTY2FsYXIoby5zY2FsZSk7XG4gICAgby5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgcHVibGljIGNoZWNrRGlyZWN0SGl0KHBvczogVEhSRUUuVmVjdG9yMywgcmFkaXVzOiBudW1iZXIpOiBudW1iZXIgfCB1bmRlZmluZWQge1xuICAgIGZvciAoY29uc3QgbyBvZiB0aGlzLnBvb2wpIHtcbiAgICAgIGlmICghby5hY3RpdmUgfHwgby5keWluZykgY29udGludWU7XG4gICAgICBjb25zdCBkeCA9IG8ucG9zLnggLSBwb3MueDtcbiAgICAgIGNvbnN0IGR6ID0gby5wb3MueiAtIHBvcy56O1xuICAgICAgY29uc3QgZHkgPSAoby5wb3MueSArIDAuODUgKiBvLnNjYWxlKSAtIHBvcy55O1xuICAgICAgY29uc3QgciA9IG8uaGl0UmFkaXVzICsgcmFkaXVzO1xuICAgICAgaWYgKGR4ICogZHggKyBkeiAqIGR6IDw9IHIgKiByICYmIE1hdGguYWJzKGR5KSA8PSAyLjEgKiBvLnNjYWxlKSB7XG4gICAgICAgIHJldHVybiBvLmlkO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gdW5kZWZpbmVkO1xuICB9XG5cbiAgcHVibGljIGFwcGx5Qmxhc3QoXG4gICAgYng6IG51bWJlcixcbiAgICBiejogbnVtYmVyLFxuICAgIHJhZGl1czogbnVtYmVyLFxuICAgIGRhbWFnZTogbnVtYmVyXG4gICk6IE9yY2FIaXRSZXN1bHRbXSB7XG4gICAgY29uc3QgaGl0czogT3JjYUhpdFJlc3VsdFtdID0gW107XG4gICAgZm9yIChjb25zdCBvIG9mIHRoaXMucG9vbCkge1xuICAgICAgaWYgKCFvLmFjdGl2ZSB8fCBvLmR5aW5nKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGR4ID0gby5wb3MueCAtIGJ4O1xuICAgICAgY29uc3QgZHogPSBvLnBvcy56IC0gYno7XG4gICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChkeCwgZHopO1xuICAgICAgaWYgKGRpc3QgPD0gcmFkaXVzICsgby5oaXRSYWRpdXMgKiAwLjcyKSB7XG4gICAgICAgIG8uaHAgLT0gZGFtYWdlO1xuICAgICAgICBvLmZsYXNoVGltZXIgPSAwLjE2O1xuICAgICAgICBjb25zdCBraWxsZWQgPSBvLmhwIDw9IDA7XG4gICAgICAgIGlmIChraWxsZWQpIHtcbiAgICAgICAgICBvLmR5aW5nID0gdHJ1ZTtcbiAgICAgICAgICBvLmRlYXRoVGltZXIgPSAwO1xuICAgICAgICAgIGNvbnN0IHB1c2hBbmcgPSBNYXRoLmF0YW4yKGR6LCBkeCk7XG4gICAgICAgICAgby52ZWwuc2V0KE1hdGguY29zKHB1c2hBbmcpICogNy41LCAxMy41ICsgTWF0aC5yYW5kb20oKSAqIDQsIE1hdGguc2luKHB1c2hBbmcpICogNy41IC0gMyk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgLy8gS25vY2tiYWNrIHNsaWdodGx5IGF3YXkgZnJvbSBsZWRnZVxuICAgICAgICAgIG8ucG9zLnogLT0gMS42O1xuICAgICAgICB9XG4gICAgICAgIGhpdHMucHVzaCh7XG4gICAgICAgICAgb3JjYUlkOiBvLmlkLFxuICAgICAgICAgIGtpbGxlZCxcbiAgICAgICAgICBwb2ludHM6IG8ucG9pbnRzLFxuICAgICAgICAgIHR5cGU6IG8udHlwZSxcbiAgICAgICAgICB4OiBvLnBvcy54LFxuICAgICAgICAgIHk6IG8ucG9zLnkgKyAxLjUgKiBvLnNjYWxlLFxuICAgICAgICAgIHo6IG8ucG9zLnosXG4gICAgICAgICAgaXNMZWFkZXJDaGFpbjoga2lsbGVkICYmIG8udHlwZSA9PT0gJ2xlYWRlcicsXG4gICAgICAgIH0pO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gaGl0cztcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGUoXG4gICAgZHQ6IG51bWJlcixcbiAgICBlbGFwc2VkOiBudW1iZXIsXG4gICAgb25CcmVhY2g6ICh4OiBudW1iZXIsIHo6IG51bWJlcikgPT4gdm9pZFxuICApIHtcbiAgICBmb3IgKGNvbnN0IG8gb2YgdGhpcy5wb29sKSB7XG4gICAgICBpZiAoIW8uYWN0aXZlKSBjb250aW51ZTtcblxuICAgICAgaWYgKG8uZHlpbmcpIHtcbiAgICAgICAgLy8gQ2FydG9vbnkgYmxhc3RlZCBsYXVuY2ggJiBmbGlwIGludG8gdGhlIHNreSFcbiAgICAgICAgby5kZWF0aFRpbWVyICs9IGR0O1xuICAgICAgICBvLnZlbC55IC09IDMyICogZHQ7XG4gICAgICAgIG8ucG9zLmFkZFNjYWxlZFZlY3RvcihvLnZlbCwgZHQpO1xuICAgICAgICBvLm1lc2gucG9zaXRpb24uY29weShvLnBvcyk7XG4gICAgICAgIG8ubWVzaC5yb3RhdGlvbi54ICs9IDcuNSAqIGR0O1xuICAgICAgICBvLm1lc2gucm90YXRpb24ueiArPSA1LjIgKiBkdDtcbiAgICAgICAgY29uc3Qgc2hyaW5rID0gTWF0aC5tYXgoMC4wMSwgMSAtIE1hdGgubWF4KDAsIG8uZGVhdGhUaW1lciAtIDAuNTUpICogMi4yKTtcbiAgICAgICAgby5tZXNoLnNjYWxlLnNldFNjYWxhcihvLnNjYWxlICogc2hyaW5rKTtcbiAgICAgICAgaWYgKG8uZGVhdGhUaW1lciA+PSAwLjk1IHx8IG8ucG9zLnkgPCAtNSkge1xuICAgICAgICAgIG8uYWN0aXZlID0gZmFsc2U7XG4gICAgICAgICAgby5keWluZyA9IGZhbHNlO1xuICAgICAgICAgIG8ubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG5cbiAgICAgIC8vIFN3aW1taW5nIG1vdGlvbiB0b3dhcmQgdGhlIGdsYWNpZXIgbGVkZ2UgKCtaKVxuICAgICAgY29uc3QgcHJldlggPSBvLnBvcy54O1xuICAgICAgY29uc3QgcHJldlogPSBvLnBvcy56O1xuXG4gICAgICBvLnBvcy56ICs9IG8uc3BlZWQgKiBkdDtcbiAgICAgIC8vIEdlbnRseSBmdW5uZWwgdG93YXJkIGNlbnRlciBhcyB0aGV5IGdldCBjbG9zZSB0byB0aGUgbGVkZ2VcbiAgICAgIGNvbnN0IGZ1bm5lbCA9IE1hdGgubWF4KDAuMzUsIDEgLSBNYXRoLm1heCgwLCAoby5wb3MueiArIDE4KSAvIDI2KSAqIDAuNTUpO1xuICAgICAgY29uc3QgdGFyZ2V0WCA9IG8uYmFzZVggKiBmdW5uZWwgKyBNYXRoLnNpbihlbGFwc2VkICogby53ZWF2ZUZyZXEgKyBvLnBoYXNlKSAqIG8ud2VhdmVBbXAgKiBmdW5uZWw7XG4gICAgICBvLnBvcy54ICs9ICh0YXJnZXRYIC0gby5wb3MueCkgKiBNYXRoLm1pbigxLCBkdCAqIDQuNSk7XG4gICAgICBvLnBvcy54ID0gTWF0aC5tYXgoLTE2LjUsIE1hdGgubWluKDE2LjUsIG8ucG9zLngpKTtcblxuICAgICAgLy8gQm9iYmluZyBpbiB0aGUgQW50YXJjdGljIHdhdmVzXG4gICAgICBjb25zdCBib2IgPSBNYXRoLnNpbihlbGFwc2VkICogNC44ICsgby5waGFzZSkgKiAwLjI0O1xuICAgICAgby5wb3MueSA9IFdBVEVSX1kgLSAwLjM2ICsgYm9iO1xuXG4gICAgICAvLyBPcmllbnQgYWxvbmcgdmVsb2NpdHkgdmVjdG9yIChtb2RlbCBmYWNlcyAtWiBhdCByb3QueSA9IDAsIHNvICtaIGlzIFBJKVxuICAgICAgY29uc3QgdnggPSBvLnBvcy54IC0gcHJldlg7XG4gICAgICBjb25zdCB2eiA9IE1hdGgubWF4KDAuMDAxLCBvLnBvcy56IC0gcHJldlopO1xuICAgICAgY29uc3QgaGVhZGluZyA9IE1hdGguYXRhbjIodngsIHZ6KTtcbiAgICAgIG8ubWVzaC5wb3NpdGlvbi5jb3B5KG8ucG9zKTtcbiAgICAgIG8ubWVzaC5yb3RhdGlvbi55ID0gTWF0aC5QSSArIGhlYWRpbmc7XG4gICAgICBvLm1lc2gucm90YXRpb24ueCA9IE1hdGguc2luKGVsYXBzZWQgKiA0LjggKyBvLnBoYXNlKSAqIDAuMTQ7XG4gICAgICBvLm1lc2gucm90YXRpb24ueiA9IC1oZWFkaW5nICogMC4zNTtcblxuICAgICAgLy8gRW5lcmdldGljIHRhaWwgZmx1a2Ugd2FnXG4gICAgICBpZiAoby50YWlsUGl2b3QpIHtcbiAgICAgICAgby50YWlsUGl2b3Qucm90YXRpb24ueCA9IE1hdGguc2luKGVsYXBzZWQgKiAxMS41ICsgby5waGFzZSkgKiAwLjQyO1xuICAgICAgfVxuXG4gICAgICAvLyBIaXQgZmxhc2ggdmlzdWFsIGZlZWRiYWNrXG4gICAgICBpZiAoby5mbGFzaFRpbWVyID4gMCkge1xuICAgICAgICBvLmZsYXNoVGltZXIgPSBNYXRoLm1heCgwLCBvLmZsYXNoVGltZXIgLSBkdCk7XG4gICAgICAgIGNvbnN0IGYgPSBvLmZsYXNoVGltZXIgLyAwLjE2O1xuICAgICAgICBmb3IgKGNvbnN0IG1hdCBvZiBvLm1hdGVyaWFscykge1xuICAgICAgICAgIG1hdC5lbWlzc2l2ZS5zZXRIZXgoZiA+IDAgPyAweGZmYWEzMyA6IG8uYmFzZUVtaXNzaXZlSGV4KTtcbiAgICAgICAgICBtYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSBmID4gMCA/IDEuOCAqIGYgOiAoby5iYXNlRW1pc3NpdmVIZXggPT09IDAgPyAwIDogMC40NSk7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgLy8gQnJlYWNoIGNoZWNrIHdoZW4gcmVhY2hpbmcgZ2xhY2llciBjbGlmZiFcbiAgICAgIGlmIChvLnBvcy56ID49IExFREdFX0ZST05UX1ogLSAxLjEpIHtcbiAgICAgICAgby5hY3RpdmUgPSBmYWxzZTtcbiAgICAgICAgby5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgb25CcmVhY2goby5wb3MueCwgTEVER0VfRlJPTlRfWiAtIDAuNik7XG4gICAgICB9XG4gICAgfVxuICB9XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHR5cGUgeyBHYW1lU3RhdGVTbmFwc2hvdCwgUG9wdXBFdmVudCB9IGZyb20gJy4vdHlwZXMnO1xuXG5pbnRlcmZhY2UgQWN0aXZlUG9wdXAge1xuICBlbDogSFRNTERpdkVsZW1lbnQ7XG4gIHdvcmxkUG9zOiBUSFJFRS5WZWN0b3IzO1xuICBhZ2U6IG51bWJlcjtcbiAgbWF4QWdlOiBudW1iZXI7XG59XG5cbmV4cG9ydCBjbGFzcyBIdWRDb250cm9sbGVyIHtcbiAgcHJpdmF0ZSByZWFkb25seSBodWRUb3AgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXRvcCcpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGh1ZEJvdHRvbSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtYm90dG9tJykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgaGVhcnRzUm93ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2hlYXJ0cy1yb3cnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSB3YXZlRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXdhdmUnKSBhcyBIVE1MU3BhbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgc2NvcmVFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtc2NvcmUnKSBhcyBIVE1MU3BhbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgY29tYm9CYWRnZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjb21iby1iYWRnZScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNvbWJvVGV4dCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjb21iby10ZXh0JykgYXMgSFRNTFNwYW5FbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNvbWJvQmFyRmlsbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjb21iby1iYXItZmlsbCcpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IHdhdmVCYW5uZXIgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnd2F2ZS1iYW5uZXInKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBwb3B1cHNMYXllciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdwb3B1cHMtbGF5ZXInKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSB0aXRsZU92ZXJsYXkgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndGl0bGUtb3ZlcmxheScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGdhbWVPdmVyT3ZlcmxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lb3Zlci1vdmVybGF5JykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgc3RhcnRCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnc3RhcnQtYnRuJykgYXMgSFRNTEJ1dHRvbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgcmVzdGFydEJ0biA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdyZXN0YXJ0LWJ0bicpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IG11dGVCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbXV0ZS1idG4nKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBjb250cm9sSGludCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjb250cm9sLWhpbnQnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSB0aXRsZVRpcEFpbSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0aXRsZS10aXAtYWltJykgYXMgSFRNTFNwYW5FbGVtZW50O1xuXG4gIHByaXZhdGUgcmVhZG9ubHkgZ29TY29yZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnby1zY29yZScpIGFzIEhUTUxTcGFuRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBnb0Jlc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tYmVzdCcpIGFzIEhUTUxTcGFuRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBnb1dhdmUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28td2F2ZScpIGFzIEhUTUxTcGFuRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBnb0NvbWJvID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dvLWNvbWJvJykgYXMgSFRNTFNwYW5FbGVtZW50O1xuXG4gIHByaXZhdGUgcmVhZG9ubHkgaGVhcnRFbHM6IEhUTUxTcGFuRWxlbWVudFtdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgcG9wdXBzOiBBY3RpdmVQb3B1cFtdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgcHJvalZlYyA9IG5ldyBUSFJFRS5WZWN0b3IzKCk7XG5cbiAgcHJpdmF0ZSBsYXN0Q29tYm8gPSAxO1xuICBwcml2YXRlIGJhbm5lclRpbWVyID0gMDtcbiAgcHJpdmF0ZSBoaW50RmFkZVRpbWVyID0gMDtcblxuICBjb25zdHJ1Y3RvcihcbiAgICBtYXhMaXZlczogbnVtYmVyLFxuICAgIG9uU3RhcnQ6ICgpID0+IHZvaWQsXG4gICAgb25SZXN0YXJ0OiAoKSA9PiB2b2lkLFxuICAgIG9uVG9nZ2xlTXV0ZTogKCkgPT4gYm9vbGVhblxuICApIHtcbiAgICAvLyBCdWlsZCBnbGFjaWVyIGludGVncml0eSBoZWFydHNcbiAgICB0aGlzLmhlYXJ0c1Jvdy5pbm5lckhUTUwgPSAnJztcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IG1heExpdmVzOyBpKyspIHtcbiAgICAgIGNvbnN0IHNwYW4gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgICBzcGFuLmNsYXNzTmFtZSA9ICdoZWFydC1waXAnO1xuICAgICAgc3Bhbi50ZXh0Q29udGVudCA9ICdcdTI3NDRcdUZFMEYnO1xuICAgICAgdGhpcy5oZWFydHNSb3cuYXBwZW5kQ2hpbGQoc3Bhbik7XG4gICAgICB0aGlzLmhlYXJ0RWxzLnB1c2goc3Bhbik7XG4gICAgfVxuXG4gICAgLy8gRGV2aWNlLWF3YXJlIGNvbnRyb2wgY29weVxuICAgIGNvbnN0IGlzVG91Y2ggPSB3aW5kb3cubWF0Y2hNZWRpYT8uKCcocG9pbnRlcjogY29hcnNlKScpLm1hdGNoZXM7XG4gICAgaWYgKGlzVG91Y2gpIHtcbiAgICAgIHRoaXMuY29udHJvbEhpbnQudGV4dENvbnRlbnQgPSAnVGFwIG9yIGRyYWcgb24gdGhlIHdhdGVyIHRvIGxvYiBjbHVzdGVyIHNub3ctZ3JlbmFkZXMhJztcbiAgICAgIHRoaXMudGl0bGVUaXBBaW0udGV4dENvbnRlbnQgPSAnXHVEODNDXHVERkFGIFRhcCAmIERyYWcgdG8gTG9iJztcbiAgICB9XG5cbiAgICB0aGlzLnN0YXJ0QnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgaWYgKHRoaXMuc3RhcnRCdG4uZGlzYWJsZWQpIHJldHVybjtcbiAgICAgIG9uU3RhcnQoKTtcbiAgICB9KTtcblxuICAgIHRoaXMucmVzdGFydEJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIG9uUmVzdGFydCgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tdXRlQnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKGUpID0+IHtcbiAgICAgIGUuc3RvcFByb3BhZ2F0aW9uKCk7XG4gICAgICBjb25zdCBtdXRlZCA9IG9uVG9nZ2xlTXV0ZSgpO1xuICAgICAgdGhpcy5zZXRNdXRlZEljb24obXV0ZWQpO1xuICAgIH0pO1xuICB9XG5cbiAgcHVibGljIHNldFJlYWR5KCkge1xuICAgIHRoaXMuc3RhcnRCdG4uZGlzYWJsZWQgPSBmYWxzZTtcbiAgICB0aGlzLnN0YXJ0QnRuLmRhdGFzZXQuZ2F0ZSA9ICdyZWFkeSc7XG4gICAgdGhpcy5zdGFydEJ0bi50ZXh0Q29udGVudCA9ICdQTEFZISc7XG4gIH1cblxuICBwdWJsaWMgc2V0TXV0ZWRJY29uKG11dGVkOiBib29sZWFuKSB7XG4gICAgdGhpcy5tdXRlQnRuLnRleHRDb250ZW50ID0gbXV0ZWQgPyAnXHVEODNEXHVERDA3JyA6ICdcdUQ4M0RcdUREMEEnO1xuICB9XG5cbiAgcHVibGljIHNob3dXYXZlQmFubmVyKHdhdmU6IG51bWJlciwgc3VidGl0bGU6IHN0cmluZykge1xuICAgIHRoaXMud2F2ZUJhbm5lci50ZXh0Q29udGVudCA9IGBXQVZFICR7d2F2ZX0gXHUyMDE0ICR7c3VidGl0bGV9YDtcbiAgICB0aGlzLndhdmVCYW5uZXIuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICAgIHRoaXMuYmFubmVyVGltZXIgPSAyLjE7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25Qb3B1cChldjogUG9wdXBFdmVudCkge1xuICAgIC8vIENhcCBhY3RpdmUgRE9NIHBvcHVwcyBmb3Igc21vb3RoIG1vYmlsZSBwZXJmb3JtYW5jZVxuICAgIGlmICh0aGlzLnBvcHVwcy5sZW5ndGggPj0gMTYpIHtcbiAgICAgIGNvbnN0IG9sZGVzdCA9IHRoaXMucG9wdXBzLnNoaWZ0KCk7XG4gICAgICBvbGRlc3Q/LmVsLnJlbW92ZSgpO1xuICAgIH1cbiAgICBjb25zdCBlbCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgIGVsLmNsYXNzTmFtZSA9IGV2LmtpbmQgPT09ICdjaGFpbicgPyAnc2NvcmUtcG9wdXAgY2hhaW4nIDogZXYua2luZCA9PT0gJ2JyZWFjaCcgPyAnc2NvcmUtcG9wdXAgYnJlYWNoJyA6ICdzY29yZS1wb3B1cCc7XG4gICAgZWwudGV4dENvbnRlbnQgPSBldi50ZXh0O1xuICAgIHRoaXMucG9wdXBzTGF5ZXIuYXBwZW5kQ2hpbGQoZWwpO1xuICAgIHRoaXMucG9wdXBzLnB1c2goe1xuICAgICAgZWwsXG4gICAgICB3b3JsZFBvczogbmV3IFRIUkVFLlZlY3RvcjMoZXYud29ybGRYLCBldi53b3JsZFksIGV2LndvcmxkWiksXG4gICAgICBhZ2U6IDAsXG4gICAgICBtYXhBZ2U6IGV2LmtpbmQgPT09ICdjaGFpbicgPyAxLjA1IDogMC44NSxcbiAgICB9KTtcbiAgfVxuXG4gIHB1YmxpYyByZXNldFJ1blVpKCkge1xuICAgIHRoaXMuaGludEZhZGVUaW1lciA9IDguMDtcbiAgICB0aGlzLmh1ZEJvdHRvbS5jbGFzc0xpc3QucmVtb3ZlKCdoaWRkZW4nKTtcbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5wb3B1cHMpIHAuZWwucmVtb3ZlKCk7XG4gICAgdGhpcy5wb3B1cHMubGVuZ3RoID0gMDtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGUoZHQ6IG51bWJlciwgc3RhdGU6IEdhbWVTdGF0ZVNuYXBzaG90LCBjYW1lcmE6IFRIUkVFLkNhbWVyYSkge1xuICAgIC8vIFNjcmVlbiB2aXNpYmlsaXR5XG4gICAgY29uc3QgaXNUaXRsZSA9IHN0YXRlLnNjcmVlbiA9PT0gJ3RpdGxlJztcbiAgICBjb25zdCBpc1BsYXlpbmcgPSBzdGF0ZS5zY3JlZW4gPT09ICdwbGF5aW5nJztcbiAgICBjb25zdCBpc092ZXIgPSBzdGF0ZS5zY3JlZW4gPT09ICdnYW1lb3Zlcic7XG5cbiAgICB0aGlzLnRpdGxlT3ZlcmxheS5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCAhaXNUaXRsZSk7XG4gICAgdGhpcy5nYW1lT3Zlck92ZXJsYXkuY2xhc3NMaXN0LnRvZ2dsZSgnaGlkZGVuJywgIWlzT3Zlcik7XG4gICAgdGhpcy5odWRUb3AuY2xhc3NMaXN0LnRvZ2dsZSgnaGlkZGVuJywgaXNUaXRsZSk7XG5cbiAgICBpZiAoaXNQbGF5aW5nKSB7XG4gICAgICBpZiAodGhpcy5oaW50RmFkZVRpbWVyID4gMCkge1xuICAgICAgICB0aGlzLmhpbnRGYWRlVGltZXIgLT0gZHQ7XG4gICAgICAgIGlmICh0aGlzLmhpbnRGYWRlVGltZXIgPD0gMCkge1xuICAgICAgICAgIHRoaXMuaHVkQm90dG9tLmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuaHVkQm90dG9tLmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgIH1cblxuICAgIC8vIFNjb3JlLCBXYXZlLCBIZWFydHNcbiAgICB0aGlzLnNjb3JlRWwudGV4dENvbnRlbnQgPSBzdGF0ZS5zY29yZS50b0xvY2FsZVN0cmluZygpO1xuICAgIHRoaXMud2F2ZUVsLnRleHRDb250ZW50ID0gU3RyaW5nKHN0YXRlLndhdmUpO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLmhlYXJ0RWxzLmxlbmd0aDsgaSsrKSB7XG4gICAgICB0aGlzLmhlYXJ0RWxzW2ldLmNsYXNzTGlzdC50b2dnbGUoJ2xvc3QnLCBpID49IHN0YXRlLmxpdmVzKTtcbiAgICB9XG5cbiAgICAvLyBDb21ibyBiYWRnZVxuICAgIGlmIChzdGF0ZS5jb21ibyA+PSAyICYmIHN0YXRlLmNvbWJvVGltZXIgPiAwICYmIGlzUGxheWluZykge1xuICAgICAgdGhpcy5jb21ib0JhZGdlLmNsYXNzTGlzdC5yZW1vdmUoJ2luYWN0aXZlJyk7XG4gICAgICB0aGlzLmNvbWJvVGV4dC50ZXh0Q29udGVudCA9IGB4JHtzdGF0ZS5jb21ib31gO1xuICAgICAgdGhpcy5jb21ib0JhckZpbGwuc3R5bGUudHJhbnNmb3JtID0gYHNjYWxlWCgke01hdGgubWF4KDAsIE1hdGgubWluKDEsIHN0YXRlLmNvbWJvVGltZXIgLyAzLjIpKX0pYDtcbiAgICAgIGlmIChzdGF0ZS5jb21ibyA+IHRoaXMubGFzdENvbWJvKSB7XG4gICAgICAgIHRoaXMuY29tYm9CYWRnZS5jbGFzc0xpc3QuYWRkKCdwb3AnKTtcbiAgICAgICAgc2V0VGltZW91dCgoKSA9PiB0aGlzLmNvbWJvQmFkZ2UuY2xhc3NMaXN0LnJlbW92ZSgncG9wJyksIDE1MCk7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuY29tYm9CYWRnZS5jbGFzc0xpc3QuYWRkKCdpbmFjdGl2ZScpO1xuICAgIH1cbiAgICB0aGlzLmxhc3RDb21ibyA9IHN0YXRlLmNvbWJvO1xuXG4gICAgLy8gR2FtZSBPdmVyIHN0YXRzXG4gICAgaWYgKGlzT3Zlcikge1xuICAgICAgdGhpcy5nb1Njb3JlLnRleHRDb250ZW50ID0gc3RhdGUuc2NvcmUudG9Mb2NhbGVTdHJpbmcoKTtcbiAgICAgIHRoaXMuZ29CZXN0LnRleHRDb250ZW50ID0gc3RhdGUuaGlnaFNjb3JlLnRvTG9jYWxlU3RyaW5nKCk7XG4gICAgICB0aGlzLmdvV2F2ZS50ZXh0Q29udGVudCA9IFN0cmluZyhzdGF0ZS53YXZlKTtcbiAgICAgIHRoaXMuZ29Db21iby50ZXh0Q29udGVudCA9IGB4JHtzdGF0ZS5tYXhDb21ib31gO1xuICAgIH1cblxuICAgIC8vIFdhdmUgYmFubmVyIHRpbWVyXG4gICAgaWYgKHRoaXMuYmFubmVyVGltZXIgPiAwKSB7XG4gICAgICB0aGlzLmJhbm5lclRpbWVyIC09IGR0O1xuICAgICAgaWYgKHRoaXMuYmFubmVyVGltZXIgPD0gMCkge1xuICAgICAgICB0aGlzLndhdmVCYW5uZXIuY2xhc3NMaXN0LnJlbW92ZSgndmlzaWJsZScpO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFVwZGF0ZSAzRC1wcm9qZWN0ZWQgZmxvYXRpbmcgc2NvcmUgcG9wdXBzXG4gICAgY29uc3QgdyA9IHdpbmRvdy5pbm5lcldpZHRoO1xuICAgIGNvbnN0IGggPSB3aW5kb3cuaW5uZXJIZWlnaHQ7XG4gICAgZm9yIChsZXQgaSA9IHRoaXMucG9wdXBzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICBjb25zdCBwID0gdGhpcy5wb3B1cHNbaV07XG4gICAgICBwLmFnZSArPSBkdDtcbiAgICAgIGlmIChwLmFnZSA+PSBwLm1heEFnZSkge1xuICAgICAgICBwLmVsLnJlbW92ZSgpO1xuICAgICAgICB0aGlzLnBvcHVwcy5zcGxpY2UoaSwgMSk7XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuICAgICAgY29uc3QgdCA9IHAuYWdlIC8gcC5tYXhBZ2U7XG4gICAgICB0aGlzLnByb2pWZWMuY29weShwLndvcmxkUG9zKTtcbiAgICAgIHRoaXMucHJvalZlYy55ICs9IHQgKiAyLjg7XG4gICAgICB0aGlzLnByb2pWZWMucHJvamVjdChjYW1lcmEpO1xuXG4gICAgICBjb25zdCBzeCA9ICh0aGlzLnByb2pWZWMueCAqIDAuNSArIDAuNSkgKiB3O1xuICAgICAgY29uc3Qgc3kgPSAoLXRoaXMucHJvalZlYy55ICogMC41ICsgMC41KSAqIGg7XG4gICAgICBjb25zdCBzY2FsZSA9IHQgPCAwLjE4ID8gMC42NSArICh0IC8gMC4xOCkgKiAwLjU1IDogMS4yIC0gdCAqIDAuMjU7XG4gICAgICBjb25zdCBvcGFjaXR5ID0gdCA+IDAuNjUgPyAxIC0gKHQgLSAwLjY1KSAvIDAuMzUgOiAxO1xuXG4gICAgICBwLmVsLnN0eWxlLmxlZnQgPSBgJHtzeH1weGA7XG4gICAgICBwLmVsLnN0eWxlLnRvcCA9IGAke3N5fXB4YDtcbiAgICAgIHAuZWwuc3R5bGUub3BhY2l0eSA9IFN0cmluZyhNYXRoLm1heCgwLCBvcGFjaXR5KSk7XG4gICAgICBwLmVsLnN0eWxlLnRyYW5zZm9ybSA9IGB0cmFuc2xhdGUoLTUwJSwgLTUwJSkgc2NhbGUoJHtzY2FsZS50b0ZpeGVkKDIpfSlgO1xuICAgIH1cbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB0eXBlIHsgRWZmZWN0Q29tcG9zZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvcG9zdHByb2Nlc3NpbmcvRWZmZWN0Q29tcG9zZXIuanMnO1xuXG5leHBvcnQgaW50ZXJmYWNlIFdhcm11cE9wdGlvbnMge1xuICByZW5kZXJlcjogVEhSRUUuV2ViR0xSZW5kZXJlcjtcbiAgc2NlbmU6IFRIUkVFLlNjZW5lO1xuICBjYW1lcmE6IFRIUkVFLkNhbWVyYTtcbiAgY29tcG9zZXI/OiBFZmZlY3RDb21wb3NlcjtcbiAgZGVmZXJyZWRPYmplY3RzPzogVEhSRUUuT2JqZWN0M0RbXTtcbiAgdGV4dHVyZXM/OiBUSFJFRS5UZXh0dXJlW107XG59XG5cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiB3YXJtdXBTaGFkZXJzKHtcbiAgcmVuZGVyZXIsXG4gIHNjZW5lLFxuICBjYW1lcmEsXG4gIGNvbXBvc2VyLFxuICBkZWZlcnJlZE9iamVjdHMgPSBbXSxcbiAgdGV4dHVyZXMgPSBbXSxcbn06IFdhcm11cE9wdGlvbnMpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc2F2ZWRTdGF0ZTogQXJyYXk8e1xuICAgIG9iajogVEhSRUUuT2JqZWN0M0Q7XG4gICAgdmlzaWJsZTogYm9vbGVhbjtcbiAgICBmcnVzdHVtQ3VsbGVkOiBib29sZWFuO1xuICB9PiA9IFtdO1xuXG4gIGNvbnN0IGxpdmVWaXNpYmxlTGlnaHRzID0gbmV3IFNldDxUSFJFRS5MaWdodD4oKTtcbiAgc2NlbmUudHJhdmVyc2VWaXNpYmxlKChvYmopID0+IHtcbiAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIGxpdmVWaXNpYmxlTGlnaHRzLmFkZChvYmopO1xuICB9KTtcblxuICBjb25zdCBzdGFnaW5nR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgc3RhZ2luZ0dyb3VwLm5hbWUgPSAnX1NoYWRlcldhcm11cFN0YWdpbmcnO1xuICBmb3IgKGNvbnN0IG9iaiBvZiBkZWZlcnJlZE9iamVjdHMpIHtcbiAgICBpZiAoIW9iai5wYXJlbnQpIHN0YWdpbmdHcm91cC5hZGQob2JqKTtcbiAgfVxuICBpZiAoc3RhZ2luZ0dyb3VwLmNoaWxkcmVuLmxlbmd0aCA+IDApIHNjZW5lLmFkZChzdGFnaW5nR3JvdXApO1xuXG4gIGNvbnN0IHByZXZUYXJnZXQgPSByZW5kZXJlci5nZXRSZW5kZXJUYXJnZXQoKTtcbiAgY29uc3QgdXNlc09mZnNjcmVlblBhc3MgPVxuICAgIGNvbXBvc2VyICE9PSB1bmRlZmluZWQgJiZcbiAgICBjb21wb3Nlci5wYXNzZXMuZmlsdGVyKChwYXNzKSA9PiBwYXNzLmVuYWJsZWQpLmxlbmd0aCA+IDE7XG5cbiAgdHJ5IHtcbiAgICBzY2VuZS50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIHtcbiAgICAgICAgaWYgKG9iai52aXNpYmxlICYmICFsaXZlVmlzaWJsZUxpZ2h0cy5oYXMob2JqKSkge1xuICAgICAgICAgIHNhdmVkU3RhdGUucHVzaCh7XG4gICAgICAgICAgICBvYmosXG4gICAgICAgICAgICB2aXNpYmxlOiBvYmoudmlzaWJsZSxcbiAgICAgICAgICAgIGZydXN0dW1DdWxsZWQ6IG9iai5mcnVzdHVtQ3VsbGVkLFxuICAgICAgICAgIH0pO1xuICAgICAgICAgIG9iai52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkNhbWVyYSkgcmV0dXJuO1xuICAgICAgaWYgKCFvYmoudmlzaWJsZSB8fCBvYmouZnJ1c3R1bUN1bGxlZCkge1xuICAgICAgICBzYXZlZFN0YXRlLnB1c2goe1xuICAgICAgICAgIG9iaixcbiAgICAgICAgICB2aXNpYmxlOiBvYmoudmlzaWJsZSxcbiAgICAgICAgICBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCxcbiAgICAgICAgfSk7XG4gICAgICAgIG9iai52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgb2JqLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcbiAgICAgIH1cbiAgICB9KTtcblxuICAgIGZvciAoY29uc3QgdGV4IG9mIHRleHR1cmVzKSByZW5kZXJlci5pbml0VGV4dHVyZSh0ZXgpO1xuXG4gICAgaWYgKHVzZXNPZmZzY3JlZW5QYXNzICYmIGNvbXBvc2VyKSB7XG4gICAgICByZW5kZXJlci5zZXRSZW5kZXJUYXJnZXQoY29tcG9zZXIucmVhZEJ1ZmZlcik7XG4gICAgfVxuICAgIGF3YWl0IHJlbmRlcmVyLmNvbXBpbGVBc3luYyhzY2VuZSwgY2FtZXJhKTtcbiAgICBpZiAodXNlc09mZnNjcmVlblBhc3MpIHJlbmRlcmVyLnNldFJlbmRlclRhcmdldChwcmV2VGFyZ2V0KTtcblxuICAgIGlmIChjb21wb3NlcikgY29tcG9zZXIucmVuZGVyKCk7XG4gICAgZWxzZSByZW5kZXJlci5yZW5kZXIoc2NlbmUsIGNhbWVyYSk7XG5cbiAgICBhd2FpdCBuZXcgUHJvbWlzZTx2b2lkPigocmVzb2x2ZSkgPT4gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKCgpID0+IHJlc29sdmUoKSkpO1xuICB9IGZpbmFsbHkge1xuICAgIGlmICh1c2VzT2Zmc2NyZWVuUGFzcykgcmVuZGVyZXIuc2V0UmVuZGVyVGFyZ2V0KHByZXZUYXJnZXQpO1xuICAgIGZvciAoY29uc3QgZW50cnkgb2Ygc2F2ZWRTdGF0ZSkge1xuICAgICAgZW50cnkub2JqLnZpc2libGUgPSBlbnRyeS52aXNpYmxlO1xuICAgICAgZW50cnkub2JqLmZydXN0dW1DdWxsZWQgPSBlbnRyeS5mcnVzdHVtQ3VsbGVkO1xuICAgIH1cbiAgICBpZiAoc3RhZ2luZ0dyb3VwLnBhcmVudCkge1xuICAgICAgZm9yIChjb25zdCBjaGlsZCBvZiBbLi4uc3RhZ2luZ0dyb3VwLmNoaWxkcmVuXSkgc3RhZ2luZ0dyb3VwLnJlbW92ZShjaGlsZCk7XG4gICAgICBzY2VuZS5yZW1vdmUoc3RhZ2luZ0dyb3VwKTtcbiAgICB9XG4gIH1cbn1cbiJdLAogICJtYXBwaW5ncyI6ICI7QUFBQSxZQUFZQSxZQUFXO0FBQ3ZCLFNBQVMsa0JBQWtCOzs7QUMyRDNCLElBQU0sMEJBQTBCO0FBR2hDLElBQU0sbUJBQW1CLG9CQUFJLFFBQTJCO0FBRXhELFNBQVMsZ0JBQThDO0FBQ3JELFNBQVEsV0FBK0M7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
