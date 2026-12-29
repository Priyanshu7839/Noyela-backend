import sys, numpy as np, glob, time
from sounds import *; import sounds, feats, train
from concurrent.futures import ProcessPoolExecutor
TALKS = ["ordinary talk, one person", "ordinary talk, two at once"]
UN = ["running water*", "hair dryer*", "music*", "people talking*", "fan changing speed*"]
def crowd(n, r, people, files, gap=1.5):
    x = np.zeros(n)
    for _ in range(people):
        p = 0
        while p < n: y = wav(files[r.integers(len(files))]); y = feats.room(level(y, 10 ** r.uniform(2, 2.9)), r); m = min(len(y), n - p); x[p:p + m] += y[:m]; p += m + int(r.uniform(0, gap) * SR)
    return x
def ordinary(f): return f[4:6] == "11" or int(f[7:-4]) >= 9
def unseen(k, sec, seed):
    r = np.random.default_rng(seed); n = int(sec * SR); t = np.arange(n) / SR
    if k in TALKS: return crowd(n, r, 1 + TALKS.index(k), [f for f in sorted(glob.glob("neg/*.wav")) if f[4:6] in train.TEST and ordinary(f)])
    if k == "learn fan": return unseen(UN[4], sec, seed)
    if k.startswith("learn"):
        F = [f for f in sorted(glob.glob("neg/*.wav")) if f[4:6] not in train.TEST]
        return unseen(UN[2], sec, seed) if k == "learn music" else crowd(n, r, int(k[-1]), F, .6)
    if k == UN[0]: return level(np.diff(colour(n + 1, r, .6)) + sum(bursts(n, r, lambda d: np.sin(2 * np.pi * np.linspace(r.uniform(400, 900), r.uniform(900, 2500), d) * np.arange(d) / SR) * np.hanning(d), .15, (.02, .08)) for _ in range(3)) * .4, 10 ** r.uniform(2, 2.8))
    if k == UN[1]: f = r.uniform(180, 420); return level(colour(n, r, .4) + sum(np.sin(2 * np.pi * f * h * t + .5 * np.sin(2 * np.pi * 3 * t)) / h for h in range(1, 6)) * .5, 10 ** r.uniform(2.3, 3))
    if k == UN[2]:
        x = np.zeros(n); p = 0
        while p < n - SR: d = int(r.uniform(.2, .7) * SR); root = 110 * 2 ** (r.integers(0, 24) / 12); tt = np.arange(d) / SR; x[p:p + d] += sum(np.sin(2 * np.pi * root * m * h * tt) / h for m in (1, 1.26, 1.5) for h in range(1, 6)) * np.exp(-3 * tt); p += d
        return level(x, 10 ** r.uniform(2, 3))
    if k == UN[3]:
        x = np.zeros(n); F = [f for f in sorted(glob.glob("neg/*.wav")) if f[4:6] in train.TEST]
        for _ in range(3):
            p = 0
            while p < n: y = wav(F[r.integers(len(F))]); y = level(y, 10 ** r.uniform(2, 2.9)); m = min(len(y), n - p); x[p:p + m] += y[:m]; p += m + int(r.uniform(0, 1.5) * SR)
        return x
    f = np.cumsum(30 + 60 * (1 + np.sin(2 * np.pi * t / r.uniform(6, 20)))) / SR; return level(colour(n, r, 1.1) + sum(np.sin(2 * np.pi * f * h) / h for h in range(1, 8)) * .7, 10 ** r.uniform(1.8, 2.7))
def job(a):
    k, seed = a; np.random.seed(seed); return k, train.first(feats.embs(mic(unseen(k, 300, seed) if k in UN + TALKS else quiet(k, 300, seed)), seed + 9000))
if __name__ == "__main__":
    z = np.load(__import__("os").environ.get("M", "new2.npz")); new = [[z[f"{a}{i}{j}"] for j in (1, 2) for a in "wb"] for i in range(2)]; seeds = [int(s) for s in sys.argv[2:]]; kinds = {"unseen": UN, "talk": TALKS}.get(sys.argv[1], KINDS[1:])
    R = {k: [] for k in kinds}
    with ProcessPoolExecutor(6) as ex:
        for k, H in ex.map(job, [(k, s) for k in kinds for s in seeds]): R[k].append(H)
    print(f"{5 * len(seeds)} minutes each: false starts   BEFORE 0.4  0.7 | AFTER 0.4  0.5  0.6  0.7 | highest after")
    for k, Hs in R.items(): print(f"{k:38s}", *[f"{sum(train.starts(train.score(H, train.old), l) for H in Hs):6d}" for l in (.4, .7)], "|", *[f"{sum(train.starts(train.score(H, new), l) for H in Hs):6d}" for l in (.4, .5, .6, .7)], "|", f"{max(train.m3(train.score(H, new)).max() for H in Hs):.2f}")
