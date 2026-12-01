"""Текстові моделі prior-у трудомісткості (ціль - log1p(години)). Серіалізація - JSON, без pickle.

TfidfRidgeModel: TF-IDF (слова 1-2, sublinear tf, min_df=3, до 60 000 ознак) + Ridge(α=3). Власна реалізація transform
(CountVectorizer із фіксованим словником + 1+log(tf), ·idf, L2-нормалізація) відтворює TfidfVectorizer.transform;
рівність перевіряється тестом.
EmbeddingRidgeModel: Ridge(α=10) над готовими embeddings (напр. all-MiniLM-L6-v2). Сам embedder НЕ зберігається в моделі:
його передають у конструктор при використанні (або передають готові embeddings у predict).
"""
from __future__ import annotations

import numpy as np
from sklearn.feature_extraction.text import CountVectorizer, TfidfVectorizer
from sklearn.linear_model import Ridge
from sklearn.preprocessing import normalize

MAX_CHARS = 5000


def _clip(texts):
    return [str(t)[:MAX_CHARS] for t in texts]


class TfidfRidgeModel:
    kind = "tfidf_ridge"

    def __init__(self, alpha: float = 3.0, ngram_range=(1, 2), min_df: int = 3, max_features: int = 60000):
        self.alpha, self.ngram_range, self.min_df, self.max_features = alpha, tuple(ngram_range), min_df, max_features
        self.vocab_ = self.idf_ = self.coef_ = None
        self.intercept_ = None

    def fit(self, texts, y_log) -> "TfidfRidgeModel":
        vec = TfidfVectorizer(ngram_range=self.ngram_range, min_df=self.min_df, max_features=self.max_features, sublinear_tf=True, lowercase=True)
        X = vec.fit_transform(_clip(texts)).tocsr()
        ridge = Ridge(alpha=self.alpha, solver="sparse_cg").fit(X, np.asarray(y_log, float))
        self.vocab_ = vec.vocabulary_
        self.idf_ = vec.idf_.astype(np.float64)
        self.coef_, self.intercept_ = ridge.coef_.astype(np.float64), float(ridge.intercept_)
        self._cv = None
        return self

    def _transform(self, texts):
        if self.vocab_ is None:
            raise RuntimeError("модель не навчена")
        if getattr(self, "_cv", None) is None:
            self._cv = CountVectorizer(vocabulary=self.vocab_, ngram_range=self.ngram_range, lowercase=True)
        X = self._cv.transform(_clip(texts)).tocsr().astype(np.float64)
        X.data = 1.0 + np.log(X.data)
        X = X.multiply(self.idf_[None, :]).tocsr()
        return normalize(X, norm="l2", copy=False)

    def predict_log(self, texts, **_) -> np.ndarray:
        return self._transform(texts) @ self.coef_ + self.intercept_

    def to_dict(self) -> dict:
        terms = [None] * len(self.vocab_)
        for t, i in self.vocab_.items():
            terms[i] = t
        r = lambda a: [float(f"{v:.7g}") for v in a]
        return {"kind": self.kind, "alpha": self.alpha, "ngram_range": list(self.ngram_range), "min_df": self.min_df, "max_features": self.max_features,
                "terms": terms, "idf": r(self.idf_), "coef": r(self.coef_), "intercept": self.intercept_}

    @classmethod
    def from_dict(cls, d: dict) -> "TfidfRidgeModel":
        m = cls(d["alpha"], d["ngram_range"], d["min_df"], d["max_features"])
        m.vocab_ = {t: i for i, t in enumerate(d["terms"])}
        m.idf_, m.coef_, m.intercept_ = np.array(d["idf"]), np.array(d["coef"]), float(d["intercept"])
        return m


class EmbeddingRidgeModel:
    kind = "embedding_ridge"

    def __init__(self, alpha: float = 10.0, embedder=None, embedder_name: str = "all-MiniLM-L6-v2"):
        self.alpha, self.embedder, self.embedder_name = alpha, embedder, embedder_name
        self.coef_ = self.intercept_ = None

    def fit_embeddings(self, E, y_log) -> "EmbeddingRidgeModel":
        r = Ridge(alpha=self.alpha).fit(np.asarray(E, float), np.asarray(y_log, float))
        self.coef_, self.intercept_ = r.coef_.astype(np.float64), float(r.intercept_)
        return self

    def fit(self, texts, y_log, embeddings=None):
        E = embeddings if embeddings is not None else self._embed(texts)
        return self.fit_embeddings(E, y_log)

    def _embed(self, texts):
        if self.embedder is None:
            raise ValueError("для цієї моделі потрібен embedder (функція list[str] -> ndarray) або готові embeddings")
        return np.asarray(self.embedder(list(texts)), float)

    def predict_log(self, texts, embeddings=None) -> np.ndarray:
        if self.coef_ is None:
            raise RuntimeError("модель не навчена")
        E = np.asarray(embeddings, float) if embeddings is not None else self._embed(texts)
        return E @ self.coef_ + self.intercept_

    def to_dict(self) -> dict:
        return {"kind": self.kind, "alpha": self.alpha, "embedder_name": self.embedder_name, "coef": [float(f"{v:.7g}") for v in self.coef_], "intercept": self.intercept_}

    @classmethod
    def from_dict(cls, d: dict, embedder=None) -> "EmbeddingRidgeModel":
        m = cls(d["alpha"], embedder, d.get("embedder_name", ""))
        m.coef_, m.intercept_ = np.array(d["coef"]), float(d["intercept"])
        return m
