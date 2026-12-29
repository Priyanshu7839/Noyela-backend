import pickle, numpy as np, sys
TEST = {"01", "05", "10", "15", "11", "24", "09"}          # voices it never learns from: UK, US, AU, Indian x2, ZA, US older
Z = {k: v.astype(np.float32) for k, v in np.load("../fixed/models/hey_noyela.npz").items()}; bank = {k: v.astype(np.float32) for k, v in np.load("../fixed/models/teach_bank.npz").items()}
def first(E):
    n = len(E) - 15; W = np.lib.stride_tricks.sliding_window_view(E, 16, axis=0).transpose(0, 2, 1)[:n]; f = ((W - Z["mu"]) / Z["sd"]).reshape(n, -1)
    return np.concatenate([np.maximum(f @ Z[f"w{i}0"] + Z[f"b{i}0"], 0) for i in range(2)], 1)
sig = lambda x: 1 / (1 + np.exp(-np.clip(x, -30, 30)))
def score(H, P):
    out = 0
    for i in range(2):
        w1, b1, w2, b2 = P[i]; out = out + sig((np.maximum(H[:, 96 * i:96 * i + 96] @ w1 + b1, 0) @ w2 + b2)[:, 0]) / 2
    return out
old = [[Z[f"{a}{i}{j}"].copy() for j in (1, 2) for a in "wb"] for i in range(2)]
def fit(X, y, w, P0, steps=9000, lr=1e-3, l2=1e-4, seed=0, keep=2e-3):
    r = np.random.default_rng(seed); P = [p.copy() for p in P0]; M = [np.zeros_like(p) for p in P]; V = [np.zeros_like(p) for p in P]; pr = w / w.sum(); idx = r.choice(len(X), (steps, 512), p=pr)
    for t in range(1, steps + 1):
        x, yy = X[idx[t - 1]], y[idx[t - 1]]; x = x * (r.random(x.shape) > .1) / .9; w1, b1, w2, b2 = P; a = x @ w1 + b1; h = np.maximum(a, 0); e = (sig((h @ w2 + b2)[:, 0]) - yy)[:, None] / len(x)
        d = (e @ w2.T) * (a > 0); G = [x.T @ d, d.sum(0), h.T @ e, e.sum(0)]; c = lr * .5 * (1 + np.cos(np.pi * t / steps))
        for k in range(4):
            g = G[k] + keep * (P[k] - P0[k]) / 10; M[k] = .9 * M[k] + .1 * g; V[k] = .999 * V[k] + .001 * g * g; P[k] = P[k] - c * (M[k] / (1 - .9 ** t)) / (np.sqrt(V[k] / (1 - .999 ** t)) + 1e-8)
    return P
m3 = lambda p: np.convolve(p, np.ones(3) / 3, "valid")
def starts(p, l): a = m3(p) > l; return int((np.diff(a.astype(int)) == 1).sum() + a[0])
if __name__ == "__main__":
    D = [(k, s, first(E), end) for f in ("speech", "quiet", "crowd") for k, s, E, end in pickle.load(open(f + ".pkl", "rb"))]
    voice = lambda s: s.split("/")[-1][:2]; train = lambda k, s: k in ("quiet", "her", "crowd") or voice(s) not in TEST
    pos = np.concatenate([H[e:e + 4] for k, s, H, e in D if k == "pos" and train(k, s)]); early = np.concatenate([H[:max(1, e - 6)] for k, s, H, e in D if k == "pos" and train(k, s)])
    neg = np.concatenate([H for k, s, H, e in D if k in ("neg", "her") and train(k, s)]); quiet = np.concatenate([H for k, s, H, e in D if k == "quiet"])
    crowd = np.concatenate([H for k, s, H, e in D if k == "crowd"])
    print("training examples: name", len(pos), "+", len(bank["pos"]), "| speech", len(neg), "| quiet", len(quiet), "| before the name", len(early), "| original others", len(bank["neg"]))
    groups = [(bank["pos"], 1, .22), (pos, 1, .22), (bank["neg"], 0, .16), (neg, 0, .16), (quiet, 0, .15), (crowd, 0, .2), (early, 0, .06)]
    X = np.concatenate([g[0] for g in groups]); y = np.concatenate([np.full(len(g[0]), g[1], np.float32) for g in groups]); w = np.concatenate([np.full(len(g[0]), g[2] / len(g[0])) for g in groups])
    for rnd in range(3):                                   # second round: more weight on what still fools it
        new = [fit(X[:, 96 * i:96 * i + 96], y, w, old[i] if rnd == 0 else new[i], seed=i + 10 * rnd) for i in range(2)]
        w = w * np.where((y == 0) & (score(X, new) > .2), 4, 1)
    np.savez("new3.npz", **{**Z, **{f"{a}{i}{j}": new[i][2 * (j - 1) + (a == "b")] for i in range(2) for j in (1, 2) for a in "wb"}})
    print("original recordings still accepted (score over 0.5): before %.1f%%, after %.1f%%" % tuple(100 * (score(bank["pos"], p) > .5).mean() for p in (old, new)))
    r = np.random.default_rng(3); add = np.concatenate([quiet[r.choice(len(quiet), 5000, False)], crowd[r.choice(len(crowd), 4000, False)], neg[r.choice(len(neg), 3000, False)]])
    np.savez_compressed("teach_bank_new.npz", pos=bank["pos"].astype(np.float16), neg=np.concatenate([bank["neg"], add]).astype(np.float16))
    for name, P in (("BEFORE", old), ("AFTER", new)):
        print(name)
        for l in (.4, .5, .6, .7):
            hit = [m3(score(H, P)).max() > l for k, s, H, e in D if k == "pos" and not train(k, s)]; ind = [m3(score(H, P)).max() > l for k, s, H, e in D if k == "pos" and voice(s) in ("15", "11")]
            fs = [starts(score(H, P), l) for k, s, H, e in D if k == "neg" and not train(k, s)]
            print(f"  threshold {l}: new voices recognised {100 * np.mean(hit):.0f}% (Indian {100 * np.mean(ind):.0f}%), other speech {sum(fs)} false in {len(fs)} clips")
