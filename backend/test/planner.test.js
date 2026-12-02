// Запуск: npm run test:planner (tsc компілює src/planning/core у dist; зовнішні залежності не потрібні)
const test = require("node:test")
const assert = require("node:assert")
const fs = require("node:fs")
const path = require("node:path")
const { solvePlan, validatePlan, workdaysInclusive, dateAfterWorkdays, DEFAULT_WEIGHTS } = require("../dist/planning/core/planner")

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "planner-golden.json"), "utf8")).instances

test("порівняння з ТОЧНИМ MILP (HiGHS): ціль не кращою за оптимум (узгодженість моделі) і близько до нього", () => {
  const gaps = []
  let exact = 0
  for (const inst of golden) {
    const plan = solvePlan(inst.tasks, inst.members, { ...inst.options, maxMillis: 4000 })
    assert.deepStrictEqual(validatePlan(inst.tasks, inst.members, plan), [], "план порушує обмеження")
    const opt = inst.optimum
    // НЕ може бути кращою за доведений оптимум: інакше цільова TS і MILP описують різні задачі
    assert.ok(plan.objective >= opt - 1e-6 * Math.max(1, Math.abs(opt)), `ціль ${plan.objective} < оптимуму ${opt}`)
    const gap = Math.max(0, plan.objective - opt) / Math.max(1, Math.abs(opt))
    gaps.push(gap)
    if (gap < 1e-7) exact++
  }
  gaps.sort((a, b) => a - b)
  console.log(`# екземплярів: ${gaps.length}; точний оптимум: ${exact}; медіана розриву ${(gaps[gaps.length >> 1] * 100).toExponential(2)}%; max ${(gaps[gaps.length - 1] * 100).toExponential(2)}%`)
  assert.ok(gaps[gaps.length - 1] < 0.01, "розрив до оптимуму > 1%")
})

test("малі екземпляри: збіг із повним перебором", () => {
  const small = golden.filter((g) => g.tasks.length <= 8)
  assert.ok(small.length >= 3)
  for (const inst of small) {
    const plan = solvePlan(inst.tasks, inst.members, { ...inst.options, maxMillis: 4000 })
    assert.ok(Math.abs(plan.objective - inst.optimum) <= 1e-6 * Math.max(1, Math.abs(inst.optimum)) + 1e-3, `${plan.objective} vs ${inst.optimum}`)
  }
})

test("не гірше жадібного baseline і детермінованість", () => {
  for (const inst of golden.slice(0, 8)) {
    const a = solvePlan(inst.tasks, inst.members, { ...inst.options, maxMillis: 2000, restarts: 10 })
    const b = solvePlan(inst.tasks, inst.members, { ...inst.options, maxMillis: 2000, restarts: 10 })
    assert.ok(a.objective <= a.greedyObjective + 1e-9)
    assert.strictEqual(a.objective, b.objective)
  }
})

test("компетенції та місткість - жорсткі; причини непризначення", () => {
  const members = [
    { id: "A", hoursPerDay: 8, capacityHours: 16, currentLoadHours: 0, skills: { backend: 5 } },
    { id: "B", hoursPerDay: 8, capacityHours: 16, currentLoadHours: 12, skills: { backend: 3, qa: 4 } },
  ]
  const tasks = [
    { id: "t1", priority: 3, dueDay: null, required: [{ skill: "backend", minLevel: 5 }], hours: [10, 10] },
    { id: "t2", priority: 2, dueDay: null, required: [{ skill: "devops", minLevel: 1 }], hours: [3, 3] }, // ніхто не вміє
    { id: "t3", priority: 1, dueDay: null, required: [{ skill: "qa", minLevel: 2 }], hours: [6, 6] },    // B вміє, але місця лише 4 год
  ]
  const plan = solvePlan(tasks, members, { maxMillis: 1000 })
  const by = Object.fromEntries(plan.tasks.map((t) => [t.taskId, t]))
  assert.strictEqual(by.t1.memberIndex, 0)
  assert.strictEqual(by.t2.unassignedReason, "no_eligible_member")
  assert.strictEqual(by.t3.unassignedReason, "insufficient_capacity")
  assert.deepStrictEqual(validatePlan(tasks, members, plan), [])
})

test("баланс: однакові задачі розподіляються порівну; пріоритет має перевагу при нестачі місткості", () => {
  const members = ["A", "B", "C"].map((id) => ({ id, hoursPerDay: 8, capacityHours: 40, currentLoadHours: 0, skills: {} }))
  const tasks = [...Array(6).keys()].map((i) => ({ id: `t${i}`, priority: 2, dueDay: null, required: [], hours: [10, 10, 10] }))
  const plan = solvePlan(tasks, members, { maxMillis: 1500 })
  assert.deepStrictEqual(plan.members.map((m) => m.assignedHours), [20, 20, 20])
  const tight = [{ id: "A", hoursPerDay: 8, capacityHours: 10, currentLoadHours: 0, skills: {} }]
  const tt = [
    { id: "low", priority: 1, dueDay: null, required: [], hours: [8] },
    { id: "high", priority: 3, dueDay: null, required: [], hours: [8] },
  ]
  const p2 = solvePlan(tt, tight, { maxMillis: 500 })
  assert.strictEqual(p2.tasks.find((t) => t.taskId === "high").memberIndex, 0)
  assert.strictEqual(p2.tasks.find((t) => t.taskId === "low").memberIndex, null)
})

test("дедлайни: термінова задача йде першою і не запізнюється, коли це можливо", () => {
  const members = [{ id: "A", hoursPerDay: 8, capacityHours: 80, currentLoadHours: 0, skills: {} }]
  const tasks = [
    { id: "later", priority: 2, dueDay: 10, required: [], hours: [16] },
    { id: "urgent", priority: 2, dueDay: 1, required: [], hours: [8] },
  ]
  const plan = solvePlan(tasks, members, { maxMillis: 500 })
  const u = plan.tasks.find((t) => t.taskId === "urgent")
  assert.strictEqual(u.lateDays, 0)
  assert.ok(u.finishDay <= 1 + 1e-9 && plan.metrics.totalLateDays === 0)
})

test("виконавець, уже перевантажений поточними задачами, нічого не отримує, а план допустимий", () => {
  const members = [{ id: "A", hoursPerDay: 8, capacityHours: 20, currentLoadHours: 30, skills: {} }, { id: "B", hoursPerDay: 8, capacityHours: 20, currentLoadHours: 0, skills: {} }]
  const tasks = [{ id: "t", priority: 2, dueDay: null, required: [], hours: [2, 2] }]
  const plan = solvePlan(tasks, members, { maxMillis: 300 })
  assert.strictEqual(plan.tasks[0].memberIndex, 1)
  assert.deepStrictEqual(validatePlan(tasks, members, plan), [])
})

test("робочі дні та дати", () => {
  // пн 2026-12-07 .. пт 2026-12-11 = 5 днів; вихідні не рахуються
  assert.strictEqual(workdaysInclusive(new Date("2026-12-07"), new Date("2026-12-11")), 5)
  assert.strictEqual(workdaysInclusive(new Date("2026-12-07"), new Date("2026-12-14")), 6)
  assert.strictEqual(workdaysInclusive(new Date("2026-12-07"), new Date("2026-12-06")), 0)
  assert.strictEqual(dateAfterWorkdays(new Date("2026-12-07"), 1).toISOString().slice(0, 10), "2026-12-07")
  assert.strictEqual(dateAfterWorkdays(new Date("2026-12-07"), 5.2).toISOString().slice(0, 10), "2026-12-14")
})

test("порожні входи", () => {
  const members = [{ id: "A", hoursPerDay: 8, capacityHours: 8, currentLoadHours: 0, skills: {} }]
  assert.strictEqual(solvePlan([], members).tasks.length, 0)
  assert.throws(() => solvePlan([{ id: "x", priority: 1, dueDay: null, required: [], hours: [1] }], []))
  assert.throws(() => solvePlan([{ id: "x", priority: 1, dueDay: null, required: [], hours: [0] }], members))
})
