import * as THREE from 'three';
import type { GameStateSnapshot, PopupEvent } from './types';

interface ActivePopup {
  el: HTMLDivElement;
  worldPos: THREE.Vector3;
  age: number;
  maxAge: number;
}

export class HudController {
  private readonly hudTop = document.getElementById('hud-top') as HTMLDivElement;
  private readonly hudBottom = document.getElementById('hud-bottom') as HTMLDivElement;
  private readonly heartsRow = document.getElementById('hearts-row') as HTMLDivElement;
  private readonly waveEl = document.getElementById('hud-wave') as HTMLSpanElement;
  private readonly scoreEl = document.getElementById('hud-score') as HTMLSpanElement;
  private readonly comboBadge = document.getElementById('combo-badge') as HTMLDivElement;
  private readonly comboText = document.getElementById('combo-text') as HTMLSpanElement;
  private readonly comboBarFill = document.getElementById('combo-bar-fill') as HTMLDivElement;
  private readonly waveBanner = document.getElementById('wave-banner') as HTMLDivElement;
  private readonly popupsLayer = document.getElementById('popups-layer') as HTMLDivElement;
  private readonly titleOverlay = document.getElementById('title-overlay') as HTMLDivElement;
  private readonly gameOverOverlay = document.getElementById('gameover-overlay') as HTMLDivElement;
  private readonly startBtn = document.getElementById('start-btn') as HTMLButtonElement;
  private readonly restartBtn = document.getElementById('restart-btn') as HTMLButtonElement;
  private readonly muteBtn = document.getElementById('mute-btn') as HTMLButtonElement;
  private readonly controlHint = document.getElementById('control-hint') as HTMLDivElement;
  private readonly titleTipAim = document.getElementById('title-tip-aim') as HTMLSpanElement;

  private readonly goScore = document.getElementById('go-score') as HTMLSpanElement;
  private readonly goBest = document.getElementById('go-best') as HTMLSpanElement;
  private readonly goWave = document.getElementById('go-wave') as HTMLSpanElement;
  private readonly goCombo = document.getElementById('go-combo') as HTMLSpanElement;

  private readonly heartEls: HTMLSpanElement[] = [];
  private readonly popups: ActivePopup[] = [];
  private readonly projVec = new THREE.Vector3();

  private lastCombo = 1;
  private bannerTimer = 0;
  private hintFadeTimer = 0;

  constructor(
    maxLives: number,
    onStart: () => void,
    onRestart: () => void,
    onToggleMute: () => boolean
  ) {
    // Build glacier integrity hearts
    this.heartsRow.innerHTML = '';
    for (let i = 0; i < maxLives; i++) {
      const span = document.createElement('span');
      span.className = 'heart-pip';
      span.textContent = '❄️';
      this.heartsRow.appendChild(span);
      this.heartEls.push(span);
    }

    // Device-aware control copy
    const isTouch = window.matchMedia?.('(pointer: coarse)').matches;
    if (isTouch) {
      this.controlHint.textContent = 'Tap or drag on the water to lob cluster snow-grenades!';
      this.titleTipAim.textContent = '🎯 Tap & Drag to Lob';
    }

    this.startBtn.addEventListener('click', () => {
      if (this.startBtn.disabled) return;
      onStart();
    });

    this.restartBtn.addEventListener('click', () => {
      onRestart();
    });

    this.muteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const muted = onToggleMute();
      this.setMutedIcon(muted);
    });
  }

  public setReady() {
    this.startBtn.disabled = false;
    this.startBtn.dataset.gate = 'ready';
    this.startBtn.textContent = 'PLAY!';
  }

  public setMutedIcon(muted: boolean) {
    this.muteBtn.textContent = muted ? '🔇' : '🔊';
  }

  public showWaveBanner(wave: number, subtitle: string) {
    this.waveBanner.textContent = `WAVE ${wave} — ${subtitle}`;
    this.waveBanner.classList.add('visible');
    this.bannerTimer = 2.1;
  }

  public spawnPopup(ev: PopupEvent) {
    // Cap active DOM popups for smooth mobile performance
    if (this.popups.length >= 16) {
      const oldest = this.popups.shift();
      oldest?.el.remove();
    }
    const el = document.createElement('div');
    el.className = ev.kind === 'chain' ? 'score-popup chain' : ev.kind === 'breach' ? 'score-popup breach' : 'score-popup';
    el.textContent = ev.text;
    this.popupsLayer.appendChild(el);
    this.popups.push({
      el,
      worldPos: new THREE.Vector3(ev.worldX, ev.worldY, ev.worldZ),
      age: 0,
      maxAge: ev.kind === 'chain' ? 1.05 : 0.85,
    });
  }

  public resetRunUi() {
    this.hintFadeTimer = 8.0;
    this.hudBottom.classList.remove('hidden');
    for (const p of this.popups) p.el.remove();
    this.popups.length = 0;
  }

  public update(dt: number, state: GameStateSnapshot, camera: THREE.Camera) {
    // Screen visibility
    const isTitle = state.screen === 'title';
    const isPlaying = state.screen === 'playing';
    const isOver = state.screen === 'gameover';

    this.titleOverlay.classList.toggle('hidden', !isTitle);
    this.gameOverOverlay.classList.toggle('hidden', !isOver);
    this.hudTop.classList.toggle('hidden', isTitle);

    if (isPlaying) {
      if (this.hintFadeTimer > 0) {
        this.hintFadeTimer -= dt;
        if (this.hintFadeTimer <= 0) {
          this.hudBottom.classList.add('hidden');
        }
      }
    } else {
      this.hudBottom.classList.add('hidden');
    }

    // Score, Wave, Hearts
    this.scoreEl.textContent = state.score.toLocaleString();
    this.waveEl.textContent = String(state.wave);

    for (let i = 0; i < this.heartEls.length; i++) {
      this.heartEls[i].classList.toggle('lost', i >= state.lives);
    }

    // Combo badge
    if (state.combo >= 2 && state.comboTimer > 0 && isPlaying) {
      this.comboBadge.classList.remove('inactive');
      this.comboText.textContent = `x${state.combo}`;
      this.comboBarFill.style.transform = `scaleX(${Math.max(0, Math.min(1, state.comboTimer / 3.2))})`;
      if (state.combo > this.lastCombo) {
        this.comboBadge.classList.add('pop');
        setTimeout(() => this.comboBadge.classList.remove('pop'), 150);
      }
    } else {
      this.comboBadge.classList.add('inactive');
    }
    this.lastCombo = state.combo;

    // Game Over stats
    if (isOver) {
      this.goScore.textContent = state.score.toLocaleString();
      this.goBest.textContent = state.highScore.toLocaleString();
      this.goWave.textContent = String(state.wave);
      this.goCombo.textContent = `x${state.maxCombo}`;
    }

    // Wave banner timer
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0) {
        this.waveBanner.classList.remove('visible');
      }
    }

    // Update 3D-projected floating score popups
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
      const scale = t < 0.18 ? 0.65 + (t / 0.18) * 0.55 : 1.2 - t * 0.25;
      const opacity = t > 0.65 ? 1 - (t - 0.65) / 0.35 : 1;

      p.el.style.left = `${sx}px`;
      p.el.style.top = `${sy}px`;
      p.el.style.opacity = String(Math.max(0, opacity));
      p.el.style.transform = `translate(-50%, -50%) scale(${scale.toFixed(2)})`;
    }
  }
}
