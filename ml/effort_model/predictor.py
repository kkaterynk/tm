"""TieredEffortPredictor - прогноз трудомісткості задачі, де ТЕКСТ є базовим входом, а оцінка виконавця й історія команди - опційні.

Режими на рівні кожної задачі (визначаються автоматично):
  "text"           - оцінки немає: μ = t + q50, де t = середнє текстових моделей (TF-IDF Ridge [+ embeddings Ridge]) у log1p-просторі;
                     навчено на ВЕЛИКОМУ корпусі (текст + факт), p50-зсув і інтервали - з крос-фітнутих (поза-проєктних) залишків.
  "estimate_raw"   - є оцінка ≤ raw_threshold (8 год): сира оцінка (правило E1; для малих задач калібратор гірший за оцінку).
  "estimate_text"  - є оцінка > 8 год: Huber-стекінг log1p(actual) = a + b·log1p(estimate) + c·t_std (+ p50-зсув).
Опційний шар історії команди: δ = n/(n+k)·медіана(останніх w залишків), застосовується до задач, чий прогноз p50 ≥ history_gate год.
Серіалізація - JSON (без pickle). Embedder (якщо використовується) передається ззовні.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from sklearn.linear_model import HuberRegressor

from .text_models import EmbeddingRidgeModel, TfidfRidgeModel

QUANTILES = {"p10": 0.1, "p50": 0.5, "p80": 0.8, "p90": 0.9}
MODES = ("text", "estimate_raw", "estimate_text")


def _qdict(resid):
    qs = np.quantile(np.asarray(resid, float), list(QUANTILES.values()))
    return {k: float(v) for k, v in zip(QUANTILES, qs)}


class TieredEffortPredictor:
    def __init__(self, raw_threshold: float = 4.0, history_k: float = 1.0, history_window: int | None = 30,
                 history_gate: float = 4.0, huber_epsilon: float = 1.35, use_embeddings: bool = False, person_k: float = 3.0,
                 inner_folds: int = 5, embedder=None):
        self.raw_threshold, self.history_k, self.history_window = raw_threshold, history_k, history_window
        self.history_gate, self.huber_epsilon, self.use_embeddings = history_gate, huber_epsilon, use_embeddings
        self.person_k = person_k
        self.inner_folds, self.embedder = inner_folds, embedder
        self.tfidf: TfidfRidgeModel | None = None
        self.emb: EmbeddingRidgeModel | None = None
        self.text_q50 = None
        self.q_text = self.q_est_raw = self.q_est_text = None
        self.stack_ = None  # dict(mean_le, std_le, mean_t, std_t, intercept, b_expert, c_text)
        self.n_ = {}

    # ---------------------------------------------------------------- текстовий prior
    def _text_log(self, texts, embeddings=None):
        t = self.tfidf.predict_log(texts)
        if self.emb is not None:
            t = 0.5 * (t + self.emb.predict_log(texts, embeddings=embeddings))
        return t

    def _fit_text(self, texts, y_log, E=None):
        tf = TfidfRidgeModel().fit(texts, y_log)
        em = EmbeddingRidgeModel(embedder=self.embedder).fit(texts, y_log, embeddings=E) if self.use_embeddings else None
        return tf, em

    @staticmethod
    def _pred(tf, em, texts, E=None):
        t = tf.predict_log(texts)
        return t if em is None else 0.5 * (t + em.predict_log(texts, embeddings=E))

    # ---------------------------------------------------------------- навчання
    def fit(self, corpus_texts, corpus_hours, corpus_groups, expert_texts=None, expert_hours=None, expert_actual=None,
            expert_corpus_idx=None, corpus_emb=None, seed: int = 0) -> "TieredEffortPredictor":
        """corpus_*: великий корпус (текст, факт, ідентифікатор проєкту). expert_*: підмножина з оцінками виконавців (для режиму 'estimate').
        expert_corpus_idx: позиції експертних рядків у корпусі (щоб їх текстова ознака була out-of-fold); None - якщо їх нема в корпусі."""
        from sklearn.model_selection import GroupKFold
        texts = np.asarray([str(t) for t in corpus_texts], dtype=object)
        y = np.log1p(np.asarray(corpus_hours, float)); g = np.asarray(corpus_groups)
        if len(texts) != len(y) or len(g) != len(y) or (np.asarray(corpus_hours) <= 0).any():
            raise ValueError("некоректні розміри/значення корпусу")
        E = None if corpus_emb is None else np.asarray(corpus_emb, float)
        if self.use_embeddings and E is None and self.embedder is None:
            raise ValueError("use_embeddings=True потребує corpus_emb або embedder")
        # cross-fitting за проєктами: oof_t для всіх рядків корпусу
        oof = np.full(len(y), np.nan)
        k = min(self.inner_folds, len(np.unique(g)))
        if k < 2:
            raise ValueError("потрібно щонайменше 2 проєкти")
        for tr, te in GroupKFold(k).split(texts, y, g):
            tf, em = self._fit_text(texts[tr], y[tr], None if E is None else E[tr])
            oof[te] = self._pred(tf, em, texts[te], None if E is None else E[te])
        res = y - oof
        self.text_q50 = float(np.median(res))
        self.q_text = _qdict(res - self.text_q50)
        self.tfidf, self.emb = self._fit_text(texts, y, E)
        self.n_ = {"corpus": int(len(y)), "projects": int(len(np.unique(g)))}
        # режим «з оцінкою»
        if expert_texts is not None:
            xe = np.asarray(expert_hours, float); ya = np.asarray(expert_actual, float)
            if (xe <= 0).any() or (ya <= 0).any() or len(xe) != len(ya) or len(xe) != len(expert_texts):
                raise ValueError("некоректні експертні дані")
            if expert_corpus_idx is not None:
                t = oof[np.asarray(expert_corpus_idx, int)]
            else:
                t = self.tfidf.predict_log(list(expert_texts)) if self.emb is None else self._text_log(list(expert_texts))
            le, ly = np.log1p(xe), np.log1p(ya)
            big = xe > self.raw_threshold
            if big.sum() < 30:
                raise ValueError("замало експертних задач з оцінкою > raw_threshold для стекінгу")
            # стекінг навчається на ВСІХ експертних рядках (як у дослідженні), застосовується лише для > raw_threshold
            X = np.column_stack([le, t]); m, s = X.mean(0), X.std(0) + 1e-12
            h = HuberRegressor(epsilon=self.huber_epsilon, alpha=0.0, max_iter=2000).fit((X - m) / s, ly)
            q50 = float(np.median(ly - h.predict((X - m) / s)))
            self.stack_ = {"mean": m.tolist(), "std": s.tolist(), "coef": h.coef_.tolist(), "intercept": float(h.intercept_), "q50": q50}
            mu = h.predict((X - m) / s) + q50
            self.q_est_text = _qdict((ly - mu)[big])
            self.q_est_raw = _qdict((ly - le)[~big]) if (~big).sum() >= 10 else self.q_est_text
            self.n_.update({"expert": int(len(xe)), "expert_big": int(big.sum())})
        return self

    # ---------------------------------------------------------------- прогноз
    def _mu(self, texts, estimates=None, embeddings=None):
        if self.tfidf is None:
            raise RuntimeError("модель не навчена")
        n = len(texts)
        est = np.full(n, np.nan) if estimates is None else np.asarray(estimates, float).copy()
        if est.shape != (n,):
            raise ValueError("estimates має мати ту ж довжину, що й texts")
        if np.isfinite(est).any() and (est[np.isfinite(est)] <= 0).any():
            raise ValueError("оцінки мають бути > 0 (або NaN/None, якщо оцінки немає)")
        t = self._text_log(texts, embeddings)
        mu = t + self.text_q50
        mode = np.array(["text"] * n, dtype=object)
        has = np.isfinite(est)
        if has.any():
            small = has & (est <= self.raw_threshold + 1e-9)
            big = has & ~small
            mu = np.where(small, np.log1p(np.where(has, est, 1.0)), mu); mode[small] = "estimate_raw"
            if big.any():
                if self.stack_ is None:  # шар «з оцінкою» не навчено (замало даних): сира оцінка виконавця
                    mu = np.where(big, np.log1p(np.where(has, est, 1.0)), mu); mode[big] = "estimate_raw"
                    return mu, mode
                st = self.stack_; X = (np.column_stack([np.log1p(np.where(has, est, 1.0)), t]) - st["mean"]) / st["std"]
                lp = st["intercept"] + X @ np.array(st["coef"]) + st["q50"]
                mu = np.where(big, lp, mu); mode[big] = "estimate_text"
        return mu, mode

    def residual(self, text, actual_hours, estimate=None, embedding=None) -> float:
        """Залишок завершеної задачі в log1p-просторі (додається до історії команди)."""
        mu, _ = self._mu([text], None if estimate is None else [estimate], None if embedding is None else np.asarray(embedding)[None, :])
        return float(np.log1p(actual_hours) - mu[0])

    def _win(self, r):
        h = np.asarray(r if r is not None else [], float)
        return h[-self.history_window:] if (self.history_window and h.size) else h

    def history_shift(self, history_residuals, person_residuals=None) -> float:
        """Ієрархічна історія: δ = δ_команди + n_p/(n_p+person_k)·(медіана_виконавця − медіана_команди).
        Без історії виконавця (або без нього) - лише командний зсув n/(n+k)·медіана. person_residuals - залишки задач ЦЬОГО виконавця
        (підмножина history_residuals, хронологічно)."""
        h = self._win(history_residuals)
        team = float(len(h) / (len(h) + self.history_k) * np.median(h)) if h.size else 0.0
        p = self._win(person_residuals)
        if p.size == 0:
            return team
        dev = float(np.median(p)) - (float(np.median(h)) if h.size else 0.0)
        return team + float(len(p) / (len(p) + self.person_k)) * dev

    def predict(self, texts, estimates=None, history_residuals=None, embeddings=None, person_residuals=None) -> dict:
        texts = [str(t) for t in texts]
        mu, mode = self._mu(texts, estimates, embeddings)
        delta = self.history_shift(history_residuals, person_residuals)
        if delta:
            apply = np.expm1(mu) >= self.history_gate  # gate за ПРОГНОЗОМ, бо в text-режимі оцінки нема
            mu = mu + np.where(apply, delta, 0.0)
        qmap = {"text": self.q_text, "estimate_raw": self.q_est_raw, "estimate_text": self.q_est_text}
        out = {"mode": mode}
        for k in QUANTILES:
            q = np.array([(qmap[m] or self.q_text)[k] for m in mode])
            out[k] = np.clip(np.expm1(mu + q), 0.0, None)
        out["p50"] = np.clip(np.expm1(mu), 0.0, None)
        return out

    # ---------------------------------------------------------------- серіалізація
    def to_dict(self) -> dict:
        return {"type": "TieredEffortPredictor", "version": 1, "transform": "log1p", "unit": "hours",
                "params": {"raw_threshold": self.raw_threshold, "history_k": self.history_k, "history_window": self.history_window,
                           "history_gate": self.history_gate, "huber_epsilon": self.huber_epsilon, "use_embeddings": self.use_embeddings, "person_k": self.person_k},
                "tfidf": self.tfidf.to_dict(), "emb": None if self.emb is None else self.emb.to_dict(),
                "text_q50": self.text_q50, "q_text": self.q_text, "q_est_raw": self.q_est_raw, "q_est_text": self.q_est_text,
                "stack": self.stack_, "n": self.n_}

    @classmethod
    def from_dict(cls, d: dict, embedder=None) -> "TieredEffortPredictor":
        if d.get("type") != "TieredEffortPredictor":
            raise ValueError("невідомий тип моделі")
        o = cls(**d["params"], embedder=embedder)
        o.tfidf = TfidfRidgeModel.from_dict(d["tfidf"]); o.emb = None if d["emb"] is None else EmbeddingRidgeModel.from_dict(d["emb"], embedder)
        o.text_q50, o.q_text, o.q_est_raw, o.q_est_text, o.stack_, o.n_ = d["text_q50"], d["q_text"], d["q_est_raw"], d["q_est_text"], d["stack"], d["n"]
        return o

    def save(self, path) -> Path:
        p = Path(path); p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(self.to_dict()), encoding="utf-8"); return p

    @classmethod
    def load(cls, path, embedder=None) -> "TieredEffortPredictor":
        return cls.from_dict(json.loads(Path(path).read_text(encoding="utf-8")), embedder)
