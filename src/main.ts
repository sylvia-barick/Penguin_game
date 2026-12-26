import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createAudio } from '@pillowfort/web-kit/audio';
import { loadState, saveState, registerAutoSave } from '@pillowfort/web-kit/platform';
import { AIM_BOUNDS, createWorldScene, PENGUIN_POS, WATER_Y } from './scene';
import { VfxSystem } from './vfx';
import { GRENADE_GRAVITY, GrenadeManager, OrcaManager, PenguinController } from './entities';
import { HudController } from './hud';
import { warmupShaders } from './shaderWarmup';
import type { GameHandle, GameStateSnapshot, OrcaType, ScreenState } from './types';

const MAX_LIVES = 5;
const THROW_COOLDOWN = 0.36;
const COMBO_DURATION = 3.2;

const WAVE_TITLES = [
  'ORCA SCOUTS!',
  'WEAVING POD!',
  'CHARGERS INCOMING!',
  'POD LEADER ALERT!',
  'ARCTIC FRENZY!',
  'ORCA BLITZ!',
];

async function boot() {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;

  // Audio setup via @pillowfort/web-kit/audio
  const audio = createAudio({
    bgmVolume: 0.36,
    sfxVolume: 0.85,
    muteStorageKey: 'penguin_grenade_blitz_muted',
    defaultSfxMinGapMs: 35,
  });

  // Load persisted high score + 3D models + audio in parallel
  const loader = new GLTFLoader();
  const [savedHighScore, penguinGltf, orcaGltf, grenadeGltf, propsGltf] = await Promise.all([
    loadState<number>('high_score', 0).catch(() => 0),
    loader.loadAsync('assets/models/penguin.glb'),
    loader.loadAsync('assets/models/orca.glb'),
    loader.loadAsync('assets/models/grenade.glb'),
    loader.loadAsync('assets/models/ice_props.glb'),
    audio.load({
      bgm: 'assets/audio/bgm.mp3',
      throw: 'assets/audio/throw.wav',
      explosion_big: 'assets/audio/explosion_big.wav',
      explosion_mini: 'assets/audio/explosion_mini.wav',
      splash: 'assets/audio/splash.wav',
      combo: 'assets/audio/combo.wav',
      orca_hit: 'assets/audio/orca_hit.wav',
      breach: 'assets/audio/breach.wav',
      wave_clear: 'assets/audio/wave_clear.wav',
      gameover: 'assets/audio/gameover.wav',
      ui_click: 'assets/audio/ui_click.wav',
    }),
  ]);

  // Build world, VFX, and entity pools
  const world = createWorldScene(canvas, propsGltf.scene);
  const vfx = new VfxSystem(world.scene);
  const penguin = new PenguinController(penguinGltf.scene, grenadeGltf.scene);
  world.scene.add(penguin.root);
  const grenades = new GrenadeManager(world.scene, grenadeGltf.scene);
  const orcas = new OrcaManager(world.scene, orcaGltf.scene);

  // Game state
  let screen: ScreenState = 'title';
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

  // Wave spawner state
  let waveRemainingToSpawn = 0;
  let spawnTimer = 0;
  let wavePauseTimer = 0;

  // Aim & firing state
  const aimTarget = new THREE.Vector3(0, WATER_Y, -14);
  const handPos = new THREE.Vector3();
  let throwCooldown = 0;
  let pointerDown = false;
  let shakeIntensity = 0;
  let fovKick = 0;

  // Track chain kills per blastId
  const blastHitsCount = new Map<number, number>();

  // Keyboard & gamepad aiming state
  const keys = new Set<string>();

  // HUD controller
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

  // Auto-save lifetime high score on tab hide/close
  registerAutoSave(
    () => ({ high_score: Math.max(highScore, score) }),
    { intervalMs: 12000 }
  );

  // Spawn a couple decorative background orcas on the title screen
  function seedTitleScene() {
    orcas.clearAll();
    grenades.clearAll();
    orcas.spawn('scout', 1);
    orcas.spawn('weaver', 1);
  }

  function startWave(w: number) {
    wave = w;
    waveRemainingToSpawn = 6 + w * 3;
    spawnTimer = 0.45;
    const title = WAVE_TITLES[(w - 1) % WAVE_TITLES.length];
    hud.showWaveBanner(w, title);
    if (w > 1) {
      audio.playSfx('wave_clear', { volume: 0.75 });
    }
  }

  function startRun() {
    audio.unlock();
    audio.playSfx('ui_click', { volume: 0.7 });
    audio.playBgm('bgm', { loop: true, volume: 0.34, fadeMs: 350 });

    screen = 'playing';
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
    // Immediate first orca so action starts within a second!
    orcas.spawn('scout', 1);
    waveRemainingToSpawn = Math.max(0, waveRemainingToSpawn - 1);
  }

  function triggerGameOver() {
    if (screen === 'gameover') return;
    screen = 'gameover';
    pointerDown = false;
    audio.playSfx('gameover', { volume: 0.8 });
    if (score > highScore) {
      highScore = score;
      void saveState('high_score', highScore);
    }
  }

  function setAim(x: number, z: number) {
    aimTarget.x = Math.max(AIM_BOUNDS.minX, Math.min(AIM_BOUNDS.maxX, x));
    aimTarget.z = Math.max(AIM_BOUNDS.minZ, Math.min(AIM_BOUNDS.maxZ, z));
    aimTarget.y = WATER_Y;
  }

  function tryThrow(tx = aimTarget.x, tz = aimTarget.z): boolean {
    if (screen !== 'playing' || paused || throwCooldown > 0) return false;
    setAim(tx, tz);
    penguin.aimAt(aimTarget.x, aimTarget.z);
    penguin.getHandWorldPosition(handPos);
    const ft = grenades.launchMain(handPos, aimTarget);
    if (ft <= 0) return false;

    throwCooldown = THROW_COOLDOWN;
    penguin.triggerThrow();
    audio.playSfx('throw', { volume: 0.72, jitter: 0.1 });
    return true;
  }

  function pickOrcaTypeForWave(w: number): OrcaType {
    const r = Math.random();
    if (w === 1) return r < 0.72 ? 'scout' : 'weaver';
    if (w === 2) return r < 0.45 ? 'scout' : r < 0.8 ? 'weaver' : 'charger';
    if (r < 0.14) return 'leader';
    if (r < 0.42) return 'charger';
    if (r < 0.74) return 'weaver';
    return 'scout';
  }

  function handleDetonation(
    x: number,
    y: number,
    z: number,
    isCluster: boolean,
    radius: number,
    blastId: number,
    isBonusChain = false
  ) {
    if (isCluster) {
      vfx.spawnMiniExplosion(x, y, z);
      audio.playSfx('explosion_mini', { volume: 0.68, jitter: 0.12 });
      shakeIntensity = Math.max(shakeIntensity, 0.24);
    } else {
      vfx.spawnBigExplosion(x, y, z);
      audio.playSfx('explosion_big', { volume: 0.85, jitter: 0.08 });
      audio.playSfx('splash', { volume: 0.45, jitter: 0.15 });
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
        if (firstKey !== undefined) blastHitsCount.delete(firstKey);
      }

      for (const h of hits) {
        if (h.killed) {
          orcasDefeated++;
          combo = Math.min(12, combo + 1);
          maxCombo = Math.max(maxCombo, combo);
          comboTimer = COMBO_DURATION;

          const chainBonus = totalHits >= 2 || isCluster || isBonusChain ? 1.5 : 1.0;
          const pts = Math.round(h.points * combo * chainBonus);
          score += pts;
          if (score > highScore) highScore = score;

          const label =
            totalHits >= 3
              ? `MEGA CHAIN +${pts}!`
              : totalHits === 2 || isCluster
                ? `CHAIN x${combo}! +${pts}`
                : `+${pts}`;
          hud.spawnPopup({
            worldX: h.x,
            worldY: h.y,
            worldZ: h.z,
            text: label,
            kind: totalHits >= 2 || isCluster ? 'chain' : 'normal',
          });

          audio.playSfx('orca_hit', { volume: 0.65, rate: 0.95 + Math.min(0.45, combo * 0.05) });
          if (combo >= 2) {
            audio.playSfx('combo', { volume: 0.65, rate: 0.9 + Math.min(0.6, combo * 0.06) });
          }

          // Pod Leader triggers an extra massive chain blast when defeated!
          if (h.isLeaderChain) {
            handleDetonation(h.x, 0.5, h.z, false, 6.4, blastId, true);
          }
        } else {
          // Damaged multi-HP orca
          comboTimer = Math.max(comboTimer, COMBO_DURATION * 0.75);
          hud.spawnPopup({
            worldX: h.x,
            worldY: h.y,
            worldZ: h.z,
            text: 'CRACK!',
            kind: 'normal',
          });
          audio.playSfx('orca_hit', { volume: 0.55, rate: 0.8 });
        }
      }
    }
  }

  // --- POINTER & RAYCAST AIMING ---
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -WATER_Y);
  const hitPoint = new THREE.Vector3();

  function updateAimFromClientXY(clientX: number, clientY: number) {
    const rect = canvas.getBoundingClientRect();
    ndc.x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    ndc.y = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
    raycaster.setFromCamera(ndc, world.camera);
    if (raycaster.ray.intersectPlane(waterPlane, hitPoint)) {
      setAim(hitPoint.x, hitPoint.z);
    }
  }

  canvas.addEventListener('pointermove', (e) => {
    updateAimFromClientXY(e.clientX, e.clientY);
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (screen !== 'playing') return;
    audio.unlock();
    pointerDown = true;
    updateAimFromClientXY(e.clientX, e.clientY);
    tryThrow();
  });

  window.addEventListener('pointerup', () => {
    pointerDown = false;
  });

  window.addEventListener('pointercancel', () => {
    pointerDown = false;
  });

  window.addEventListener('keydown', (e) => {
    keys.add(e.code);
    if (e.code === 'Space' || e.code === 'Enter') {
      if (screen === 'playing') {
        e.preventDefault();
        audio.unlock();
        tryThrow();
      }
    }
    if (e.code === 'KeyM') {
      const m = audio.toggleMute();
      hud.setMutedIcon(m);
    }
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });

  window.addEventListener('resize', () => {
    world.resize();
  });

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    paused = true;
  });

  canvas.addEventListener('webglcontextrestored', () => {
    paused = false;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pointerDown = false;
      audio.context?.suspend().catch(() => {});
    } else {
      audio.context?.resume().catch(() => {});
    }
  });

  // --- SIMULATION STEP ---
  function stepSimulation(dt: number) {
    elapsed += dt;

    // Decay camera punch & shake
    shakeIntensity = Math.max(0, shakeIntensity - dt * 2.2);
    fovKick = Math.max(0, fovKick - dt * 11.0);

    if (screen === 'title') {
      // Lively title screen demo animation
      setAim(Math.sin(elapsed * 0.7) * 8, -15 + Math.cos(elapsed * 0.5) * 4);
      penguin.aimAt(aimTarget.x, aimTarget.z);
      penguin.update(dt, elapsed, 1);
      orcas.update(dt, elapsed, () => {
        orcas.spawn('scout', 1);
      });
      if (orcas.activeLivingCount < 2) {
        orcas.spawn(Math.random() < 0.5 ? 'scout' : 'weaver', 1);
      }
      vfx.update(dt, elapsed);
      world.reticleGroup.visible = false;
      world.arcDots.visible = false;
      world.update(dt, elapsed, 0, 0);
      syncStateSnapshot();
      return;
    }

    world.reticleGroup.visible = screen === 'playing';
    world.arcDots.visible = screen === 'playing';

    if (screen === 'playing') {
      // Keyboard / Gamepad reticle movement
      const aimSpeed = 24 * dt;
      if (keys.has('ArrowLeft') || keys.has('KeyA')) setAim(aimTarget.x - aimSpeed, aimTarget.z);
      if (keys.has('ArrowRight') || keys.has('KeyD')) setAim(aimTarget.x + aimSpeed, aimTarget.z);
      if (keys.has('ArrowUp') || keys.has('KeyW')) setAim(aimTarget.x, aimTarget.z - aimSpeed);
      if (keys.has('ArrowDown') || keys.has('KeyS')) setAim(aimTarget.x, aimTarget.z + aimSpeed);

      // Hardware gamepad polling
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

      // Cooldown & rapid-fire while holding pointer/space
      if (throwCooldown > 0) {
        throwCooldown = Math.max(0, throwCooldown - dt);
      }
      if ((pointerDown || keys.has('Space')) && throwCooldown <= 0) {
        tryThrow();
      }

      // Combo decay
      if (comboTimer > 0) {
        comboTimer -= dt;
        if (comboTimer <= 0) {
          combo = 1;
          comboTimer = 0;
        }
      }

      // Wave spawning logic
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
          // Small glacier repair bonus every 3 waves
          if (wave % 3 === 0 && lives < MAX_LIVES) {
            lives++;
            hud.spawnPopup({
              worldX: 0,
              worldY: 5.0,
              worldZ: 4.5,
              text: '+1 GLACIER!',
              kind: 'chain',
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

    // Update penguin & aim visuals
    penguin.aimAt(aimTarget.x, aimTarget.z);
    const readyRatio = 1 - throwCooldown / THROW_COOLDOWN;
    penguin.update(dt, elapsed, readyRatio);
    if (screen === 'playing') {
      penguin.getHandWorldPosition(handPos);
      const ft = grenades.computeFlightTime(handPos, aimTarget);
      world.updateAimVisuals(handPos, aimTarget, ft, GRENADE_GRAVITY, readyRatio);
    }

    // Update grenades & trigger cluster detonations
    const detonations = grenades.update(
      dt,
      (pos, r) => orcas.checkDirectHit(pos, r),
      (x, y, z) => vfx.spawnGrenadeTrail(x, y, z)
    );
    for (const det of detonations) {
      handleDetonation(det.x, det.y, det.z, det.isCluster, det.radius, det.blastId);
    }

    // Update orcas & check glacier breaches
    orcas.update(dt, elapsed, (bx, bz) => {
      if (screen !== 'playing') return;
      lives = Math.max(0, lives - 1);
      combo = 1;
      comboTimer = 0;
      shakeIntensity = Math.max(shakeIntensity, 0.85);
      vfx.spawnSplash(bx, 1.4, bz, 16);
      audio.playSfx('breach', { volume: 0.9 });
      hud.spawnPopup({
        worldX: bx,
        worldY: 3.4,
        worldZ: bz,
        text: 'GLACIER HIT!',
        kind: 'breach',
      });
      if (lives <= 0) {
        triggerGameOver();
      }
    });

    vfx.update(dt, elapsed);
    world.update(dt, elapsed, shakeIntensity, fovKick);
    syncStateSnapshot();
  }

  const stateSnapshot: GameStateSnapshot = {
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
      cooldown: 0,
    },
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

  // Expose deterministic handle for automated playtests & debugging
  const handle: GameHandle = {
    state: stateSnapshot,
    sim(seconds: number) {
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
    throwAt(x: number, z: number) {
      return tryThrow(x, z);
    },
    setAim(x: number, z: number) {
      setAim(x, z);
    },
    triggerGameOverForTest() {
      lives = 0;
      triggerGameOver();
      syncStateSnapshot();
      hud.update(0.016, stateSnapshot, world.camera);
    },
  };
  window.game = handle;

  // Seed animated title screen & warm up WebGL2 shaders behind the loading gate
  seedTitleScene();
  stepSimulation(0.016);
  await document.fonts.ready.catch(() => {});
  await warmupShaders({
    renderer: world.renderer,
    scene: world.scene,
    camera: world.camera,
    composer: world.composer,
  });
  hud.setReady();

  // Main render loop using THREE.Timer
  const timer = new THREE.Timer();
  function animate(now?: number) {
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
