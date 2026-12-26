import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export const WATER_Y = 0;
export const LEDGE_Y = 3.2;
export const LEDGE_FRONT_Z = 5.0; // Water starts at z < 5.0, penguin stands around z = 7.4
export const PENGUIN_POS = new THREE.Vector3(0, LEDGE_Y, 7.6);

export const AIM_BOUNDS = {
  minX: -18,
  maxX: 18,
  minZ: -34,
  maxZ: 2.2,
};

export interface FloatingFloe {
  mesh: THREE.Object3D;
  baseY: number;
  phase: number;
  speed: number;
  rotSpeed: number;
}

export interface WorldScene {
  renderer: THREE.WebGLRenderer;
  composer: EffectComposer;
  bloomPass: UnrealBloomPass;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  baseCamPos: THREE.Vector3;
  baseCamTarget: THREE.Vector3;
  waterMaterial: THREE.ShaderMaterial;
  reticleGroup: THREE.Group;
  reticleRing: THREE.Mesh;
  reticleOuter: THREE.Mesh;
  arcDots: THREE.InstancedMesh;
  floatingFloes: FloatingFloe[];
  glacierEdgeMesh: THREE.Mesh;
  update(dt: number, elapsed: number, shakeIntensity: number, fovKick: number): void;
  updateAimVisuals(start: THREE.Vector3, target: THREE.Vector3, flightTime: number, gravity: number, readyRatio: number): void;
  resize(): void;
  dispose(): void;
}

export function createWorldScene(
  canvas: HTMLCanvasElement,
  icePropsScene: THREE.Group
): WorldScene {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x8be2ff, 0.0085);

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

  // Post-processing with disciplined selective bloom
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

  // --- 1. POLAR ATMOSPHERIC SKY DOME ---
  const skyGeo = new THREE.SphereGeometry(160, 24, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color('#1374d6') },
      uMid: { value: new THREE.Color('#47c4ff') },
      uHorizon: { value: new THREE.Color('#c4f4ff') },
      uGround: { value: new THREE.Color('#0c4c8a') },
      uSunDir: { value: new THREE.Vector3(0.45, 0.42, -0.78).normalize() },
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
    `,
  });
  const skyDome = new THREE.Mesh(skyGeo, skyMat);
  scene.add(skyDome);

  // --- 2. 3-POINT POLAR LIGHTING RIG ---
  const hemiLight = new THREE.HemisphereLight(0xd8f5ff, 0x1b6ca8, 1.35);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff6e5, 2.55);
  sunLight.position.set(18, 28, 16);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  sunLight.shadow.camera.near = 4;
  sunLight.shadow.camera.far = 70;
  sunLight.shadow.camera.left = -22;
  sunLight.shadow.camera.right = 22;
  sunLight.shadow.camera.top = 22;
  sunLight.shadow.camera.bottom = -22;
  sunLight.shadow.bias = -0.0008;
  scene.add(sunLight);

  const rimLight = new THREE.DirectionalLight(0x6be8ff, 0.75);
  rimLight.position.set(-16, 10, -24);
  scene.add(rimLight);

  // --- 3. STYLIZED ANIMATED LOW-POLY ANTARCTIC WATER ---
  const waterGeo = new THREE.PlaneGeometry(180, 150, 72, 64);
  waterGeo.rotateX(-Math.PI / 2);
  const waterMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uShallowColor: { value: new THREE.Color('#13c4f5') },
      uDeepColor: { value: new THREE.Color('#0758a8') },
      uFoamColor: { value: new THREE.Color('#e6fbff') },
      uSunDir: { value: new THREE.Vector3(0.45, 0.55, 0.45).normalize() },
      uFogColor: { value: new THREE.Color(0x8be2ff) },
      uFogDensity: { value: 0.0085 },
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
    `,
  });
  const waterMesh = new THREE.Mesh(waterGeo, waterMaterial);
  waterMesh.position.set(0, WATER_Y, -34);
  waterMesh.receiveShadow = true;
  scene.add(waterMesh);

  // --- 4. ANTARCTIC GLACIER LEDGE & CLIFF ---
  const ledgeGroup = new THREE.Group();
  scene.add(ledgeGroup);

  const snowMat = new THREE.MeshStandardMaterial({
    color: 0xbfe3f8,
    roughness: 0.8,
    metalness: 0.0,
    flatShading: true,
  });
  const glacierIceMat = new THREE.MeshStandardMaterial({
    color: 0x62d1f7,
    roughness: 0.28,
    metalness: 0.05,
    flatShading: true,
  });
  const deepIceMat = new THREE.MeshStandardMaterial({
    color: 0x2685bf,
    roughness: 0.35,
    metalness: 0.05,
    flatShading: true,
  });

  // Main glacier cliff slab (sculpted faceted geometry)
  const cliffGeo = new THREE.BoxGeometry(36, 4.2, 11.5, 14, 3, 5);
  const cliffPos = cliffGeo.attributes.position;
  for (let i = 0; i < cliffPos.count; i++) {
    const x = cliffPos.getX(i);
    const y = cliffPos.getY(i);
    const z = cliffPos.getZ(i);
    // Jagged front edge facing the water (local z near -5.75)
    if (z < -4.5) {
      const jag = Math.sin(x * 0.55) * 0.65 + Math.cos(x * 1.15) * 0.35;
      cliffPos.setZ(i, z + jag - (y < 0 ? 0.5 : 0));
    }
    // Slight undulating snow mounds on sides, keeping center flat where penguin stands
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

  // Crisp snow cap on top of the ledge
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

  // Flank glacier ridges framing the viewport edges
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

  // --- 5. PLACE BLENDER ICE PROPS (ICEBERGS, FLOES, GRENADE CRATE) ---
  const bergTemplate = icePropsScene.getObjectByName('Iceberg');
  const floeTemplate = icePropsScene.getObjectByName('IceFloe');
  const crateTemplate = icePropsScene.getObjectByName('GrenadeCrate');

  const floatingFloes: FloatingFloe[] = [];

  if (bergTemplate) {
    const bergPlacements = [
      { x: -34, z: -56, s: 3.1, ry: 0.4 },
      { x: -12, z: -64, s: 3.8, ry: 1.9 },
      { x: 16, z: -60, s: 3.4, ry: -0.8 },
      { x: 38, z: -52, s: 2.9, ry: 2.3 },
      { x: -46, z: -34, s: 2.4, ry: 1.1 },
      { x: 46, z: -32, s: 2.5, ry: -1.4 },
      { x: 0, z: -76, s: 4.6, ry: 0.2 },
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
      { x: 18.2, z: -11.0, s: 1.05 },
      { x: -22.0, z: -24.5, s: 1.35 },
      { x: 23.0, z: -26.0, s: 1.25 },
      { x: -14.0, z: -37.0, s: 1.4 },
      { x: 13.5, z: -39.0, s: 1.3 },
      { x: 0.5, z: -44.0, s: 1.55 },
    ];
    floePlacements.forEach((fp, idx) => {
      const f = floeTemplate.clone(true);
      f.position.set(fp.x, -0.18, fp.z);
      f.scale.setScalar(fp.s);
      f.rotation.y = idx * 1.15;
      f.traverse((c) => {
        if ((c as THREE.Mesh).isMesh) {
          c.receiveShadow = true;
        }
      });
      scene.add(f);
      floatingFloes.push({
        mesh: f,
        baseY: -0.18,
        phase: idx * 1.3,
        speed: 1.4 + (idx % 3) * 0.25,
        rotSpeed: (idx % 2 === 0 ? 1 : -1) * 0.06,
      });
    });
  }

  if (crateTemplate) {
    const crate1 = crateTemplate.clone(true);
    crate1.position.set(2.35, LEDGE_Y, 8.2);
    crate1.rotation.y = -0.38;
    crate1.scale.setScalar(1.05);
    crate1.traverse((c) => {
      if ((c as THREE.Mesh).isMesh) {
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
      if ((c as THREE.Mesh).isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    scene.add(crate2);
  }

  // --- 6. 3D AIMING RETICLE & PARABOLIC ARC DOTS ---
  const reticleGroup = new THREE.Group();
  reticleGroup.position.set(0, WATER_Y + 0.12, -14);
  scene.add(reticleGroup);

  const ringGeo = new THREE.RingGeometry(1.05, 1.42, 28);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0xffeb3b,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const reticleRing = new THREE.Mesh(ringGeo, ringMat);
  reticleGroup.add(reticleRing);

  const outerGeo = new THREE.RingGeometry(2.15, 2.38, 32);
  outerGeo.rotateX(-Math.PI / 2);
  const outerMat = new THREE.MeshBasicMaterial({
    color: 0xff5a1f,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const reticleOuter = new THREE.Mesh(outerGeo, outerMat);
  reticleGroup.add(reticleOuter);

  // Center crosshair dot
  const centerDotGeo = new THREE.CircleGeometry(0.32, 16);
  centerDotGeo.rotateX(-Math.PI / 2);
  const centerDot = new THREE.Mesh(
    centerDotGeo,
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    })
  );
  centerDot.position.y = 0.02;
  reticleGroup.add(centerDot);

  // Parabolic trajectory preview dots (InstancedMesh)
  const ARC_DOT_COUNT = 12;
  const dotGeo = new THREE.IcosahedronGeometry(0.16, 0);
  const dotMat = new THREE.MeshBasicMaterial({
    color: 0xfff07a,
    transparent: true,
    opacity: 0.85,
  });
  const arcDots = new THREE.InstancedMesh(dotGeo, dotMat, ARC_DOT_COUNT);
  arcDots.frustumCulled = false;
  const tmpMat = new THREE.Matrix4();
  const tmpColor = new THREE.Color(0xfff07a);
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
    // Slightly wider FOV on portrait phones so the full bay stays readable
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

  function update(dt: number, elapsed: number, shakeIntensity: number, fovKick: number) {
    waterMaterial.uniforms.uTime.value = elapsed;

    // Gentle bobbing ice floes
    for (const f of floatingFloes) {
      f.mesh.position.y = f.baseY + Math.sin(elapsed * f.speed + f.phase) * 0.14;
      f.mesh.rotation.z = Math.sin(elapsed * f.speed * 0.7 + f.phase) * 0.035;
      f.mesh.rotation.y += f.rotSpeed * dt;
    }

    // Pulse aiming reticle
    const pulse = 1.0 + Math.sin(elapsed * 7.5) * 0.08;
    reticleRing.scale.setScalar(pulse);
    reticleOuter.rotation.y = elapsed * 1.1;

    // Camera shake & punchy FOV kick
    const sx = (Math.sin(elapsed * 63.0) * 0.65 + Math.cos(elapsed * 41.0) * 0.35) * shakeIntensity;
    const sy = (Math.cos(elapsed * 57.0) * 0.65 + Math.sin(elapsed * 37.0) * 0.35) * shakeIntensity;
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

  function updateAimVisuals(
    start: THREE.Vector3,
    target: THREE.Vector3,
    flightTime: number,
    gravity: number,
    readyRatio: number
  ) {
    reticleGroup.position.set(target.x, WATER_Y + 0.14, target.z);
    const ringMatRef = reticleRing.material as THREE.MeshBasicMaterial;
    ringMatRef.color.setHex(readyRatio >= 1 ? 0xffeb3b : 0x8deaff);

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
    dispose,
  };
}
