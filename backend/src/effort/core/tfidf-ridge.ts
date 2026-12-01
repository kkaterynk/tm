/**
 * Інференс TF-IDF + Ridge, що побітово відтворює sklearn TfidfVectorizer(ngram_range=(1,2), sublinear_tf=True, lowercase=True)
 * з фіксованим словником. Модель - звичайний JSON (terms, idf, coef, intercept), без pickle і без Python у продакшні.
 * Рівність зі sklearn перевіряється еталонними прикладами (test/effort-core.test.js).
 */

export const MAX_CHARS = 5000

export interface TfidfRidgeJson {
  kind: "tfidf_ridge"
  ngram_range: number[]
  terms: string[]
  idf: number[]
  coef: number[]
  intercept: number
}

// sklearn token_pattern r"(?u)\b\w\w+\b": максимальні послідовності \w довжиною >= 2; \w = літери, цифри, "_" (Unicode)
const TOKEN_RE = /[\p{L}\p{N}_]{2,}/gu

export function tokenize(text: string): string[] {
  // sklearn обрізається за кодовими точками Python (не за UTF-16), тому Array.from
  const clipped = Array.from(String(text ?? "")).slice(0, MAX_CHARS).join("")
  return clipped.toLowerCase().match(TOKEN_RE) ?? []
}

export class TfidfRidge {
  private readonly index: Map<string, number>
  private readonly maxN: number

  constructor(private readonly m: TfidfRidgeJson) {
    if (m.kind !== "tfidf_ridge") throw new Error("Невідомий тип текстової моделі")
    if (m.terms.length !== m.idf.length || m.terms.length !== m.coef.length) throw new Error("Некоректна текстова модель: різні довжини terms/idf/coef")
    this.index = new Map(m.terms.map((t, i) => [t, i]))
    this.maxN = m.ngram_range[1] ?? 1
  }

  /** Розріджений вектор ознак (індекс -> значення після tf-idf і L2-нормалізації). */
  private vectorize(text: string): { idx: number[]; val: number[] } {
    const tokens = tokenize(text)
    const counts = new Map<number, number>()
    for (let n = this.m.ngram_range[0]; n <= this.maxN; n++) {
      for (let i = 0; i + n <= tokens.length; i++) {
        const j = this.index.get(n === 1 ? tokens[i] : tokens.slice(i, i + n).join(" "))
        if (j !== undefined) counts.set(j, (counts.get(j) ?? 0) + 1)
      }
    }
    const idx: number[] = []
    const val: number[] = []
    let norm2 = 0
    for (const [j, c] of counts) {
      const v = (1 + Math.log(c)) * this.m.idf[j]
      idx.push(j)
      val.push(v)
      norm2 += v * v
    }
    const norm = Math.sqrt(norm2)
    if (norm > 0) for (let k = 0; k < val.length; k++) val[k] /= norm
    return { idx, val }
  }

  /** Прогноз log1p(години). */
  predictLog(text: string): number {
    const { idx, val } = this.vectorize(text)
    let s = this.m.intercept
    for (let k = 0; k < idx.length; k++) s += val[k] * this.m.coef[idx[k]]
    return s
  }

  /** Частка токенів тексту, що є у словнику моделі (унуграми). 0 - модель «не бачить» жодного слова. */
  coverage(text: string): number {
    const tokens = tokenize(text)
    if (tokens.length === 0) return 0
    let hit = 0
    for (const t of tokens) if (this.index.has(t)) hit++
    return hit / tokens.length
  }
}
