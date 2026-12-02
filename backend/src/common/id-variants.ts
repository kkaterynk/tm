import { Types } from "mongoose"

/**
 * У БД зв'язки (columns.boardId, tasks.columnId, tasks.assigneeId, tasks.completedBy) історично лежать
 * як РЯДКИ (DTO передає рядки, а схеми з `type: Types.ObjectId` фактично не приводять значення),
 * тоді як `_id` - завжди ObjectId. Пошук лише за одним представленням тихо повертає порожній результат.
 * Тому запити планувальника й історії шукають за обома представленнями (`$in`) - без міграції даних.
 */
export function idVariants(id: unknown): Array<string | Types.ObjectId> {
  const s = String(id ?? "")
  if (!s) return []
  return Types.ObjectId.isValid(s) ? [s, new Types.ObjectId(s)] : [s]
}

/** Усі представлення для списку ідентифікаторів (без дублів). */
export function idVariantsMany(ids: Iterable<unknown>): Array<string | Types.ObjectId> {
  const seen = new Set<string>()
  const out: Array<string | Types.ObjectId> = []
  for (const id of ids) {
    const s = String(id ?? "")
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(...idVariants(s))
  }
  return out
}
