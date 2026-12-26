import * as THREE from 'three';
import { LEDGE_FRONT_Z, PENGUIN_POS, WATER_Y } from './scene';
import type { OrcaType } from './types';

export const GRENADE_GRAVITY = 38;

// ==============================================================================
// 1. PENGUIN CONTROLLER (Idle bounce, aim tracking, throw swing, grenade in hand)
// ==============================================================================
export class PenguinController {
  public readonly root: THREE.Group;
  private readonly headPivot: THREE.Object3D | null;
  private readonly leftFlipper: THREE.Object3D | null;
  private readonly rightFlipper: THREE.Object3D | null;
  private readonly grenadeMount: THREE.Object3D | null;
  private readonly heldGrenade: THREE.Object3D;

  private throwAnimTimer = 0;
  private readonly throwAnimDuration = 0.28;
  private currentYaw = 0;
  private targetYaw = 0;

  constructor(penguinScene: THREE.Group, grenadeTemplate: THREE.Group) {
    this.root = new THREE.Group();
    this.root.position.copy(PENGUIN_POS);

    const model = penguinScene.clone(true);
    model.scale.setScalar(1.38);
    model.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
    this.root.add(model);

    this.headPivot = model.getObjectByName('HeadPivot') ?? null;
    this.leftFlipper = model.getObjectByName('LeftFlipperPivot') ?? null;
    this.rightFlipper = model.getObjectByName('RightFlipperPivot') ?? null;
    this.grenadeMount = model.getObjectByName('GrenadeMount') ?? null;

    // Visible snow-grenade held in the penguin's right flipper!
    this.heldGrenade = grenadeTemplate.clone(true);
    this.heldGrenade.scale.setScalar(0.68);
    this.heldGrenade.position.set(0.06, -0.05, -0.06);
    if (this.grenadeMount) {
      this.grenadeMount.add(this.heldGrenade);
    } else {
      this.heldGrenade.position.set(0.85, 1.35, -0.35);
      this.root.add(this.heldGrenade);
    }

    // Grounded contact shadow decal beneath the penguin
    const shadowGeo = new THREE.PlaneGeometry(2.4, 2.4);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.ShaderMaterial({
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
      `,
    });
    const shadow = new THREE.Mesh(shadowGeo, shadowMat);
    shadow.position.y = 0.04;
    this.root.add(shadow);
  }

  public aimAt(targetX: number, targetZ: number) {
    const dx = targetX - this.root.position.x;
    const dz = targetZ - this.root.position.z;
    // Model faces -Z when rotation.y = 0
    this.targetYaw = Math.atan2(-dx, -dz);
    this.targetYaw = Math.max(-0.95, Math.min(0.95, this.targetYaw));
  }

  public triggerThrow() {
    this.throwAnimTimer = this.throwAnimDuration;
    this.heldGrenade.visible = false;
  }

  public getHandWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    this.root.updateMatrixWorld(true);
    if (this.grenadeMount) {
      this.grenadeMount.getWorldPosition(out);
      out.y += 0.25;
      return out;
    }
    return out.set(this.root.position.x + 0.8, this.root.position.y + 1.8, this.root.position.z - 0.4);
  }

  public update(dt: number, elapsed: number, cooldownRatio: number) {
    // Smooth yaw tracking toward aim point
    this.currentYaw += (this.targetYaw - this.currentYaw) * Math.min(1, dt * 14);
    this.root.rotation.y = this.currentYaw;

    // Energetic cartoon idle bounce
    const bounce = Math.abs(Math.sin(elapsed * 4.6));
    let scaleY = 1.0 + bounce * 0.045;
    let scaleXZ = 1.0 - bounce * 0.025;
    let posY = PENGUIN_POS.y + bounce * 0.08;

    // Throw animation (wind-up -> whip forward -> squash recovery)
    if (this.throwAnimTimer > 0) {
      this.throwAnimTimer = Math.max(0, this.throwAnimTimer - dt);
      const p = 1 - this.throwAnimTimer / this.throwAnimDuration; // 0 -> 1
      if (this.rightFlipper) {
        if (p < 0.28) {
          // Snappy windup back
          const k = p / 0.28;
          this.rightFlipper.rotation.x = -1.9 * k;
          this.rightFlipper.rotation.z = 0.55 * k;
        } else {
          // Whip forward and return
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
      // Recoil squash-and-stretch
      const punch = Math.sin(p * Math.PI);
      scaleY += punch * 0.09;
      scaleXZ -= punch * 0.05;
      posY += punch * 0.12;
    } else {
      // Ready stance holding grenade up slightly
      if (this.rightFlipper) {
        this.rightFlipper.rotation.x = -0.85 + Math.sin(elapsed * 4.6) * 0.12;
        this.rightFlipper.rotation.z = 0.35;
      }
      if (this.leftFlipper) {
        this.leftFlipper.rotation.x = 0.12 + Math.cos(elapsed * 4.6) * 0.1;
        this.leftFlipper.rotation.z = -0.22;
      }
    }

    // Pop next snow-grenade visibly back into hand once ready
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
}

// ==============================================================================
// 2. GRENADE & CLUSTER MINI-BOMB SYSTEM
// ==============================================================================
export interface GrenadeEntity {
  active: boolean;
  isCluster: boolean;
  mesh: THREE.Object3D;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  trailAccum: number;
  blastId: number;
}

export interface DetonationEvent {
  x: number;
  y: number;
  z: number;
  isCluster: boolean;
  radius: number;
  blastId: number;
  directOrcaId?: number;
}

export class GrenadeManager {
  private readonly pool: GrenadeEntity[] = [];
  private nextBlastId = 1;

  constructor(scene: THREE.Scene, grenadeTemplate: THREE.Group) {
    for (let i = 0; i < 36; i++) {
      const mesh = grenadeTemplate.clone(true);
      mesh.visible = false;
      mesh.traverse((c) => {
        if ((c as THREE.Mesh).isMesh) {
          c.castShadow = true;
        }
      });
      scene.add(mesh);
      this.pool.push({
        active: false,
        isCluster: false,
        mesh,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        trailAccum: 0,
        blastId: 0,
      });
    }
  }

  public get activeCount(): number {
    let n = 0;
    for (const g of this.pool) if (g.active) n++;
    return n;
  }

  public clearAll() {
    for (const g of this.pool) {
      g.active = false;
      g.mesh.visible = false;
    }
  }

  public computeFlightTime(start: THREE.Vector3, target: THREE.Vector3): number {
    const dist = Math.hypot(target.x - start.x, target.z - start.z);
    return Math.max(0.46, Math.min(0.76, 0.38 + dist * 0.011));
  }

  public launchMain(start: THREE.Vector3, target: THREE.Vector3): number {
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

  public spawnClusterBomblets(x: number, y: number, z: number, blastId: number) {
    const baseAngle = Math.random() * Math.PI * 2;
    for (let i = 0; i < 3; i++) {
      const slot = this.pool.find((g) => !g.active);
      if (!slot) break;
      const angle = baseAngle + (i * Math.PI * 2) / 3 + (Math.random() - 0.5) * 0.25;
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

  public update(
    dt: number,
    checkOrcaDirectHit: (pos: THREE.Vector3, radius: number) => number | undefined,
    onTrail: (x: number, y: number, z: number) => void
  ): DetonationEvent[] {
    const detonations: DetonationEvent[] = [];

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

      // Check direct hit on an orca (after a brief grace period for clusters)
      let directOrcaId: number | undefined;
      if (!g.isCluster || g.age > 0.14) {
        directOrcaId = checkOrcaDirectHit(g.pos, g.isCluster ? 1.0 : 1.35);
      }

      // Impact water surface or orca!
      if (directOrcaId !== undefined || g.pos.y <= WATER_Y + 0.25) {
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
          directOrcaId,
        });
        if (!g.isCluster) {
          this.spawnClusterBomblets(g.pos.x, detY, g.pos.z, g.blastId);
        }
      }
    }

    return detonations;
  }
}

// ==============================================================================
// 3. ORCA ENEMY MANAGER (Waves, swimming patterns, hit flash, cartoony launch)
// ==============================================================================
export interface OrcaEntity {
  id: number;
  active: boolean;
  dying: boolean;
  type: OrcaType;
  mesh: THREE.Object3D;
  tailPivot: THREE.Object3D | null;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  hp: number;
  maxHp: number;
  speed: number;
  baseX: number;
  weaveAmp: number;
  weaveFreq: number;
  phase: number;
  hitRadius: number;
  points: number;
  flashTimer: number;
  deathTimer: number;
  scale: number;
  materials: THREE.MeshStandardMaterial[];
  baseEmissiveHex: number;
}

export interface OrcaHitResult {
  orcaId: number;
  killed: boolean;
  points: number;
  type: OrcaType;
  x: number;
  y: number;
  z: number;
  isLeaderChain: boolean;
}

export class OrcaManager {
  private readonly pool: OrcaEntity[] = [];
  private nextId = 1;

  constructor(scene: THREE.Scene, orcaTemplate: THREE.Group) {
    for (let i = 0; i < 24; i++) {
      const mesh = orcaTemplate.clone(true);
      mesh.visible = false;
      const materials: THREE.MeshStandardMaterial[] = [];
      mesh.traverse((c) => {
        if ((c as THREE.Mesh).isMesh) {
          const m = c as THREE.Mesh;
          m.castShadow = true;
          m.receiveShadow = true;
          // Clone material per pooled orca once at startup so hit flashes don't affect others
          if (Array.isArray(m.material)) {
            m.material = m.material.map((mat) => {
              const cloned = (mat as THREE.MeshStandardMaterial).clone();
              materials.push(cloned);
              return cloned;
            });
          } else {
            const cloned = (m.material as THREE.MeshStandardMaterial).clone();
            m.material = cloned;
            materials.push(cloned);
          }
        }
      });
      const tailPivot = mesh.getObjectByName('TailPivot') ?? null;
      scene.add(mesh);

      this.pool.push({
        id: 0,
        active: false,
        dying: false,
        type: 'scout',
        mesh,
        tailPivot,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        hp: 1,
        maxHp: 1,
        speed: 4,
        baseX: 0,
        weaveAmp: 2,
        weaveFreq: 1.5,
        phase: 0,
        hitRadius: 2.0,
        points: 100,
        flashTimer: 0,
        deathTimer: 0,
        scale: 1,
        materials,
        baseEmissiveHex: 0x000000,
      });
    }
  }

  public get activeLivingCount(): number {
    let n = 0;
    for (const o of this.pool) if (o.active && !o.dying) n++;
    return n;
  }

  public getLivingPositions(): Array<{ id: number; x: number; z: number; type: OrcaType }> {
    const out: Array<{ id: number; x: number; z: number; type: OrcaType }> = [];
    for (const o of this.pool) {
      if (o.active && !o.dying) {
        out.push({ id: o.id, x: o.pos.x, z: o.pos.z, type: o.type });
      }
    }
    return out;
  }

  public clearAll() {
    for (const o of this.pool) {
      o.active = false;
      o.dying = false;
      o.mesh.visible = false;
    }
  }

  public spawn(type: OrcaType, wave: number): boolean {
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

    if (type === 'scout') {
      o.hp = 1;
      o.maxHp = 1;
      o.speed = (3.6 + Math.random() * 0.9) * waveBoost;
      o.weaveAmp = 2.4 + Math.random() * 1.4;
      o.weaveFreq = 1.1 + Math.random() * 0.4;
      o.scale = 1.05;
      o.hitRadius = 2.05;
      o.points = 100;
      o.baseEmissiveHex = 0x000000;
    } else if (type === 'weaver') {
      o.hp = 1;
      o.maxHp = 1;
      o.speed = (4.3 + Math.random() * 0.9) * waveBoost;
      o.weaveAmp = 5.0 + Math.random() * 2.0;
      o.weaveFreq = 1.8 + Math.random() * 0.5;
      o.scale = 0.96;
      o.hitRadius = 1.95;
      o.points = 140;
      o.baseEmissiveHex = 0x052038;
    } else if (type === 'charger') {
      o.hp = 2;
      o.maxHp = 2;
      o.speed = (4.9 + Math.random() * 0.7) * waveBoost;
      o.weaveAmp = 0.8;
      o.weaveFreq = 0.9;
      o.scale = 1.24;
      o.hitRadius = 2.35;
      o.points = 220;
      o.baseEmissiveHex = 0x3b0904;
    } else {
      // Pod leader
      o.hp = 3;
      o.maxHp = 3;
      o.speed = (3.3 + Math.random() * 0.5) * waveBoost;
      o.weaveAmp = 2.0;
      o.weaveFreq = 0.9;
      o.scale = 1.52;
      o.hitRadius = 2.85;
      o.points = 400;
      o.baseEmissiveHex = 0x3a2400;
    }

    for (const mat of o.materials) {
      mat.emissive.setHex(o.baseEmissiveHex);
      mat.emissiveIntensity = o.baseEmissiveHex === 0 ? 0 : 0.45;
    }

    o.mesh.position.copy(o.pos);
    o.mesh.rotation.set(0, Math.PI, 0); // Facing +Z toward the glacier ledge
    o.mesh.scale.setScalar(o.scale);
    o.mesh.visible = true;
    return true;
  }

  public checkDirectHit(pos: THREE.Vector3, radius: number): number | undefined {
    for (const o of this.pool) {
      if (!o.active || o.dying) continue;
      const dx = o.pos.x - pos.x;
      const dz = o.pos.z - pos.z;
      const dy = (o.pos.y + 0.85 * o.scale) - pos.y;
      const r = o.hitRadius + radius;
      if (dx * dx + dz * dz <= r * r && Math.abs(dy) <= 2.1 * o.scale) {
        return o.id;
      }
    }
    return undefined;
  }

  public applyBlast(
    bx: number,
    bz: number,
    radius: number,
    damage: number
  ): OrcaHitResult[] {
    const hits: OrcaHitResult[] = [];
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
          // Knockback slightly away from ledge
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
          isLeaderChain: killed && o.type === 'leader',
        });
      }
    }
    return hits;
  }

  public update(
    dt: number,
    elapsed: number,
    onBreach: (x: number, z: number) => void
  ) {
    for (const o of this.pool) {
      if (!o.active) continue;

      if (o.dying) {
        // Cartoony blasted launch & flip into the sky!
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

      // Swimming motion toward the glacier ledge (+Z)
      const prevX = o.pos.x;
      const prevZ = o.pos.z;

      o.pos.z += o.speed * dt;
      // Gently funnel toward center as they get close to the ledge
      const funnel = Math.max(0.35, 1 - Math.max(0, (o.pos.z + 18) / 26) * 0.55);
      const targetX = o.baseX * funnel + Math.sin(elapsed * o.weaveFreq + o.phase) * o.weaveAmp * funnel;
      o.pos.x += (targetX - o.pos.x) * Math.min(1, dt * 4.5);
      o.pos.x = Math.max(-16.5, Math.min(16.5, o.pos.x));

      // Bobbing in the Antarctic waves
      const bob = Math.sin(elapsed * 4.8 + o.phase) * 0.24;
      o.pos.y = WATER_Y - 0.36 + bob;

      // Orient along velocity vector (model faces -Z at rot.y = 0, so +Z is PI)
      const vx = o.pos.x - prevX;
      const vz = Math.max(0.001, o.pos.z - prevZ);
      const heading = Math.atan2(vx, vz);
      o.mesh.position.copy(o.pos);
      o.mesh.rotation.y = Math.PI + heading;
      o.mesh.rotation.x = Math.sin(elapsed * 4.8 + o.phase) * 0.14;
      o.mesh.rotation.z = -heading * 0.35;

      // Energetic tail fluke wag
      if (o.tailPivot) {
        o.tailPivot.rotation.x = Math.sin(elapsed * 11.5 + o.phase) * 0.42;
      }

      // Hit flash visual feedback
      if (o.flashTimer > 0) {
        o.flashTimer = Math.max(0, o.flashTimer - dt);
        const f = o.flashTimer / 0.16;
        for (const mat of o.materials) {
          mat.emissive.setHex(f > 0 ? 0xffaa33 : o.baseEmissiveHex);
          mat.emissiveIntensity = f > 0 ? 1.8 * f : (o.baseEmissiveHex === 0 ? 0 : 0.45);
        }
      }

      // Breach check when reaching glacier cliff!
      if (o.pos.z >= LEDGE_FRONT_Z - 1.1) {
        o.active = false;
        o.mesh.visible = false;
        onBreach(o.pos.x, LEDGE_FRONT_Z - 0.6);
      }
    }
  }
}
