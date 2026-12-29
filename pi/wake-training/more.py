import pickle, numpy as np, check, feats
from sounds import *
from concurrent.futures import ProcessPoolExecutor
def job(a): k, s = a; return "crowd", k, feats.embs(mic(check.unseen(k, 240, s)), s), None
if __name__ == "__main__":
    J = [(k, s) for k in ("learn 1", "learn 2", "learn 3") for s in (501, 502, 503, 504)] + [("learn music", s) for s in (601, 602, 603)] + [("learn fan", s) for s in (701, 702, 703, 704, 705)]
    with ProcessPoolExecutor(6) as ex: pickle.dump(list(ex.map(job, J)), open("crowd.pkl", "wb"))
