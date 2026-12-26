export type ScreenState = 'title' | 'playing' | 'gameover';

export type OrcaType = 'scout' | 'weaver' | 'charger' | 'leader';

export interface PlayerSnapshot {
  x: number;
  y: number;
  z: number;
  aimX: number;
  aimZ: number;
  cooldown: number;
}

export interface GameStateSnapshot {
  screen: ScreenState;
  score: number;
  highScore: number;
  lives: number;
  maxLives: number;
  wave: number;
  combo: number;
  maxCombo: number;
  comboTimer: number;
  activeOrcas: number;
  activeGrenades: number;
  orcasDefeated: number;
  player: PlayerSnapshot;
}

export interface GameHandle {
  state: GameStateSnapshot;
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  start(): void;
  restart(): void;
  throwAt(x: number, z: number): boolean;
  setAim(x: number, z: number): void;
  triggerGameOverForTest(): void;
}

export interface PopupEvent {
  worldX: number;
  worldY: number;
  worldZ: number;
  text: string;
  kind: 'normal' | 'chain' | 'breach';
}

declare global {
  interface Window {
    game?: GameHandle;
  }
}
