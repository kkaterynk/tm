// Запуск: npm run test:effort  (tsc компілює src/effort/core у dist, далі node --test; зовнішні залежності не потрібні)
const test = require("node:test")
const assert = require("node:assert")
const fs = require("node:fs")
const path = require("node:path")
const { TieredPredictor } = require("../dist/effort/core/tiered-predictor")

const model = JSON.parse(fs.readFileSync(path.join(__dirname, "../models/effort-model.json"), "utf8"))
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "effort-golden.json"), "utf8")).cases
const P = new TieredPredictor(model)

test("паритет з Python: режим, p10/p50/p80/p90 та залишок збігаються на еталонних прикладах", () => {
  let worst = 0
  for (const c of golden) {
    const o = P.predict(c.text, c.estimate, c.history, c.person)
    assert.strictEqual(o.mode, c.mode, `режим для: ${c.text.slice(0, 40)}`)
    for (const k of ["p10", "p50", "p80", "p90"]) {
      const err = Math.abs(o[k] - c[k]) / Math.max(1e-6, Math.abs(c[k]), 1e-3)
      worst = Math.max(worst, Math.min(err, Math.abs(o[k] - c[k])))
      assert.ok(Math.abs(o[k] - c[k]) <= 1e-6 + 1e-6 * Math.abs(c[k]), `${k}: ${o[k]} vs ${c[k]} для "${c.text.slice(0, 40)}"`)
    }
    assert.ok(Math.abs(P.residual(c.text, 5, c.estimate) - c.residual) < 1e-9)
  }
  assert.ok(golden.length >= 60)
})

test("сира оцінка <= 8 год повертається як є", () => {
  assert.ok(Math.abs(P.predict("anything", 3).p50 - 3) < 1e-9)
})

test("без оцінки: режим text; великі оцінки: estimate_text", () => {
  assert.strictEqual(P.predict("fix bug in login").mode, "text")
  assert.strictEqual(P.predict("fix bug in login", 30).mode, "estimate_text")
})

test("історія: холодний старт нічого не змінює; зсув не застосовується до малих прогнозів", () => {
  const base = P.predict("fix bug in login")
  assert.strictEqual(P.predict("fix bug in login", null, []).p50, base.p50)
  const small = P.predict("x", 2, [1, 1, 1])
  assert.ok(Math.abs(small.p50 - 2) < 1e-9)
  const big = P.predict("x", 40)
  assert.ok(P.predict("x", 40, [0.5, 0.5, 0.5]).p50 > big.p50)
})

test("текст українською: модель його не бачить - позначається lowConfidence", () => {
  const o = P.predict("Реалізувати авторизацію користувачів через JWT")
  assert.ok(o.textCoverage < 0.3, `покриття ${o.textCoverage}`) // лише «JWT» латиницею впізнано
  assert.strictEqual(o.lowConfidence, true)
  assert.strictEqual(P.predict("Реалізувати авторизацію", 20).lowConfidence, false) // з оцінкою режим не text
})

test("історія виконавця: ієрархічне стискання", () => {
  const team = [...Array(20).fill(0), ...Array(20).fill(0.6)]
  const base = P.historyShift(team)
  assert.strictEqual(P.historyShift(team, []), base)
  assert.ok(P.historyShift(team, Array(15).fill(-0.5)) < base)
  assert.ok(P.historyShift(team, Array(15).fill(1.0)) > P.historyShift(team, [1.0]))
  assert.ok(P.historyShift(team, [1.0]) > base)
})

test("некоректна оцінка", () => {
  assert.throws(() => P.predict("x", -1))
  assert.throws(() => P.predict("x", 0))
})

// ---- модель з embeddings (TF-IDF + MiniLM, E1_text_avg): математика ядра перевіряється на готових embeddings із корпусу.
// Паритет самого embedder-а (MiniLM у Node) цим тестом НЕ перевіряється - див. docs/EFFORT.md.
const modelEmb = JSON.parse(fs.readFileSync(path.join(__dirname, "../models/effort-model.embeddings.json"), "utf8"))
const goldenEmb = JSON.parse(fs.readFileSync(path.join(__dirname, "effort-golden-emb.json"), "utf8")).cases
const PE = new TieredPredictor(modelEmb)

test("embeddings-модель: паритет з Python на еталонних прикладах", () => {
  assert.strictEqual(PE.needsEmbedding, true)
  for (const c of goldenEmb) {
    const o = PE.predict(c.text, c.estimate, c.history, c.person, c.embedding)
    assert.strictEqual(o.mode, c.mode)
    for (const k of ["p10", "p50", "p80", "p90"]) assert.ok(Math.abs(o[k] - c[k]) <= 1e-5 + 1e-5 * Math.abs(c[k]), `${k}: ${o[k]} vs ${c[k]}`)
    assert.ok(Math.abs(PE.residual(c.text, 5, c.estimate, c.embedding) - c.residual) < 1e-5)
  }
})

test("embeddings-модель без embedding кидає помилку; TF-IDF-модель embedding ігнорує", () => {
  assert.throws(() => PE.predict("fix bug"))
  assert.throws(() => PE.predict("fix bug", null, null, null, [1, 2, 3]))
  assert.strictEqual(P.needsEmbedding, false)
})
