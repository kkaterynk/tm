"""Донавчання моделі прогнозу на даних ВАШОЇ команди (CSV з backend/scripts/export-effort-data.js).

  python ml/retrain.py --tasks effort-tasks.csv --out backend/models/effort-model.json [--pool-corpus josse.csv]

--pool-corpus: необов'язковий CSV з колонками text, actual_hours, group (наприклад, підготовлений корпус JOSSE). Тоді текстовий prior
навчається на об'єднанні «JOSSE + ваші задачі», а шар «з оцінкою» - на ваших задачах з оцінкою виконавця.
Без нього модель навчається лише на ваших даних: потрібні сотні завершених задач, інакше текстовий prior шумний.
Після заміни файлу перезапустіть backend: версія моделі змінюється, історія команди накопичується заново.
"""
import argparse
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
from effort_model import TieredEffortPredictor  # noqa: E402

MIN_TASKS = 300


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tasks", required=True)
    ap.add_argument("--out", default="backend/models/effort-model.json")
    ap.add_argument("--pool-corpus")
    ap.add_argument("--raw-threshold", type=float, default=4.0, help="executor estimates <= this many hours are used as-is (rule E1); default 4, see docs/EFFORT.md")
    a = ap.parse_args()

    df = pd.read_csv(a.tasks).dropna(subset=["actual_hours"])
    df = df[df.actual_hours > 0].sort_values("completed_at").reset_index(drop=True)
    df["text"] = (df["title"].fillna("") + "\n" + df["description"].fillna("")).str.strip()
    if len(df) < 30:
        sys.exit(f"Замало завершених задач ({len(df)}); потрібно щонайменше 30, а для осмисленого текстового prior - {MIN_TASKS}+")
    if len(df) < MIN_TASKS and not a.pool_corpus:
        print(f"УВАГА: {len(df)} задач < {MIN_TASKS}. Текстовий prior буде шумним; розгляньте --pool-corpus.", file=sys.stderr)

    # групи для cross-fitting: дошка; якщо дошок < 5 - послідовні блоки по 25 задач (щоб не перемішувати час)
    groups = df["board_id"].astype(str).to_numpy()
    if len(set(groups)) < 5:
        groups = np.array([f"blk{i // 25}" for i in range(len(df))])

    c_text, c_hours, c_groups = list(df["text"]), df["actual_hours"].to_numpy(), groups
    est = df["estimate_hours"].to_numpy(dtype=float)
    idx = np.where(np.isfinite(est) & (est > 0))[0]
    if a.pool_corpus:
        pool = pd.read_csv(a.pool_corpus)
        c_text = list(pool["text"].fillna("")) + c_text
        c_hours = np.r_[pool["actual_hours"].to_numpy(), c_hours]
        c_groups = np.r_[pool["group"].astype(str).to_numpy(), groups]
        idx = idx + len(pool)
    big = int((est[np.isfinite(est)] > 8).sum())
    m = TieredEffortPredictor(raw_threshold=a.raw_threshold)
    if big >= 30:
        m.fit(c_text, c_hours, c_groups, [c_text[i] for i in idx], est[idx - (len(pool) if a.pool_corpus else 0)],
              c_hours[idx], expert_corpus_idx=idx)
    else:
        print(f"Оцінок > 8 год лише {big} (<30): шар «з оцінкою > 8 год» не навчається; такі задачі прогнозуватимуться лише за текстом.", file=sys.stderr)
        m.fit(c_text, c_hours, c_groups)
    p = m.save(a.out)
    print(f"Збережено {p}: {m.n_}")


if __name__ == "__main__":
    main()
