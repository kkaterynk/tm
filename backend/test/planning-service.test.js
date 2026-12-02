// Інтеграційний тест PlanningService з підміненими NestJS/Mongoose-залежностями (без встановлених пакунків).
// Компілюємо лише planning.service.ts та core/dto; усі зовнішні модулі підміняються заглушками в Module._load.
const test = require("node:test")
const assert = require("node:assert")
const path = require("node:path")
const Module = require("node:module")
const { execFileSync } = require("node:child_process")

const root = path.join(__dirname, "..")
const out = path.join(root, "dist", "planning-svc")
try {
  execFileSync("tsc", ["--ignoreConfig", "--target", "ES2020", "--module", "commonjs", "--skipLibCheck", "--experimentalDecorators", "--emitDecoratorMetadata", "--outDir", out,
    path.join(root, "src/planning/planning.service.ts"), path.join(root, "src/common/id-variants.ts")], { stdio: "ignore" })
} catch (e) { /* tsc повідомляє про нерозв'язані зовнішні імпорти - це очікувано, емісія відбувається */ }

class ObjectId { constructor(v) { this.v = String(v) } toString() { return this.v } static isValid() { return true } }
const noop = () => () => {}
const stubs = {
  "@nestjs/common": { Injectable: noop, Inject: noop, forwardRef: (f) => f, BadRequestException: class extends Error {}, ForbiddenException: class extends Error {}, NotFoundException: class extends Error {} },
  "@nestjs/mongoose": { InjectModel: noop, Prop: noop, Schema: noop, SchemaFactory: { createForClass: () => ({ index() {} }) } },
  mongoose: { Types: { ObjectId } },
  "class-validator": new Proxy({}, { get: () => noop }),
  "class-transformer": { Type: noop },
}
const empty = { Task: class {}, Column: class {}, MemberProfile: class {}, BoardsService: class {}, TasksService: class {}, EffortService: class {}, BoardPermission: { VIEW: "view", EDIT_TASKS: "edit_tasks", MANAGE_MEMBERS: "manage_members", ADMIN: "admin" } }
const origLoad = Module._load
Module._load = function (req, parent, ...rest) {
  if (stubs[req]) return stubs[req]
  if (/schemas\/(task|column)\.schema|board-member\.schema|boards\.service|tasks\.service|effort\.service/.test(req)) return empty
  return origLoad.call(this, req, parent, ...rest)
}
const { PlanningService } = require(path.join(out, "planning/planning.service.js"))
const planningDtoOk = true

const id = (s) => new ObjectId(s)
// Мінімальний Mongo-матчер зі СТРОГОЮ типізацією: рядок != ObjectId (як у справжній БД для Mixed-полів)
const same = (a, b) => (a instanceof ObjectId && b instanceof ObjectId ? a.v === b.v : typeof a === typeof b && a === b)
const matchVal = (v, cond) => {
  if (cond && typeof cond === "object" && !(cond instanceof ObjectId)) {
    if ("$in" in cond) return cond.$in.some((c) => same(v, c))
    return true
  }
  return same(v, cond)
}
const matches = (doc, filter = {}) => Object.entries(filter).every(([k, c]) => matchVal(doc[k], c))
const mkQuery = (rows, filter) => {
  const out = filter ? rows.filter((r) => matches(r, filter)) : rows
  return { lean: () => ({ exec: async () => out }), exec: async () => out }
}
function build({ tasks, profiles, effortAvailable = true, hoursFor }) {
  // як у БД: _id - ObjectId, boardId - рядок
  const cols = [{ _id: id("c-todo"), boardId: "b1", title: "To Do" }, { _id: id("c-done"), boardId: "b1", title: "Done" }, { _id: id("c-other"), boardId: "OTHER", title: "To Do" }]
  const members = [
    { userId: id("u1"), name: "Анна", email: "a@x" },
    { userId: id("u2"), name: "Борис", email: "b@x" },
  ]
  const updated = []
  const svc = new PlanningService(
    { find: (f) => mkQuery(tasks, f), findById: (tid) => mkQuery(tasks.find((t) => t._id.toString() === tid)) },
    { find: (f) => mkQuery(cols, f) },
    { find: () => mkQuery(profiles), updateOne: () => ({ exec: async () => ({}) }) },
    { findOne: async () => ({ title: "Board" }), getBoardMembers: async () => members, getMemberPermissions: async () => ["edit_tasks"], isOwner: async () => false },
    { update: async (tid, dto) => updated.push([tid, dto.assigneeId]) },
    {
      available: effortAvailable, modelVersion: "v1",
      isDoneColumn: (c) => c.title === "Done",
      predictMatrix: async (b, ts, us) => new Map(ts.map((t) => [t.id, new Map(us.map((u) => [u, { p50: hoursFor(t, u), p80: hoursFor(t, u) * 1.5 }]))])),
      predictPairs: async (b, items) => new Map(items.map((t) => [t.id, { p50: 4, p80: 6 }])),
    },
  )
  return { svc, updated }
}
const T = (n, extra = {}) => ({ _id: id(n), title: n, description: "", columnId: "c-todo", priority: 2, requiredSkills: [], ...extra })
const prof = (u, cap, skills = []) => ({ userId: id(u), capacityHoursPerWeek: cap, skills })

test("план: компетенції, місткість, зміни виконавця, відсутній профіль, пропуск без оцінки", async () => {
  const tasks = [
    T("api", { requiredSkills: [{ skill: "backend", minLevel: 4 }], priority: 3 }),
    T("ui", { requiredSkills: [{ skill: "frontend", minLevel: 3 }] }),
    T("devops", { requiredSkills: [{ skill: "devops", minLevel: 1 }] }), // ніхто не вміє
    T("fixed", { assigneeId: id("u1"), columnId: id("c-todo") }),        // уже призначена Анні: навантаження 4 год
  ]
  const profiles = [prof("u1", 40, [{ name: "backend", level: 5 }]), prof("u2", 40, [{ name: "frontend", level: 4 }])]
  const { svc } = build({ tasks, profiles, hoursFor: () => 6 })
  const plan = await svc.plan({ boardId: "b1", horizonDays: 5 }, "u1")
  const by = Object.fromEntries(plan.assignments.map((a) => [a.title, a]))
  assert.strictEqual(by.api.assigneeId, "u1")
  assert.strictEqual(by.ui.assigneeId, "u2")
  assert.deepStrictEqual(plan.unassigned.map((u) => [u.title, u.reason]), [["devops", "no_eligible_member"]])
  assert.strictEqual(plan.members.find((m) => m.userId === "u1").currentLoadHours, 4)
  assert.strictEqual(plan.members.find((m) => m.userId === "u1").capacityHours, 40)
  assert.ok(!plan.assignments.some((a) => a.title === "fixed"), "призначені задачі не переплановуються за scope=unassigned")
  assert.ok(plan.metrics.assignedRatio > 0.5)
})

test("scope=all_open переплановує призначені; навантаження тоді нульове", async () => {
  const tasks = [T("a", { assigneeId: id("u1") }), T("b", { assigneeId: "u1" })]
  const { svc } = build({ tasks, profiles: [prof("u1", 40), prof("u2", 40)], hoursFor: () => 8 })
  const plan = await svc.plan({ boardId: "b1", horizonDays: 5, scope: "all_open" }, "u1")
  assert.strictEqual(plan.assignments.length, 2)
  assert.deepStrictEqual(plan.members.map((m) => m.currentLoadHours), [0, 0])
  assert.deepStrictEqual(plan.members.map((m) => m.plannedHours).sort(), [8, 8]) // збалансовано 8+8, а не 16+0
})

test("модель недоступна: лише оцінки виконавців, задачі без оцінки пропускаються", async () => {
  const tasks = [T("with", { estimateHours: 5 }), T("without")]
  const { svc } = build({ tasks, profiles: [prof("u1", 40), prof("u2", 40)], effortAvailable: false, hoursFor: () => 1 })
  const plan = await svc.plan({ boardId: "b1" }, "u1")
  assert.deepStrictEqual(plan.skipped.map((s) => s.title), ["without"])
  assert.strictEqual(plan.assignments[0].hours, 5)
  assert.ok(plan.warnings.some((w) => w.includes("unavailable")))
})

test("apply: призначає лише учасникам дошки і повідомляє про помилки", async () => {
  const tasks = [T("a")]
  const { svc, updated } = build({ tasks, profiles: [], hoursFor: () => 1 })
  const r = await svc.apply({ boardId: "b1", assignments: [{ taskId: "a", assigneeId: "u2" }, { taskId: "a", assigneeId: "stranger" }] }, "u1")
  assert.deepStrictEqual(updated, [["a", "u2"]])
  assert.deepStrictEqual(r.applied, ["a"])
  assert.strictEqual(r.failed.length, 1)
})

test("p80 планує обережніше (більше годин)", async () => {
  const tasks = [T("a")]
  const { svc } = build({ tasks, profiles: [prof("u1", 40), prof("u2", 40)], hoursFor: () => 4 })
  const p50 = await svc.plan({ boardId: "b1" }, "u1")
  const p80 = await svc.plan({ boardId: "b1", effortQuantile: "p80" }, "u1")
  assert.ok(p80.assignments[0].hours > p50.assignments[0].hours)
})

const { idVariants, idVariantsMany } = (() => {
  const o2 = path.join(root, "dist", "planning-svc", "common", "id-variants.js")
  return require(o2)
})()

test("idVariants: рядок і ObjectId, без дублів", () => {
  assert.deepStrictEqual(idVariants("x1").map((v) => (v instanceof ObjectId ? "oid:" + v.v : v)), ["x1", "oid:x1"])
  assert.deepStrictEqual(idVariants(id("x1")).map((v) => (v instanceof ObjectId ? "oid:" + v.v : v)), ["x1", "oid:x1"])
  assert.strictEqual(idVariantsMany(["a", id("a"), "b"]).length, 4)
  assert.deepStrictEqual(idVariants(undefined), [])
})

test("регресія: пошук лише за ObjectId не знаходить рядкові зв'язки (мок суворий), а планувальник знаходить", async () => {
  const cols = [{ _id: id("c1"), boardId: "b1" }]
  assert.strictEqual((await mkQuery(cols, { boardId: id("b1") }).exec()).length, 0, "старий запит: 0 колонок")
  assert.strictEqual((await mkQuery(cols, { boardId: { $in: idVariants("b1") } }).exec()).length, 1, "новий запит: знаходить")
})

const SCEN = () => ({
  tasks: [
    T("task1", { requiredSkills: [{ skill: "backend", minLevel: 3 }] }),                                   // без виконавця
    T("task2", { assigneeId: "u2", requiredSkills: [{ skill: "devops", minLevel: 2 }] }),                  // призначена, компетенції нікого немає
  ],
  profiles: [prof("u1", 40, [{ name: "backend", level: 4 }]), prof("u2", 40, [{ name: "frontend", level: 4 }])],
})

test("«Лише без виконавця»: враховується task1, не 0 / 0", async () => {
  const { tasks, profiles } = SCEN()
  const { svc } = build({ tasks, profiles, hoursFor: () => 6 })
  const plan = await svc.plan({ boardId: "b1", scope: "unassigned" }, "u1")
  assert.deepStrictEqual(plan.assignments.map((a) => [a.title, a.assigneeId]), [["task1", "u1"]])
  assert.strictEqual(plan.assignments.length + plan.unassigned.length, 1)
})

test("«Перепланувати всі відкриті»: обидві задачі, task2 нерозподілена з причиною", async () => {
  const { tasks, profiles } = SCEN()
  const { svc } = build({ tasks, profiles, hoursFor: () => 6 })
  const plan = await svc.plan({ boardId: "b1", scope: "all_open" }, "u1")
  assert.strictEqual(plan.assignments.length + plan.unassigned.length, 2)
  assert.deepStrictEqual(plan.assignments.map((a) => a.title), ["task1"])
  assert.deepStrictEqual(plan.unassigned.map((u) => [u.title, u.reason]), [["task2", "no_eligible_member"]])
})

test("задачі іншої дошки та колонки Done не потрапляють у план", async () => {
  const tasks = [T("mine"), T("foreign", { columnId: "c-other" }), T("finished", { columnId: "c-done" })]
  const { svc } = build({ tasks, profiles: [prof("u1", 40), prof("u2", 40)], hoursFor: () => 2 })
  const plan = await svc.plan({ boardId: "b1" }, "u1")
  assert.deepStrictEqual(plan.assignments.map((a) => a.title), ["mine"])
})

test("apply працює з рядковими columnId", async () => {
  const tasks = [T("a")]
  const { svc, updated } = build({ tasks, profiles: [], hoursFor: () => 1 })
  const r = await svc.apply({ boardId: "b1", assignments: [{ taskId: "a", assigneeId: "u2" }] }, "u1")
  assert.deepStrictEqual(r.applied, ["a"])
  assert.deepStrictEqual(updated, [["a", "u2"]])
})
