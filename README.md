# 🐧 Penguin Grenade Blitz

A 3D arcade defence game that runs in the browser. You are a goggled penguin on an Antarctic ledge, lobbing cluster snow-grenades at waves of orcas before they smash into your glacier.

Built with **TypeScript** and **Three.js**. There is no backend and nothing to install.

**▶️ [Play it live](https://penguingame-blond.vercel.app)**

![Gameplay: the penguin aiming at an incoming orca in wave 1](docs/screenshot.jpg)

## Contents

- [Features](#features)
- [How to play](#how-to-play)
- [Run it locally](#run-it-locally)
- [Game workflow](#game-workflow)
- [Game rules in detail](#game-rules-in-detail)
- [Code architecture](#code-architecture)
- [Project structure](#project-structure)
- [Assets](#assets)
- [Debug handle](#debug-handle)
- [Deployment](#deployment)
- [Known limitations](#known-limitations)
- [Licenses](#licenses)

## Features

- **Cluster grenades:** every grenade explodes, then throws out 3 bomblets that explode again.
- **Four orca types** with different speed, health and swimming patterns.
- **Endless waves** that get larger and faster.
- **Combo system** up to x12, with bonus points for chain hits.
- **Trajectory preview:** a dotted arc and a target ring show where the grenade will land.
- **Mouse, touch, keyboard and gamepad** controls.
- **Visual effects:** animated water, bloom, shockwave rings, smoke, splashes, snowfall and camera shake.
- **Saved high score and mute setting**, stored in your browser.

## How to play

Stop the orcas before they reach the ledge. Each one that gets through costs one glacier point (❄️). You start with 5, and the run ends at 0.

| Input | Aim | Throw | Other |
| --- | --- | --- | --- |
| Mouse | Move the pointer | Click, or hold for rapid fire | Speaker button mutes |
| Touch | Tap or drag on the water | Tap, or hold for rapid fire | Speaker button mutes |
| Keyboard | Arrow keys or `W` `A` `S` `D` | `Space` (hold for rapid fire) or `Enter` | `M` mutes |
| Gamepad | Left stick | Button 0 (A / Cross) or button 7 (right trigger) | – |

**Tips**

- Aim ahead of the orcas, because grenades take about half a second or more to land.
- Keep hitting orcas before the combo bar runs out.
- Defeat a Pod Leader near other orcas: it sets off an extra-large blast.

## Run it locally

The built game is already in `dist/`, so you only need a static web server. Opening `index.html` directly from disk will not work, because browsers block modules and models loaded from `file://`.

```bash
git clone https://github.com/sylvia-barick/Penguin_game.git
cd Penguin_game
python3 -m http.server 8000
```

Then open <http://localhost:8000>. You need an internet connection, since Three.js loads from the jsDelivr CDN, and a browser with WebGL 2.

## Game workflow

### Overall flow

```mermaid
flowchart TD
    A[Open the page] --> B[Load models, audio and saved high score]
    B --> C[Build scene, effects and object pools]
    C --> D[Warm up shaders]
    D --> E[Title screen with animated demo]
    E -->|PLAY| F[Reset score, combo and 5 glacier points]
    F --> G[Start wave]
    G --> H[Orcas swim toward the ledge]
    H --> I{What happens?}
    I -->|Orca is blasted| J[Add score and combo]
    I -->|Orca reaches the ledge| K[Lose 1 glacier point and reset combo]
    J --> L{Wave cleared?}
    K --> M{Any glacier points left?}
    M -->|No| N[Game over screen]
    M -->|Yes| L
    L -->|No| H
    L -->|Yes| O[Short pause, repair 1 point after every 3rd wave]
    O --> P[Next wave: more and faster orcas]
    P --> G
    N --> Q[Save high score if beaten]
    Q -->|PLAY AGAIN| F
```

### Screen states

```mermaid
stateDiagram-v2
    [*] --> title: assets loaded
    title --> playing: PLAY
    playing --> gameover: glacier points reach 0
    gameover --> playing: PLAY AGAIN
```

### What one grenade does

```mermaid
flowchart TD
    A[Throw input] --> B{Playing and cooldown finished?}
    B -->|No| C[Ignore the throw]
    B -->|Yes| D[Launch along a parabolic arc]
    D --> E{Touches an orca or the water?}
    E -->|Not yet| D
    E -->|Yes| F[Main explosion, radius 5.2]
    F --> G[Release 3 cluster bomblets]
    G --> H[Each bomblet explodes, radius 3.8]
    F --> I[Damage orcas in range by 1]
    H --> I
    I --> J{Orca health at 0?}
    J -->|No| K[CRACK popup, knockback, combo timer extended]
    J -->|Yes| L[Combo +1 and score added]
    L --> M{Was it a Pod Leader?}
    M -->|Yes| N[Bonus explosion, radius 6.4]
    N --> I
    M -->|No| O[Orca is launched into the air]
```

### Each frame

```mermaid
flowchart LR
    A[Read input] --> B[Update cooldown and combo timers]
    B --> C[Spawn orcas or advance wave]
    C --> D[Animate penguin and aim arc]
    D --> E[Move grenades and resolve blasts]
    E --> F[Move orcas and check breaches]
    F --> G[Update effects, water and camera]
    G --> H[Update HUD]
    H --> I[Render with bloom]
    I --> A
```

## Game rules in detail

### Orcas

| Type | Health | Base points | Base speed | Behaviour |
| --- | --- | --- | --- | --- |
| Scout | 1 | 100 | 3.6 – 4.5 | Gentle weaving |
| Weaver | 1 | 140 | 4.3 – 5.2 | Wide, fast side-to-side weaving |
| Charger | 2 | 220 | 4.9 – 5.6 | Fast and nearly straight |
| Pod Leader | 3 | 400 | 3.3 – 3.8 | Slow and large, explodes when defeated |

Speed rises by 8.5% of the base value with each wave.

### Waves

- Wave `n` contains `6 + 3 × n` orcas, so wave 1 has 9 and wave 2 has 12.
- The base gap between spawns starts at 1.44 s and shrinks each wave to a minimum of 0.58 s, with some random variation.
- There is a 1.65 s pause between waves.
- After every 3rd wave, one lost glacier point is repaired.

Chance of each orca type:

| Wave | Scout | Weaver | Charger | Pod Leader |
| --- | --- | --- | --- | --- |
| 1 | 72% | 28% | – | – |
| 2 | 45% | 35% | 20% | – |
| 3 and later | 26% | 32% | 28% | 14% |

The first orca of a run is always a Scout.

### Scoring

```text
points = base points × combo × chain bonus
```

- **Combo** goes up by 1 per defeated orca, before the points are calculated, so the first kill scores at x2. The maximum is x12.
- **Combo timer** lasts 3.2 s after each kill. The combo resets when it expires or when an orca hits the glacier.
- **Chain bonus** is 1.5 when the kill comes from a bomblet or a Pod Leader blast, or when the same grenade has hit 2 or more orcas. Otherwise it is 1.

Example: a Weaver defeated by a bomblet at combo x4 is worth `140 × 4 × 1.5 = 840` points.

### Grenades

| Setting | Value |
| --- | --- |
| Throw cooldown | 0.36 s |
| Flight time | 0.46 – 0.76 s, depending on distance |
| Main blast radius | 5.2 |
| Bomblets per grenade | 3 |
| Bomblet blast radius | 3.8 |
| Damage per blast | 1 |

## Code architecture

```mermaid
flowchart TD
    HTML[index.html: page, HUD markup and CSS] --> BUNDLE[dist/bundle.js: compiled game]
    BUNDLE -. built from .-> MAIN[main.ts: boot, input, rules and loop]
    MAIN --> SCENE[scene.ts: renderer, camera, water and lighting]
    MAIN --> ENT[entities.ts: penguin, grenades and orcas]
    MAIN --> VFX[vfx.ts: particles, rings and snow]
    MAIN --> HUD[hud.ts: score, banners and popups]
    MAIN --> WARM[shaderWarmup.ts: shader precompile]
    MAIN --> KIT[web-kit: audio and saved data]
    MAIN --> ASSETS[assets: models and audio]
```

| File | Responsibility |
| --- | --- |
| [`src/main.ts`](src/main.ts) | Loads assets, handles input, runs waves, scoring and the main loop |
| [`src/entities.ts`](src/entities.ts) | `PenguinController`, `GrenadeManager` and `OrcaManager` |
| [`src/scene.ts`](src/scene.ts) | Renderer, bloom, sky, water shader, glacier, aim reticle and camera |
| [`src/vfx.ts`](src/vfx.ts) | Explosions, smoke, splashes, shockwaves, flashes and snowfall |
| [`src/hud.ts`](src/hud.ts) | HUD values, overlays, wave banner and floating score popups |
| [`src/shaderWarmup.ts`](src/shaderWarmup.ts) | Compiles shaders during loading to avoid stutter in play |
| [`src/types.ts`](src/types.ts) | Shared TypeScript types |

**Performance choices**

- Grenades (36), orcas (24) and particles come from fixed pools instead of being created during play.
- Particles use instanced meshes, which keeps draw calls low.
- Pixel ratio is capped at 1.5, and bloom is set up at half resolution.
- Each simulation step is capped at 0.05 s, so a slow frame cannot cause a large jump.

## Project structure

```text
Penguin_game/
├── index.html            Page, HUD markup and styles
├── dist/
│   └── bundle.js         Compiled game loaded by the page
├── src/                  TypeScript source
│   ├── main.ts
│   ├── entities.ts
│   ├── scene.ts
│   ├── vfx.ts
│   ├── hud.ts
│   ├── shaderWarmup.ts
│   └── types.ts
├── assets/
│   ├── audio/            Music and sound effects
│   ├── fonts/            Lilita One and Varela Round
│   └── models/           Penguin, orca, grenade and ice props (.glb)
├── scripts/
│   ├── build_models.py   Generates the 3D models with Blender
│   └── build_sfx.py      Synthesizes the sound effects with NumPy
├── docs/
│   └── screenshot.jpg
├── vercel.json           Static hosting settings
└── LICENSES.txt          Third-party license texts
```

## Assets

The models and sound effects are generated by code:

- `scripts/build_models.py` needs Blender's Python (`bpy`) and writes the four `.glb` models.
- `scripts/build_sfx.py` needs NumPy and writes the ten `.wav` effects.

The generated files are already in the repository, so you only need these scripts to change them. Both write to `/workspace/assets/...`; edit `OUT_DIR` at the top of each script before running it. The background music, `bgm.mp3`, is not produced by either script.

## Debug handle

The running game is exposed as `window.game` in the browser console, which is useful for testing:

| Call | Effect |
| --- | --- |
| `game.state` | Current score, wave, combo, lives and aim |
| `game.start()` / `game.restart()` | Start a new run |
| `game.pause()` / `game.resume()` | Pause or resume the simulation |
| `game.setAim(x, z)` | Move the aim point |
| `game.throwAt(x, z)` | Throw at a point; returns whether it was thrown |
| `game.sim(seconds)` | Advance the simulation by a number of seconds |
| `game.triggerGameOverForTest()` | Jump to the game over screen |

## Deployment

Live site: <https://penguingame-blond.vercel.app>

The site is static, so Vercel serves the repository as it is with no build step. [`vercel.json`](vercel.json) holds the settings.

```mermaid
flowchart LR
    A[Push to main] --> B[GitHub]
    B --> C[Vercel detects the push]
    C --> D[Static files published]
    D --> E[Live site updated]
```

## Known limitations

- **The bundle cannot be rebuilt from this repository alone.** There is no `package.json` or build setup, and the source imports `@pillowfort/web-kit`, which is not included. Changes in `src/` do not affect the game until `dist/bundle.js` is rebuilt.
- **It does not work offline,** because Three.js loads from a CDN.
- **There is no on-screen pause button.** Pausing is only available through `window.game`.
- **High scores are local** to each browser. There is no online leaderboard.

## Licenses

Third-party license texts are in [`LICENSES.txt`](LICENSES.txt), and the font license is in [`assets/fonts/OFL.txt`](assets/fonts/OFL.txt). No license has been chosen for the game's own code yet.
