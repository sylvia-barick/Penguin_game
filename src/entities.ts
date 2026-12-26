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
