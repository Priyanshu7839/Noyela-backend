import numpy as np, wave, glob, os
from livekit import rtc
from scipy.signal import resample_poly, lfilter
SR, F = 16000, 160
def mic(x, gain=2.4):
    """The same path as on the Pi: echo canceller, noise suppression, high pass, then the volume boost."""
    apm = rtc.AudioProcessingModule(echo_cancellation=True, noise_suppression=True, high_pass_filter=True)
    x = np.clip(x, -32768, 32767).astype(np.int16); out = []; z = bytes(F * 2)
    for i in range(0, len(x) - F + 1, F):
        apm.process_reverse_stream(rtc.AudioFrame(bytearray(z), SR, 1, F)); apm.set_stream_delay_ms(180)
        f = rtc.AudioFrame(bytearray(x[i:i + F].tobytes()), SR, 1, F); apm.process_stream(f); out.append(np.frombuffer(bytes(f.data), np.int16))
    return np.clip(np.concatenate(out).astype(np.float32) * gain, -32768, 32767)
def rms(x): return np.sqrt(np.mean(x ** 2) + 1e-9)
def colour(n, r, slope):
    f = np.fft.rfftfreq(n, 1 / SR); f[0] = f[1]; return np.fft.irfft(np.fft.rfft(r.normal(size=n)) * f ** (-slope / 2), n)
def level(x, l): return x / rms(x) * l
def bursts(n, r, make, every, dur):
    """Exact zeros with sounds in between, as from a microphone that mutes itself."""
    x = np.zeros(n); t = 0
    while True:
        t += int(r.exponential(every) * SR) + 800; d = int(r.uniform(*dur) * SR)
        if t + d >= n: return x
        y = make(d); k = min(80, d // 4); w = np.ones(d); w[:k] = np.linspace(0, 1, k); w[-k:] = np.linspace(1, 0, k); x[t:t + d] += y * w; t += d
def click(d, r):
    t = np.arange(d) / SR; y = np.zeros(d)
    for f in r.uniform(80, 3500, 5): y += r.normal() * np.sin(2 * np.pi * f * t) * np.exp(-t * r.uniform(15, 120))
    return level(y, 10 ** r.uniform(1.5, 3.4))
def quiet(kind, seconds, seed):
    r, n = np.random.default_rng(seed), int(seconds * SR); t = np.arange(n) / SR
    if kind == "digital silence": return np.zeros(n)
    if kind == "quiet room": return level(colour(n, r, r.uniform(.5, 1.5)), 10 ** r.uniform(.5, 1.5))
    if kind == "fan or AC": return level(colour(n, r, 1.2) + .8 * sum(np.sin(2 * np.pi * f * t + r.uniform(0, 6)) for f in (50, 100, 150, 237)) * .3, 10 ** r.uniform(1.6, 2.6)) * (1 + .15 * np.sin(2 * np.pi * r.uniform(.1, 2) * t))
    if kind == "mic opening and closing": return bursts(n, r, lambda d: level(colour(d, r, r.uniform(0, 1.5)), 10 ** r.uniform(.8, 2.6)), 1.2, (.1, 1.2))
    if kind == "clicks and knocks": return bursts(n, r, lambda d: click(d, r), 1.0, (.05, .4)) + level(colour(n, r, 1), 8)
    if kind == "electric hum": return level(sum(np.sin(2 * np.pi * 50 * k * t) / k for k in range(1, 12)), 10 ** r.uniform(1, 2.3)) + level(colour(n, r, 1), 5)
    if kind == "breaths and rustle": 
        def b(d): e = np.hanning(d); return level(np.diff(colour(d + 1, r, r.uniform(-.5, .8))) if r.random() < .5 else colour(d, r, .3), 10 ** r.uniform(1.5, 2.9)) * e
        return bursts(n, r, b, 1.0, (.2, 1.0)) + level(colour(n, r, 1), 8)
    if kind == "beeps and tones": return bursts(n, r, lambda d: level(np.sin(2 * np.pi * r.uniform(200, 3500) * np.arange(d) / SR) * np.hanning(d), 10 ** r.uniform(1.5, 3)), 1.5, (.1, .8)) + level(colour(n, r, 1), 8)
KINDS = ["digital silence", "quiet room", "fan or AC", "mic opening and closing", "clicks and knocks", "electric hum", "breaths and rustle", "beeps and tones"]
def wav(p):
    with wave.open(p) as w: x, sr = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32), w.getframerate()
    return resample_poly(x, SR, sr) if sr != SR else x
