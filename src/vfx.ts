import * as THREE from 'three';

interface Particle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  maxAge: number;
  startScale: number;
  endScale: number;
  gravity: number;
  drag: number;
  rotSpeed: number;
  rot: number;
}

interface ShockwaveRing {
  active: boolean;
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  age: number;
  maxAge: number;
  startScale: number;
  endScale: number;
}

interface FlashLight {
  light: THREE.PointLight;
  age: number;
  maxAge: number;
  peakIntensity: number;
}

export class VfxSystem {
  private readonly firePool: Particle[] = [];
  private readonly smokePool: Particle[] = [];
  private readonly splashPool: Particle[] = [];
  private readonly fireInstanced: THREE.InstancedMesh;
  private readonly smokeInstanced: THREE.InstancedMesh;
  private readonly splashInstanced: THREE.InstancedMesh;
  private readonly rings: ShockwaveRing[] = [];
  private readonly flashLights: FlashLight[] = [];
  private readonly snowPoints: THREE.Points;
  private readonly snowPositions: Float32Array;
  private readonly dummy = new THREE.Object3D();
  private readonly colorFireA = new THREE.Color(0xfff56b);
  private readonly colorFireB = new THREE.Color(0xff5b12);
  private readonly colorSmokeA = new THREE.Color(0x3e3b48);
  private readonly colorSmokeB = new THREE.Color(0x9ca4b3);
  private readonly colorSplashA = new THREE.Color(0xe8fcff);
  private readonly colorSplashB = new THREE.Color(0x28c7ff);
  private readonly tmpColor = new THREE.Color();

  private fireCursor = 0;
  private smokeCursor = 0;
  private splashCursor = 0;
  private ringCursor = 0;
  private lightCursor = 0;

  constructor(scene: THREE.Scene) {
    // --- 1. CARTOON FIREBALL / SPARK INSTANCED POOL ---
    const FIRE_CAP = 180;
    const fireGeo = new THREE.IcosahedronGeometry(0.55, 0);
    const fireMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      toneMapped: false,
    });
    this.fireInstanced = new THREE.InstancedMesh(fireGeo, fireMat, FIRE_CAP);
    this.fireInstanced.frustumCulled = false;
    this.initPool(this.firePool, this.fireInstanced, FIRE_CAP, this.colorFireA);
    scene.add(this.fireInstanced);

    // --- 2. CHUNKY CARTOON SMOKE CLOUD INSTANCED POOL ---
    const SMOKE_CAP = 140;
    const smokeGeo = new THREE.DodecahedronGeometry(0.62, 0);
    const smokeMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.92,
      metalness: 0.0,
      flatShading: true,
    });
    this.smokeInstanced = new THREE.InstancedMesh(smokeGeo, smokeMat, SMOKE_CAP);
    this.smokeInstanced.frustumCulled = false;
    this.initPool(this.smokePool, this.smokeInstanced, SMOKE_CAP, this.colorSmokeA);
    scene.add(this.smokeInstanced);

    // --- 3. WATER SPLASH / ICE SHARD INSTANCED POOL ---
    const SPLASH_CAP = 140;
    const splashGeo = new THREE.OctahedronGeometry(0.32, 0);
    const splashMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.25,
      metalness: 0.05,
      flatShading: true,
    });
    this.splashInstanced = new THREE.InstancedMesh(splashGeo, splashMat, SPLASH_CAP);
    this.splashInstanced.frustumCulled = false;
    this.initPool(this.splashPool, this.splashInstanced, SPLASH_CAP, this.colorSplashA);
    scene.add(this.splashInstanced);

    // --- 4. SHOCKWAVE RINGS ON WATER ---
    const ringGeo = new THREE.RingGeometry(0.65, 1.0, 24);
    ringGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < 14; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffe45e,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(ringGeo, mat);
      mesh.visible = false;
      scene.add(mesh);
      this.rings.push({
        active: false,
        mesh,
        mat,
        age: 0,
        maxAge: 0.45,
        startScale: 0.8,
        endScale: 5.5,
      });
    }

    // --- 5. POOLED ALWAYS-VISIBLE EXPLOSION LIGHTS (Capped at 3, toggled via intensity = 0) ---
    for (let i = 0; i < 3; i++) {
      const light = new THREE.PointLight(0xff8c2b, 0, 22, 1.6);
      light.position.set(0, -10, 0);
      light.visible = true;
      scene.add(light);
      this.flashLights.push({
        light,
        age: 1,
        maxAge: 0.35,
        peakIntensity: 38,
      });
    }

    // --- 6. AMBIENT ANTARCTIC SNOWFLAKES ---
    const SNOW_COUNT = 220;
    this.snowPositions = new Float32Array(SNOW_COUNT * 3);
    for (let i = 0; i < SNOW_COUNT; i++) {
      this.snowPositions[i * 3] = (Math.random() - 0.5) * 60;
      this.snowPositions[i * 3 + 1] = Math.random() * 24;
      this.snowPositions[i * 3 + 2] = -36 + Math.random() * 54;
    }
    const snowGeo = new THREE.BufferGeometry();
    snowGeo.setAttribute('position', new THREE.BufferAttribute(this.snowPositions, 3));
    const snowMat = new THREE.PointsMaterial({
      color: 0xffffff,
      size: 0.22,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });
    this.snowPoints = new THREE.Points(snowGeo, snowMat);
    scene.add(this.snowPoints);
  }

  private initPool(
    pool: Particle[],
    instanced: THREE.InstancedMesh,
    cap: number,
    initColor: THREE.Color
  ) {
    const m = new THREE.Matrix4().makeTranslation(0, -200, 0);
    for (let i = 0; i < cap; i++) {
      pool.push({
        active: false,
        pos: new THREE.Vector3(0, -200, 0),
        vel: new THREE.Vector3(),
        age: 0,
        maxAge: 0.5,
        startScale: 1,
        endScale: 0,
        gravity: 0,
        drag: 1,
        rotSpeed: 0,
        rot: 0,
      });
      instanced.setMatrixAt(i, m);
      instanced.setColorAt(i, initColor);
    }
    instanced.instanceMatrix.needsUpdate = true;
    if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
  }

  private spawnParticle(
    pool: Particle[],
    cursorName: 'fireCursor' | 'smokeCursor' | 'splashCursor',
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    maxAge: number,
    startScale: number,
    endScale: number,
    gravity: number,
    drag: number
  ) {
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

  private spawnRing(x: number, y: number, z: number, colorHex: number, startScale: number, endScale: number, maxAge: number) {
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

  private spawnFlash(x: number, y: number, z: number, peakIntensity: number, maxAge: number) {
    const f = this.flashLights[this.lightCursor % this.flashLights.length];
    this.lightCursor = (this.lightCursor + 1) % this.flashLights.length;
    f.light.position.set(x, y + 1.8, z);
    f.age = 0;
    f.maxAge = maxAge;
    f.peakIntensity = peakIntensity;
    f.light.intensity = peakIntensity;
  }

  public spawnBigExplosion(x: number, y: number, z: number) {
    const origin = new THREE.Vector3(x, Math.max(0.45, y), z);
    const vel = new THREE.Vector3();

    // Big fiery core & bursting cartoon fireballs
    for (let i = 0; i < 24; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 2.2 + Math.random() * 9.0;
      vel.set(Math.cos(ang) * spd, 3.8 + Math.random() * 9.2, Math.sin(ang) * spd);
      this.spawnParticle(
        this.firePool,
        'fireCursor',
        origin,
        vel,
        0.42 + Math.random() * 0.28,
        1.85 + Math.random() * 1.35,
        0.18,
        9.5,
        0.92
      );
    }

    // Thick billowy cartoon smoke puffs rising upward
    for (let i = 0; i < 16; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.5 + Math.random() * 5.2;
      vel.set(Math.cos(ang) * spd, 4.2 + Math.random() * 6.2, Math.sin(ang) * spd);
      this.spawnParticle(
        this.smokePool,
        'smokeCursor',
        origin,
        vel,
        0.70 + Math.random() * 0.45,
        1.15 + Math.random() * 0.9,
        2.5,
        -1.8,
        0.94
      );
    }

    // Water splash fountain around blast
    for (let i = 0; i < 14; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 3.5 + Math.random() * 7.5;
      vel.set(Math.cos(ang) * spd, 5.5 + Math.random() * 7.0, Math.sin(ang) * spd);
      this.spawnParticle(
        this.splashPool,
        'splashCursor',
        origin,
        vel,
        0.55 + Math.random() * 0.3,
        0.95 + Math.random() * 0.6,
        0.15,
        22,
        0.98
      );
    }

    this.spawnRing(x, 0.16, z, 0xffe45e, 1.0, 6.4, 0.46);
    this.spawnRing(x, 0.12, z, 0xff5a1f, 0.6, 5.0, 0.38);
    this.spawnFlash(x, y, z, 58, 0.36);
  }

  public spawnMiniExplosion(x: number, y: number, z: number) {
    const origin = new THREE.Vector3(x, Math.max(0.4, y), z);
    const vel = new THREE.Vector3();

    for (let i = 0; i < 14; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 2.0 + Math.random() * 6.2;
      vel.set(Math.cos(ang) * spd, 3.0 + Math.random() * 6.6, Math.sin(ang) * spd);
      this.spawnParticle(
        this.firePool,
        'fireCursor',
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
      const spd = 1.0 + Math.random() * 3.5;
      vel.set(Math.cos(ang) * spd, 3.2 + Math.random() * 4.5, Math.sin(ang) * spd);
      this.spawnParticle(
        this.smokePool,
        'smokeCursor',
        origin,
        vel,
        0.52 + Math.random() * 0.32,
        0.85 + Math.random() * 0.55,
        1.75,
        -1.4,
        0.94
      );
    }

    this.spawnRing(x, 0.15, z, 0xff9f1c, 0.6, 4.4, 0.36);
    this.spawnFlash(x, y, z, 36, 0.26);
  }

  public spawnSplash(x: number, y: number, z: number, count = 10) {
    const origin = new THREE.Vector3(x, Math.max(0.15, y), z);
    const vel = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.6 + Math.random() * 4.6;
      vel.set(Math.cos(ang) * spd, 4.2 + Math.random() * 5.2, Math.sin(ang) * spd);
      this.spawnParticle(
        this.splashPool,
        'splashCursor',
        origin,
        vel,
        0.45 + Math.random() * 0.25,
        0.75 + Math.random() * 0.5,
        0.1,
        20,
        0.98
      );
    }
    this.spawnRing(x, 0.13, z, 0xd8f8ff, 0.5, 3.2, 0.38);
  }

  public spawnGrenadeTrail(x: number, y: number, z: number) {
    const origin = new THREE.Vector3(x, y, z);
    const vel = new THREE.Vector3(
      (Math.random() - 0.5) * 0.8,
      0.5 + Math.random() * 0.8,
      (Math.random() - 0.5) * 0.8
    );
    this.spawnParticle(this.firePool, 'fireCursor', origin, vel, 0.18, 0.32, 0.04, 0, 0.95);
  }

  public update(dt: number, elapsed: number) {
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

    // Gentle falling Antarctic snow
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

  private updatePool(
    dt: number,
    pool: Particle[],
    instanced: THREE.InstancedMesh,
    colorStart: THREE.Color,
    colorEnd: THREE.Color
  ) {
    let dirty = false;
    for (let i = 0; i < pool.length; i++) {
      const p = pool[i];
      if (!p.active) continue;
      dirty = true;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.active = false;
        this.dummy.position.set(0, -200, 0);
        this.dummy.scale.setScalar(0.001);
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
}
