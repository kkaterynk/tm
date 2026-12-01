// Експорт завершених задач у CSV для донавчання моделі:  node scripts/export-effort-data.js out.csv
// Потрібні MONGODB_URI (як у застосунку) та встановлені залежності backend (mongoose).
const fs = require("fs")
const mongoose = require("mongoose")
require("dotenv").config?.()

const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`

async function main() {
  const out = process.argv[2] || "effort-tasks.csv"
  await mongoose.connect(process.env.MONGODB_URI)
  const db = mongoose.connection.db
  const cols = await db.collection("columns").find({}, { projection: { boardId: 1 } }).toArray()
  const board = new Map(cols.map((c) => [String(c._id), String(c.boardId)]))
  const tasks = await db.collection("tasks").find({ completedAt: { $ne: null }, actualHours: { $gt: 0 } }).sort({ completedAt: 1 }).toArray()
  const rows = ["task_id,board_id,completed_at,title,description,estimate_hours,actual_hours"]
  for (const t of tasks) {
    rows.push([t._id, board.get(String(t.columnId)) ?? "", new Date(t.completedAt).toISOString(), esc(t.title), esc(t.description), t.estimateHours ?? "", t.actualHours].join(","))
  }
  fs.writeFileSync(out, rows.join("\n"), "utf8")
  console.log(`Експортовано ${tasks.length} завершених задач -> ${out}`)
  await mongoose.disconnect()
}
main().catch((e) => { console.error(e); process.exit(1) })
