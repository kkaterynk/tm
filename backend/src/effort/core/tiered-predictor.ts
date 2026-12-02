/**
 * TieredEffortPredictor (TypeScript-інференс). Відповідає Python-класу core/tiered_predictor/predictor.py.
 * Режими на рівні задачі:
 *   "text"           - оцінки виконавця немає: μ = t + q50 (текстовий prior);
 *   "estimate_raw"   - оцінка <= raw_threshold: сира оцінка (правило E1);
 *   "estimate_text"  - оцінка > raw_threshold: стекінг log1p(оцінка) + текстова ознака.
 * Опційна історія команди зсуває μ (див. historyShift), лише коли прогноз p50 >= history_gate.
 * Усі розрахунки у log1p-просторі; квантилі = μ + емпіричні квантилі залишків.
 */
import { TfidfRidge, TfidfRidgeJson } from "./tfidf-ridge"

export type EffortMode = "text" | "estimate_raw" | "estimate_text"
type Quantiles = { p10: number; p50: number; p80: number; p90: number }

export interface TieredModelJson {
  type: "TieredEffortPredictor"
  version: number
  params: { raw_threshold: number; history_k: number; history_window: number | null; history_gate: number; use_embeddings: boolean; person_k?: number }
  tfidf: TfidfRidgeJson
  emb: { kind: "embedding_ridge"; embedder_name?: string; coef: number[]; intercept: number } | null
  text_q50: number
  q_text: Quantiles
  q_est_raw: Quantiles | null
  q_est_text: Quantiles | null
  stack: { mean: number[]; std: number[]; coef: number[]; intercept: number; q50: number } | null
  n: Record<string, number>
}

export interface EffortPrediction {
  mode: EffortMode
  p10: number
  p50: number
  p80: number
  p90: number
  /** μ у log1p-просторі БЕЗ історії - саме від нього рахуються залишки завершених задач */
  muLog: number
  historyShift: number
  historyN: number
  /** скільки завершених задач ЦЬОГО виконавця враховано (0 - лише командна історія) */
  personN: number
  /** частка слів тексту, відомих моделі; низьке значення = текст прогнозу майже не впливає */
  textCoverage: number
  lowConfidence: boolean
  /** поріг моделі, год: оцінка виконавця до цього значення береться як є (для підпису в інтерфейсі) */
  rawThreshold: number
  /** від якого прогнозу (p50, год) застосовується історія */
  historyGate: number
}

const MIN_COVERAGE = 0.3

export class TieredPredictor {
  private readonly text: TfidfRidge
  readonly info: { corpus: number; expert: number }

  constructor(private readonly m: TieredModelJson) {
    if (m.type !== "TieredEffortPredictor") throw new Error("Невідомий тип моделі прогнозу")
    this.text = new TfidfRidge(m.tfidf)
    this.info = { corpus: m.n.corpus ?? 0, expert: m.n.expert ?? 0 }
  }

  /** true, якщо модель містить embeddings-частину: тоді в predict/residual треба передавати embedding тексту (L2-нормований MiniLM, 384). */
  get needsEmbedding(): boolean {
    return this.m.emb !== null && this.m.emb !== undefined
  }

  get embedderName(): string | null {
    return this.m.emb?.embedder_name ?? null
  }

  private textLog(text: string, embedding?: ArrayLike<number> | null): number {
    const t = this.text.predictLog(text)
    const e = this.m.emb
    if (!e) return t
    if (!embedding || embedding.length !== e.coef.length) throw new Error(`Модель потребує embedding довжини ${e.coef.length}`)
    let s = e.intercept
    for (let i = 0; i < e.coef.length; i++) s += e.coef[i] * embedding[i]
    return 0.5 * (t + s)
  }

  /** μ (log1p-години) без історії та режим. estimate: години виконавця або null/undefined. */
  private mu(text: string, estimate?: number | null, embedding?: ArrayLike<number> | null): { mu: number; mode: EffortMode } {
    const t = this.textLog(text, embedding)
    if (estimate === null || estimate === undefined || !Number.isFinite(estimate)) return { mu: t + this.m.text_q50, mode: "text" }
    if (estimate <= 0) throw new Error("Оцінка має бути > 0")
    if (estimate <= this.m.params.raw_threshold + 1e-9) return { mu: Math.log1p(estimate), mode: "estimate_raw" }
    const st = this.m.stack
    // без навченого шару «з оцінкою» (замало даних) для великих оцінок єдиний варіант - сира оцінка виконавця
    if (!st) return { mu: Math.log1p(estimate), mode: "estimate_raw" }
    const x0 = (Math.log1p(estimate) - st.mean[0]) / st.std[0]
    const x1 = (t - st.mean[1]) / st.std[1]
    return { mu: st.intercept + x0 * st.coef[0] + x1 * st.coef[1] + st.q50, mode: "estimate_text" }
  }

  private static median(a: number[]): number {
    const s = [...a].sort((x, y) => x - y)
    const mid = s.length >> 1
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
  }

  private win(r: number[] | undefined | null): number[] {
    if (!r || r.length === 0) return []
    const w = this.m.params.history_window
    return w ? r.slice(-w) : r
  }

  /**
   * Ієрархічна історія: δ = δ_команди + n_p/(n_p+person_k)·(медіана_виконавця − медіана_команди).
   * Без історії виконавця - лише командний зсув n/(n+k)·медіана. personResiduals - залишки ЦЬОГО виконавця (підмножина командних).
   */
  historyShift(teamResiduals: number[] | undefined | null, personResiduals?: number[] | null): number {
    const h = this.win(teamResiduals)
    const teamMed = h.length ? TieredPredictor.median(h) : 0
    const team = h.length ? (h.length / (h.length + this.m.params.history_k)) * teamMed : 0
    const p = this.win(personResiduals)
    if (p.length === 0) return team
    const k = this.m.params.person_k ?? 3
    return team + (p.length / (p.length + k)) * (TieredPredictor.median(p) - teamMed)
  }

  /** Залишок завершеної задачі (log1p-простір), що додається до історії команди. */
  residual(text: string, actualHours: number, estimate?: number | null, embedding?: ArrayLike<number> | null): number {
    return Math.log1p(actualHours) - this.mu(text, estimate, embedding).mu
  }

  predict(text: string, estimate?: number | null, historyResiduals?: number[] | null, personResiduals?: number[] | null, embedding?: ArrayLike<number> | null): EffortPrediction {
    const { mu, mode } = this.mu(text, estimate, embedding)
    const delta = this.historyShift(historyResiduals, personResiduals)
    const applied = delta !== 0 && Math.expm1(mu) >= this.m.params.history_gate ? delta : 0
    const q = (mode === "text" ? this.m.q_text : mode === "estimate_raw" ? this.m.q_est_raw : this.m.q_est_text) ?? this.m.q_text
    const at = (k: keyof Quantiles) => Math.max(0, Math.expm1(mu + applied + q[k]))
    const coverage = this.text.coverage(text)
    return {
      mode,
      p10: at("p10"),
      p50: Math.max(0, Math.expm1(mu + applied)),
      p80: at("p80"),
      p90: at("p90"),
      muLog: mu,
      historyShift: applied,
      historyN: historyResiduals?.length ?? 0,
      personN: personResiduals?.length ?? 0,
      textCoverage: coverage,
      // без оцінки виконавця прогноз цілком залежить від тексту: якщо модель його не «розуміє», це не прогноз
      lowConfidence: mode === "text" && coverage < MIN_COVERAGE,
      rawThreshold: this.m.params.raw_threshold,
      historyGate: this.m.params.history_gate,
    }
  }
}
