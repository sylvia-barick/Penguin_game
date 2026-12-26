"""Synthesize punchy, cartoony layered WAV sound effects for Penguin Grenade Blitz."""
import os
import wave
import numpy as np

OUT_DIR = "/workspace/assets/audio"
os.makedirs(OUT_DIR, exist_ok=True)
SR = 44100


def save_wav(name, samples):
    samples = np.asarray(samples, dtype=np.float32)
    peak = np.max(np.abs(samples))
    if peak > 0.95:
        samples = samples / peak * 0.92
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
    path = os.path.join(OUT_DIR, name)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())
    print(f"Wrote {path} ({len(samples) / SR:.2f}s)")


def lowpass(x, cutoff_hz):
    rc = 1.0 / (2.0 * np.pi * cutoff_hz)
    dt = 1.0 / SR
    alpha = dt / (rc + dt)
    y = np.zeros_like(x)
    y[0] = alpha * x[0]
    for i in range(1, len(x)):
        y[i] = y[i - 1] + alpha * (x[i] - y[i - 1])
    return y


def make_throw():
    dur = 0.22
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Rising whoosh + cartoon zip
    freq = 280.0 + 780.0 * (t / dur) ** 1.3
    phase = 2 * np.pi * np.cumsum(freq) / SR
    tone = np.sin(phase) * np.exp(-t * 10.0) * 0.35
    noise = np.random.default_rng(1).uniform(-1, 1, len(t))
    whoosh = lowpass(noise, 1400) * np.sin(np.pi * t / dur) * 0.65
    save_wav("throw.wav", tone + whoosh)


def make_explosion_big():
    dur = 0.72
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(2)
    # Punchy sub drop
    sub_freq = 145.0 * np.exp(-t * 7.5) + 34.0
    sub_phase = 2 * np.pi * np.cumsum(sub_freq) / SR
    sub = np.tanh(np.sin(sub_phase) * 2.2) * np.exp(-t * 4.5) * 0.75
    # Fire roar noise
    n = rng.uniform(-1, 1, len(t))
    roar = lowpass(n, 750) * np.exp(-t * 3.8) * 0.70
    # Crackly top burst
    crackle = lowpass(rng.uniform(-1, 1, len(t)), 3600) * np.exp(-t * 14.0) * 0.55
    # Cartoon pop transient
    pop = np.sin(2 * np.pi * 240 * t) * np.exp(-t * 45.0) * 0.5
    save_wav("explosion_big.wav", sub + roar + crackle + pop)


def make_explosion_mini():
    dur = 0.34
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(3)
    freq = 260.0 * np.exp(-t * 14.0) + 65.0
    phase = 2 * np.pi * np.cumsum(freq) / SR
    punch = np.tanh(np.sin(phase) * 1.9) * np.exp(-t * 9.0) * 0.68
    snap = lowpass(rng.uniform(-1, 1, len(t)), 2400) * np.exp(-t * 12.0) * 0.55
    save_wav("explosion_mini.wav", punch + snap)


def make_splash():
    dur = 0.40
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(4)
    n = rng.uniform(-1, 1, len(t))
    water = (lowpass(n, 2200) - lowpass(n, 320)) * np.exp(-t * 6.5) * 0.75
    bloop_f = 180.0 + 340.0 * (t / dur)
    bloop = np.sin(2 * np.pi * np.cumsum(bloop_f) / SR) * np.exp(-t * 16.0) * 0.32
    save_wav("splash.wav", water + bloop)


def make_combo():
    dur = 0.36
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Bright 2-note arcade arpeggio chime (C6 -> G6)
    s1 = np.sin(2 * np.pi * 1046.5 * t) * np.exp(-t * 10.0) * (t < 0.14)
    t2 = np.maximum(0.0, t - 0.08)
    s2 = (np.sin(2 * np.pi * 1568.0 * t2) + 0.35 * np.sin(2 * np.pi * 3136.0 * t2)) * np.exp(-t2 * 9.0) * (t >= 0.08)
    save_wav("combo.wav", (s1 + s2) * 0.65)


def make_orca_hit():
    dur = 0.26
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Playful cartoon boing/honk confirmation
    freq = 320.0 + 260.0 * np.sin(2 * np.pi * 14.0 * t) * np.exp(-t * 8.0) + 220.0 * (t / dur)
    phase = 2 * np.pi * np.cumsum(freq) / SR
    sig = (np.sin(phase) + 0.4 * np.sin(2 * phase)) * np.exp(-t * 9.0) * 0.65
    save_wav("orca_hit.wav", sig)


def make_breach():
    dur = 0.55
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(7)
    # Deep glacier slam + ice crack
    thud_f = 110.0 * np.exp(-t * 8.0) + 36.0
    thud = np.tanh(np.sin(2 * np.pi * np.cumsum(thud_f) / SR) * 2.4) * np.exp(-t * 5.0) * 0.78
    crack = lowpass(rng.uniform(-1, 1, len(t)), 4200) * np.exp(-t * 16.0) * 0.55
    alarm = np.sin(2 * np.pi * 210 * t) * np.exp(-t * 6.0) * 0.25
    save_wav("breach.wav", thud + crack + alarm)


def make_wave_clear():
    dur = 0.75
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    notes = [(0.0, 523.25), (0.11, 659.25), (0.22, 783.99), (0.34, 1046.5)]
    sig = np.zeros_like(t)
    for start, f in notes:
        dt = np.maximum(0.0, t - start)
        mask = t >= start
        env = np.exp(-dt * 6.5) * mask
        sig += (np.sin(2 * np.pi * f * dt) + 0.3 * np.sin(4 * np.pi * f * dt)) * env * 0.35
    save_wav("wave_clear.wav", sig)


def make_gameover():
    dur = 0.85
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    notes = [(0.0, 440.0), (0.18, 392.0), (0.36, 349.23), (0.54, 261.63)]
    sig = np.zeros_like(t)
    for start, f in notes:
        dt = np.maximum(0.0, t - start)
        mask = t >= start
        env = np.exp(-dt * 4.5) * mask
        sig += (np.sin(2 * np.pi * f * dt) + 0.35 * np.sin(6 * np.pi * f * dt)) * env * 0.35
    save_wav("gameover.wav", sig)


def make_ui_click():
    dur = 0.08
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    sig = np.sin(2 * np.pi * 880 * t) * np.exp(-t * 48.0) * 0.5
    save_wav("ui_click.wav", sig)


if __name__ == "__main__":
    make_throw()
    make_explosion_big()
    make_explosion_mini()
    make_splash()
    make_combo()
    make_orca_hit()
    make_breach()
    make_wave_clear()
    make_gameover()
    make_ui_click()
    print("All SFX generated.")
