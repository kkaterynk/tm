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
    path.join(root, "src/planning/planning.service.ts")], { stdio: "ignore" })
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
const mkQuery = (rows) => ({ lean: () => ({ exec: async () => rows }), exec: async () => rows })
function build({ tasks, profiles, effortAvailable = true, hoursFor }) {
  const cols = [{ _id: id("c-todo"), title: "To Do" }, { _id: id("c-done"), title: "Done" }]
  const members = [
    { userId: id("u1"), name: "Анна", email: "a@x" },
    { userId: id("u2"), name: "Борис", email: "b@x" },
  ]
  const updated = []
  const svc = new PlanningService(
    { find: () => mkQuery(tasks), findById: (tid) => mkQuery(tasks.find((t) => t._id.toString() === tid)) },
    { find: () => mkQuery(cols) },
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
const T = (n, extra = {}) => ({ _id: id(n), title: n, description: "", columnId: id("c-todo"), priority: 2, requiredSkills: [], ...extra })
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
  const tasks = [T("a", { assigneeId: id("u1") }), T("b", { assigneeId: id("u1") })]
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
  assert.ok(plan.warnings.some((w) => w.includes("недоступна")))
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
