"""Еталонне ТОЧНЕ розв'язання задачі розподілу (MILP, HiGHS через scipy) - для перевірки TypeScript-планувальника
backend/src/planning/core/planner.ts. Постановка ідентична (див. шапку planner.ts). CP-SAT дав би той самий оптимум;
OR-Tools у середовищі розробки недоступний, тому еталоном обрано HiGHS.

  python ml/allocation/milp_reference.py --out backend/test/planner-golden.json [--n-instances 30]
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import lil_matrix

W_DEFAULT = {"unassigned": 1_000_000, "late": 1_000, "balance": 100, "fit": 10}
MAX_LEVEL = 5


def prepare(inst):
    tasks, members, opt = inst["tasks"], inst["members"], inst["options"]
    W = {**W_DEFAULT, **opt.get("weights", {})}
    sp = opt.get("skillPenalty", 0.0)
    n, m = len(tasks), len(members)
    fit = np.zeros((n, m)); elig = np.zeros((n, m), bool); dur = np.zeros((n, m))
    for i, t in enumerate(tasks):
        for j, mb in enumerate(members):
            req = t["required"]
            fit[i, j] = 1.0 if not req else np.mean([min(1.0, mb["skills"].get(r["skill"], 0) / MAX_LEVEL) for r in req])
            elig[i, j] = all(mb["skills"].get(r["skill"], 0) >= r["minLevel"] for r in req)
            dur[i, j] = t["hours"][j] * (1 + sp * (1 - fit[i, j]))
    order = sorted(range(n), key=lambda i: (math.inf if tasks[i]["dueDay"] is None else tasks[i]["dueDay"], -tasks[i]["priority"], tasks[i]["id"]))
    pw = [2 ** (max(1, min(3, round(t["priority"]))) - 1) for t in tasks]
    return W, n, m, fit, elig, dur, order, pw


def solve_milp(inst, time_limit=120):
    tasks, members = inst["tasks"], inst["members"]
    W, n, m, fit, elig, dur, order, pw = prepare(inst)
    xs = {(i, j): k for k, (i, j) in enumerate((i, j) for i in range(n) for j in range(m) if elig[i, j])}
    nx = len(xs); late_idx = {i: nx + k for k, i in enumerate([i for i in range(n) if tasks[i]["dueDay"] is not None])}
    u_idx = nx + len(late_idx); nv = u_idx + 1
    c = np.zeros(nv)
    for (i, j), k in xs.items():
        c[k] = -W["unassigned"] * pw[i] - W["fit"] * fit[i, j]       # (1 - Σx) → −W·pw·x (+ константа)
    for i, k in late_idx.items():
        c[k] = W["late"] * pw[i]
    c[u_idx] = W["balance"]
    const = W["unassigned"] * sum(pw)
    rows, lo, hi = [], [], []
    A = lil_matrix((0, nv))
    cons = []
    def add(coefs, l, h):
        cons.append((coefs, l, h))
    for i in range(n):  # не більше одного виконавця
        co = {xs[i, j]: 1.0 for j in range(m) if (i, j) in xs}
        if co: add(co, -np.inf, 1.0)
    for j, mb in enumerate(members):
        off, cap = mb["currentLoadHours"], mb["capacityHours"]
        co = {xs[i, j]: dur[i, j] for i in range(n) if (i, j) in xs}
        add(co, -np.inf, max(cap, off) - off)                      # місткість
        if cap > 0:                                                # U ≥ 100·(off + Σ d x)/cap
            co2 = {k: 100 * v / cap for k, v in co.items()}; co2[u_idx] = -1.0
            add(co2, -np.inf, -100 * off / cap)
    pos = {i: p for p, i in enumerate(order)}
    for i, kl in late_idx.items():
        due = tasks[i]["dueDay"]
        for j, mb in enumerate(members):
            if (i, j) not in xs: continue
            off, hpd = mb["currentLoadHours"], mb["hoursPerDay"]
            ks = [k for k in range(n) if (k, j) in xs and pos[k] <= pos[i]]
            M = (off + sum(dur[k, j] for k in range(n) if (k, j) in xs)) / hpd + 1
            # late_i ≥ (off + Σ_{k≤i} d_kj x_kj)/hpd − due − M(1 − x_ij)
            co = {kl: 1.0}
            for k in ks: co[xs[k, j]] = co.get(xs[k, j], 0.0) - dur[k, j] / hpd
            co[xs[i, j]] = co.get(xs[i, j], 0.0) - M
            add(co, off / hpd - due - M, np.inf)
    A = lil_matrix((len(cons), nv)); L = np.zeros(len(cons)); H = np.zeros(len(cons))
    for r, (co, l, h) in enumerate(cons):
        for k, v in co.items(): A[r, k] = v
        L[r], H[r] = l, h
    integrality = np.r_[np.ones(nx), np.zeros(nv - nx)]
    lb = np.zeros(nv); ub = np.r_[np.ones(nx), np.full(nv - nx, np.inf)]
    res = milp(c, constraints=LinearConstraint(A.tocsr(), L, H), integrality=integrality, bounds=Bounds(lb, ub), options={"time_limit": time_limit, "mip_rel_gap": 0.0})
    if res.x is None: return None
    return {"objective": float(res.fun + const), "status": int(res.status), "optimal": bool(res.status == 0)}


def make_instance(rng, n, m, tight):
    skills = ["backend", "frontend", "qa", "data"]
    members = []
    for j in range(m):
        prof = {s: int(rng.integers(0, 6)) for s in skills}
        prim = skills[j % len(skills)]; prof[prim] = int(rng.integers(4, 6))
        hpd = float(rng.choice([4.0, 6.0, 8.0]))
        horizon = int(rng.choice([5, 10]))
        cap = hpd * horizon
        off = float(np.round(rng.uniform(0, 0.4) * cap, 1)) if rng.random() < 0.6 else 0.0
        members.append({"id": f"M{j+1}", "hoursPerDay": hpd, "capacityHours": cap, "currentLoadHours": off, "skills": prof})
    speed = np.exp(rng.normal(0, 0.2, m))
    total_cap = sum(max(mb["capacityHours"] - mb["currentLoadHours"], 0) for mb in members)
    base = np.exp(rng.normal(1.3, 0.8, n)).clip(0.5, 30)
    scale = (tight * total_cap) / base.sum()
    base = np.round(base * scale, 2).clip(0.25, None)
    tasks = []
    for i in range(n):
        req = []
        if rng.random() < 0.75:
            for s in rng.choice(skills, int(rng.integers(1, 3)), replace=False):
                req.append({"skill": str(s), "minLevel": int(rng.integers(1, 5))})
        due = None if rng.random() < 0.3 else int(rng.integers(1, 11))
        tasks.append({"id": f"T{i+1:02d}", "priority": int(rng.integers(1, 4)), "dueDay": due, "required": req,
                      "hours": [float(np.round(base[i] * speed[j], 3)) for j in range(m)]})
    return {"tasks": tasks, "members": members, "options": {"skillPenalty": float(rng.choice([0.0, 0.25])), "seed": 1}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="backend/test/planner-golden.json")
    ap.add_argument("--n-instances", type=int, default=30)
    a = ap.parse_args()
    rng = np.random.default_rng(2026)
    sizes = [(6, 3), (8, 3), (10, 4), (12, 4), (15, 5), (18, 5), (22, 6)]
    out = []
    for q in range(a.n_instances):
        n, m = sizes[q % len(sizes)]
        tight = float(rng.choice([0.5, 0.8, 1.0, 1.3]))
        inst = make_instance(rng, n, m, tight); inst["tight"] = tight
        r = solve_milp(inst)
        if r is None or not r["optimal"]:
            print("пропуск (не оптимум)", q, n, m, r); continue
        inst["optimum"] = r["objective"]; out.append(inst)
    Path(a.out).write_text(json.dumps({"instances": out}))
    print(f"{len(out)} екземплярів із доведеним оптимумом -> {a.out}")


if __name__ == "__main__":
    main()
