"""Every sound goes through the Pi's microphone path and the unchanged listening layers. Saves what the decision part sees."""
import sys, glob, os, pickle, numpy as np, wake
from sounds import *
from concurrent.futures import ProcessPoolExecutor
def room(x, r):
    if r.random() < .25: return x
    n = int(r.uniform(.12, .5) * SR); ir = r.normal(size=n) * np.exp(-np.arange(n) / SR * r.uniform(8, 25)); ir *= r.uniform(.1, .6) / np.sqrt((ir ** 2).sum()); ir[0] += 1
    return np.convolve(x, ir)
def back(n, r):
    k = r.choice(["quiet room", "quiet room", "fan or AC", "electric hum", "clicks and knocks"]); x = quiet(k, n / SR + .1, int(r.integers(1e9)))[:n]
    return level(x, 10 ** r.uniform(.3, 1.9))
def embs(x, seed):
    np.random.seed(seed % 2 ** 32); s = wake.Scorer(); s.mine = None; E = [np.array(e) for e in s.embs][-15:]
    for i in range(0, len(x) - 1279, 1280): s.step(x[i:i + 1280]); E.append(s.embs[-1])
    return np.array(E, np.float32)                       # frame t uses rows t .. t+15
def job(a):
    kind, src, seed = a; r = np.random.default_rng(seed)
    if kind == "quiet": return kind, src, embs(mic(quiet(src, 240, seed)), seed), None
    x = wav(src); lv = np.abs(x); on = np.where(np.convolve(lv, np.ones(320) / 320, "same") > lv.max() * .03)[0]; x = x[on[0]:on[-1] + 1]
    if kind != "her": x = resample_poly(x, 100, int(r.integers(92, 109)))
    lead, tail = int(r.uniform(1.2, 1.8) * SR), int(1.0 * SR); y = room(level(x, 10 ** r.uniform(2.0, 3.2)), r); z = np.zeros(lead + len(y) + tail); z[lead:lead + len(y)] = y
    return kind, src, embs(mic(z + back(len(z), r)), seed), int(np.ceil((lead + len(x)) / 1280))
if __name__ == "__main__":
    part = sys.argv[1]; jobs = []
    if part == "speech":
        for i, p in enumerate(sorted(glob.glob("pos/*.wav"))): jobs += [("pos", p, 1000 * i + k) for k in range(5) if os.path.getsize(p) > 5000]
        for i, p in enumerate(sorted(glob.glob("neg/*.wav"))): jobs += [("neg", p, 7 + 1000 * i + k) for k in range(2) if os.path.getsize(p) > 5000]
        for i, p in enumerate(sorted(glob.glob("voice/*.wav"))): jobs += [("her", p, 5 + 1000 * i + k) for k in range(2)]
    else: jobs = [("quiet", k, s) for k in KINDS for s in ([101, 102, 103] if k != "digital silence" else [101])]
    with ProcessPoolExecutor(6) as ex: out = list(ex.map(job, jobs, chunksize=4 if part == "speech" else 1))
    pickle.dump(out, open(part + ".pkl", "wb")); print(part, len(out), "clips,", round(sum(len(o[2]) for o in out) * .08 / 60), "minutes")
