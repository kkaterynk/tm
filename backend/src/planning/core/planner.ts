/**
 * Планувальник розподілу завдань між виконавцями (чиста TypeScript-реалізація, без зовнішніх залежностей).
 *
 * Постановка (еквівалентна MILP/CP-SAT; перевіряється проти точного MILP на HiGHS, див. test/planner.test.js та ml/allocation):
 *   змінні   x[i,j] ∈ {0,1}: задача i призначена виконавцю j (не більше одного виконавця на задачу, задача може лишитись непризначеною);
 *   жорсткі  1) компетенції: рівень виконавця за кожною вимогою ≥ minLevel;
 *            2) місткість: offset_j + Σ_i d[i,j]·x[i,j] ≤ cap_j, де offset_j - вже взяте навантаження, cap_j = годин/день · горизонт;
 *   тривалість d[i,j] = h[i,j]·(1 + skillPenalty·(1 − fit[i,j])), h[i,j] - ML-прогноз для пари (враховує текст, оцінку та історію ВИКОНАВЦЯ);
 *   черга виконавця: задачі виконуються за (дедлайн ↑, пріоритет ↓, id); завершення = (offset + кумулятивні години)/годин_на_день робочих днів;
 *   цільова (мінімізується):
 *      W.unassigned·Σ w_i·[i не призначена]            покриття (w_i = 2^(пріоритет−1))
 *    + W.late·Σ w_i·запізнення_i (робочі дні)           дедлайни (м'яко)
 *    + W.balance·U_max (%)                              баланс: максимальна утилізація
 *    − W.fit·Σ fit[i,j]·x[i,j]                          відповідність компетенцій
 * Ваги за замовчуванням дають практично лексикографічний порядок: покриття ≫ дедлайни ≫ баланс ≫ fit.
 *
 * Алгоритм: жадібна побудова (baseline) → локальний пошук (перенесення, обмін, призначення/зняття) з перезапусками
 * та збуреннями (детермінований PRNG). Це евристика: доведення оптимальності немає; якість перевірена на малих
 * екземплярах повним перебором і на середніх - точним MILP.
 */

export interface PlanTask {
  id: string
  priority: number // 1..3
  /** дедлайн у робочих днях від початку плану (кінець дня); null - без дедлайну */
  dueDay: number | null
  required: { skill: string; minLevel: number }[]
  /** прогноз годин для кожного виконавця (індекс = індекс у members), до штрафу за компетенції */
  hours: number[]
}

export interface PlanMember {
  id: string
  hoursPerDay: number
  /** всього робочих годин у горизонті (hoursPerDay · horizonDays) */
  capacityHours: number
  /** годин, уже зайнятих поточними (не переплановуваними) задачами */
  currentLoadHours: number
  skills: Record<string, number>
}

export interface PlanWeights {
  unassigned: number
  late: number
  balance: number
  fit: number
}

export const DEFAULT_WEIGHTS: PlanWeights = { unassigned: 1_000_000, late: 1_000, balance: 100, fit: 10 }
export const MAX_LEVEL = 5

export interface PlanOptions {
  weights?: Partial<PlanWeights>
  skillPenalty?: number // 0 - вимкнено
  seed?: number
  restarts?: number
  maxMillis?: number
}

export interface TaskPlan {
  taskId: string
  memberIndex: number | null
  hours: number | null
  startDay: number | null
  finishDay: number | null
  lateDays: number
  fit: number | null
  unassignedReason?: "no_eligible_member" | "insufficient_capacity"
}

export interface PlanResult {
  tasks: TaskPlan[]
  objective: number
  greedyObjective: number
  members: { memberId: string; assignedHours: number; loadHours: number; utilization: number }[]
  metrics: {
    nTasks: number
    nAssigned: number
    assignedRatio: number
    priorityWeightedAssignedRatio: number
    maxUtilization: number
    jainFairness: number
    totalLateDays: number
    meanFit: number
  }
  solver: { method: string; restarts: number; evaluations: number; improvedOverGreedyPct: number; millis: number }
}

// ------------------------------------------------------------------------------------------------ допоміжне
const w = (priority: number) => 2 ** (Math.max(1, Math.min(3, Math.round(priority))) - 1)

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function levelFit(task: PlanTask, member: PlanMember): number {
  if (task.required.length === 0) return 1
  let s = 0
  for (const r of task.required) s += Math.min(1, (member.skills[r.skill] ?? 0) / MAX_LEVEL)
  return s / task.required.length
}

export function isEligible(task: PlanTask, member: PlanMember): boolean {
  return task.required.every((r) => (member.skills[r.skill] ?? 0) >= r.minLevel)
}

/** робочі дні між датами, включно з обома кінцями (UTC-дати); минуле -> 0. Субота/неділя не рахуються. */
export function workdaysInclusive(start: Date, due: Date): number {
  const d0 = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())
  const d1 = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate())
  if (d1 < d0) return 0
  let n = 0
  for (let t = d0; t <= d1; t += 86400000) {
    const dow = new Date(t).getUTCDay()
    if (dow !== 0 && dow !== 6) n++
  }
  return n
}

/** дата, що відповідає «x робочих днів від початку» (ціла частина - повні дні; кінець дня = ціле число). */
export function dateAfterWorkdays(start: Date, days: number): Date {
  let t = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())
  const isWork = (ms: number) => ![0, 6].includes(new Date(ms).getUTCDay())
  while (!isWork(t)) t += 86400000
  let remaining = Math.max(0, Math.ceil(days - 1e-9) - 1) // день, у якому завершується робота
  while (remaining > 0) {
    t += 86400000
    if (isWork(t)) remaining--
  }
  return new Date(t)
}

// ------------------------------------------------------------------------------------------------ ядро оцінювання
interface Prepared {
  n: number
  m: number
  tasks: PlanTask[]
  members: PlanMember[]
  W: PlanWeights
  dur: number[][] // d[i][j]
  fit: number[][]
  elig: boolean[][]
  order: number[] // глобальний порядок обробки: (dueDay ↑, priority ↓, id)
  pw: number[]
}

function prepare(tasks: PlanTask[], members: PlanMember[], opt: PlanOptions): Prepared {
  const W = { ...DEFAULT_WEIGHTS, ...(opt.weights ?? {}) }
  const sp = opt.skillPenalty ?? 0
  const n = tasks.length
  const m = members.length
  const fit = tasks.map((t) => members.map((mb) => levelFit(t, mb)))
  const elig = tasks.map((t) => members.map((mb) => isEligible(t, mb)))
  const dur = tasks.map((t, i) =>
    members.map((_, j) => {
      const h = t.hours[j]
      if (!(h > 0)) throw new Error(`Некоректний прогноз годин для задачі ${t.id}`)
      return h * (1 + sp * (1 - fit[i][j]))
    }),
  )
  const order = [...Array(n).keys()].sort((a, b) => {
    const da = tasks[a].dueDay ?? Infinity
    const db = tasks[b].dueDay ?? Infinity
    if (da !== db) return da < db ? -1 : 1
    if (tasks[a].priority !== tasks[b].priority) return tasks[b].priority - tasks[a].priority
    return tasks[a].id < tasks[b].id ? -1 : tasks[a].id > tasks[b].id ? 1 : 0
  })
  return { n, m, tasks, members, W, dur, fit, elig, order, pw: tasks.map((t) => w(t.priority)) }
}

interface Eval {
  obj: number
  feasible: boolean
  load: number[] // offset + призначені години
  finish: number[] // робочі дні (NaN для непризначених)
  late: number[]
}

function evaluate(P: Prepared, a: Int16Array): Eval {
  const { n, m, W } = P
  const cum = new Float64Array(m)
  for (let j = 0; j < m; j++) cum[j] = P.members[j].currentLoadHours
  const finish = new Array<number>(n).fill(NaN)
  const late = new Array<number>(n).fill(0)
  let unassigned = 0
  let lateCost = 0
  let fitGain = 0
  for (const i of P.order) {
    const j = a[i]
    if (j < 0) {
      unassigned += P.pw[i]
      continue
    }
    cum[j] += P.dur[i][j]
    const f = cum[j] / P.members[j].hoursPerDay
    finish[i] = f
    const due = P.tasks[i].dueDay
    if (due !== null && f > due) {
      late[i] = f - due
      lateCost += P.pw[i] * late[i]
    }
    fitGain += P.fit[i][j]
  }
  let umax = 0
  let feasible = true
  const load = Array.from(cum)
  for (let j = 0; j < m; j++) {
    const cap = P.members[j].capacityHours
    // місткість стосується лише ДОДАНОГО навантаження: якщо виконавець уже перевантажений (offset > cap), нових задач він не бере, але план лишається допустимим
    if (cum[j] > Math.max(cap, P.members[j].currentLoadHours) + 1e-9) feasible = false
    const u = cap > 0 ? cum[j] / cap : cum[j] > 0 ? Infinity : 0
    if (u > umax) umax = u
  }
  const obj = W.unassigned * unassigned + W.late * lateCost + W.balance * umax * 100 - W.fit * fitGain
  return { obj: feasible ? obj : Infinity, feasible, load, finish, late }
}

// ------------------------------------------------------------------------------------------------ жадібний baseline
function greedy(P: Prepared): Int16Array {
  const a = new Int16Array(P.n).fill(-1)
  const load = P.members.map((mb) => mb.currentLoadHours)
  const idx = [...Array(P.n).keys()].sort((x, y) => P.tasks[y].priority - P.tasks[x].priority || Math.max(...P.dur[y]) - Math.max(...P.dur[x]) || (P.tasks[x].id < P.tasks[y].id ? -1 : 1))
  for (const i of idx) {
    let best = -1
    let bestKey: [number, number] | null = null
    for (let j = 0; j < P.m; j++) {
      if (!P.elig[i][j]) continue
      const cap = P.members[j].capacityHours
      if (load[j] + P.dur[i][j] > cap + 1e-9) continue
      const key: [number, number] = [cap > 0 ? (load[j] + P.dur[i][j]) / cap : Infinity, -P.fit[i][j]]
      if (bestKey === null || key[0] < bestKey[0] - 1e-12 || (Math.abs(key[0] - bestKey[0]) <= 1e-12 && key[1] < bestKey[1])) {
        best = j
        bestKey = key
      }
    }
    if (best >= 0) {
      a[i] = best
      load[best] += P.dur[i][best]
    }
  }
  return a
}

/** Рандомізована побудова з нуля (для перезапусків): порядок за пріоритетом із шумом, вибір «найщільніше вміщує» або «найменш завантажений». */
function randomConstruct(P: Prepared, rng: () => number): Int16Array {
  const a = new Int16Array(P.n).fill(-1)
  const load = P.members.map((mb) => mb.currentLoadHours)
  const key = P.tasks.map((t, i) => t.priority + rng() * 1.5 + Math.max(...P.dur[i]) / (1 + Math.max(...P.members.map((m) => m.capacityHours))) * rng())
  const idx = [...Array(P.n).keys()].sort((x, y) => key[y] - key[x])
  const bestFit = rng() < 0.5
  for (const i of idx) {
    let best = -1
    let bestScore = Infinity
    for (let j = 0; j < P.m; j++) {
      if (!P.elig[i][j]) continue
      const cap = P.members[j].capacityHours
      if (load[j] + P.dur[i][j] > cap + 1e-9) continue
      const score = bestFit ? cap - (load[j] + P.dur[i][j]) + rng() * 0.01 : (load[j] + P.dur[i][j]) / Math.max(cap, 1e-9) + rng() * 0.01
      if (score < bestScore) {
        best = j
        bestScore = score
      }
    }
    if (best >= 0) {
      a[i] = best
      load[best] += P.dur[i][best]
    }
  }
  return a
}

// ------------------------------------------------------------------------------------------------ локальний пошук
function localSearch(P: Prepared, start: Int16Array, counter: { evals: number }, deadline: number): { a: Int16Array; obj: number } {
  let a = Int16Array.from(start)
  let cur = evaluate(P, a)
  counter.evals++
  let improved = true
  while (improved && Date.now() < deadline) {
    improved = false
    // перенесення / призначення / зняття
    for (let i = 0; i < P.n; i++) {
      const old = a[i]
      let bestJ = old
      let bestObj = cur.obj
      for (let j = -1; j < P.m; j++) {
        if (j === old || (j >= 0 && !P.elig[i][j])) continue
        a[i] = j
        const e = evaluate(P, a)
        counter.evals++
        if (e.obj < bestObj - 1e-9) {
          bestObj = e.obj
          bestJ = j
        }
      }
      a[i] = bestJ
      if (bestJ !== old) {
        cur = evaluate(P, a)
        improved = true
      }
    }
    // ланцюжок витіснення: непризначена задача u займає місце задачі v, яку переносимо до іншого виконавця або знімаємо
    if (!improved) {
      outer: for (let u = 0; u < P.n; u++) {
        if (a[u] >= 0) continue
        for (let j = 0; j < P.m; j++) {
          if (!P.elig[u][j]) continue
          for (let v = 0; v < P.n; v++) {
            if (v === u || a[v] !== j) continue
            if (Date.now() > deadline) break outer
            for (let k = -1; k < P.m; k++) {
              if (k === j || (k >= 0 && !P.elig[v][k])) continue
              a[u] = j
              a[v] = k
              const e = evaluate(P, a)
              counter.evals++
              if (e.obj < cur.obj - 1e-9) {
                cur = e
                improved = true
                continue outer
              }
              a[u] = -1
              a[v] = j
            }
          }
        }
      }
    }
    // обмін виконавцями
    for (let i = 0; i < P.n && Date.now() < deadline; i++) {
      for (let k = i + 1; k < P.n; k++) {
        const ji = a[i]
        const jk = a[k]
        if (ji === jk || ji < 0 || jk < 0 || !P.elig[i][jk] || !P.elig[k][ji]) continue
        a[i] = jk
        a[k] = ji
        const e = evaluate(P, a)
        counter.evals++
        if (e.obj < cur.obj - 1e-9) {
          cur = e
          improved = true
        } else {
          a[i] = ji
          a[k] = jk
        }
      }
    }
  }
  return { a, obj: cur.obj }
}

export function solvePlan(tasks: PlanTask[], members: PlanMember[], opt: PlanOptions = {}): PlanResult {
  const t0 = Date.now()
  if (members.length === 0) throw new Error("Немає виконавців для планування")
  const P = prepare(tasks, members, opt)
  const counter = { evals: 0 }
  const deadline = t0 + (opt.maxMillis ?? 3000)
  const g = greedy(P)
  const gEval = evaluate(P, g)
  counter.evals++
  let best = localSearch(P, g, counter, deadline)
  if (best.obj > gEval.obj) best = { a: g, obj: gEval.obj }
  const rng = mulberry32(opt.seed ?? 1)
  const restarts = opt.restarts ?? 3000
  let done = 0
  let sinceImprove = 0
  for (; done < restarts && Date.now() < deadline && P.n > 0 && sinceImprove < 400; done++) {
    const fromScratch = done % 3 === 2
    const a = fromScratch ? randomConstruct(P, rng) : Int16Array.from(best.a)
    const kicks = fromScratch ? 0 : 1 + Math.floor(rng() * Math.min(6, P.n))
    for (let k = 0; k < kicks; k++) {
      const i = Math.floor(rng() * P.n)
      const opts: number[] = [-1]
      for (let j = 0; j < P.m; j++) if (P.elig[i][j]) opts.push(j)
      a[i] = opts[Math.floor(rng() * opts.length)]
    }
    // ремонт: якщо збурення перевантажило виконавця - знімаємо випадкові його задачі, доки місткість не дотримана
    for (let guard = 0; guard < P.n && !evaluate(P, a).feasible; guard++) {
      const load = P.members.map((mb) => mb.currentLoadHours)
      for (let i = 0; i < P.n; i++) if (a[i] >= 0) load[a[i]] += P.dur[i][a[i]]
      const over = load.findIndex((l, j) => l > Math.max(P.members[j].capacityHours, P.members[j].currentLoadHours) + 1e-9)
      if (over < 0) break
      const cand = [...Array(P.n).keys()].filter((i) => a[i] === over)
      a[cand[Math.floor(rng() * cand.length)]] = -1
    }
    const r = localSearch(P, a, counter, deadline)
    if (r.obj < best.obj - 1e-9) {
      best = r
      sinceImprove = 0
    } else sinceImprove++
  }

  const E = evaluate(P, best.a)
  const taskPlans: TaskPlan[] = tasks.map((t, i) => {
    const j = best.a[i]
    if (j < 0) {
      const anyElig = P.elig[i].some(Boolean)
      return { taskId: t.id, memberIndex: null, hours: null, startDay: null, finishDay: null, lateDays: 0, fit: null, unassignedReason: anyElig ? "insufficient_capacity" : "no_eligible_member" }
    }
    const d = P.dur[i][j]
    const fin = E.finish[i]
    return { taskId: t.id, memberIndex: j, hours: d, startDay: fin - d / members[j].hoursPerDay, finishDay: fin, lateDays: E.late[i], fit: P.fit[i][j] }
  })
  const assigned = taskPlans.filter((t) => t.memberIndex !== null)
  const prioTotal = P.pw.reduce((s, x) => s + x, 0)
  const prioAssigned = taskPlans.reduce((s, t, i) => s + (t.memberIndex !== null ? P.pw[i] : 0), 0)
  const mem = members.map((mb, j) => {
    const assignedHours = assigned.filter((t) => t.memberIndex === j).reduce((s, t) => s + (t.hours ?? 0), 0)
    return { memberId: mb.id, assignedHours, loadHours: E.load[j], utilization: mb.capacityHours > 0 ? E.load[j] / mb.capacityHours : 0 }
  })
  const utils = mem.filter((x, j) => members[j].capacityHours > 0).map((x) => x.utilization)
  const sum = utils.reduce((s, x) => s + x, 0)
  const sq = utils.reduce((s, x) => s + x * x, 0)
  const gObj = gEval.obj
  return {
    tasks: taskPlans,
    objective: E.obj,
    greedyObjective: gObj,
    members: mem,
    metrics: {
      nTasks: tasks.length,
      nAssigned: assigned.length,
      assignedRatio: tasks.length ? assigned.length / tasks.length : 1,
      priorityWeightedAssignedRatio: prioTotal ? prioAssigned / prioTotal : 1,
      maxUtilization: utils.length ? Math.max(...utils) : 0,
      jainFairness: sq > 0 ? (sum * sum) / (utils.length * sq) : 1,
      totalLateDays: taskPlans.reduce((s, t) => s + t.lateDays, 0),
      meanFit: assigned.length ? assigned.reduce((s, t) => s + (t.fit ?? 0), 0) / assigned.length : 0,
    },
    solver: {
      method: "greedy+local_search",
      restarts: done,
      evaluations: counter.evals,
      improvedOverGreedyPct: Number.isFinite(gObj) && gObj !== 0 ? ((gObj - E.obj) / Math.abs(gObj)) * 100 : 0,
      millis: Date.now() - t0,
    },
  }
}

/** Незалежна перевірка плану (використовується в тестах і сервісі як запобіжник). Порожній масив = допустимий. */
export function validatePlan(tasks: PlanTask[], members: PlanMember[], plan: PlanResult): string[] {
  const v: string[] = []
  const load = members.map((m) => m.currentLoadHours)
  for (const tp of plan.tasks) {
    if (tp.memberIndex === null) continue
    const i = tasks.findIndex((t) => t.id === tp.taskId)
    const mb = members[tp.memberIndex]
    if (!isEligible(tasks[i], mb)) v.push(`задача ${tp.taskId}: недостатньо компетенцій у ${mb.id}`)
    load[tp.memberIndex] += tp.hours ?? 0
  }
  members.forEach((m, j) => {
    if (load[j] > Math.max(m.capacityHours, m.currentLoadHours) + 1e-6) v.push(`перевищена місткість ${m.id}: ${load[j].toFixed(2)} > ${m.capacityHours}`)
  })
  return v
}
