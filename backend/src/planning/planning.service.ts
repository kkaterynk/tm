import { BadRequestException, ForbiddenException, forwardRef, Inject, Injectable, NotFoundException } from "@nestjs/common"
import { InjectModel } from "@nestjs/mongoose"
import { Model, Types } from "mongoose"
import { Task, TaskDocument } from "../tasks/schemas/task.schema"
import { Column, ColumnDocument } from "../columns/schemas/column.schema"
import { BoardsService } from "../boards/boards.service"
import { BoardPermission } from "../boards/schemas/board-member.schema"
import { TasksService } from "../tasks/tasks.service"
import { EffortService } from "../effort/effort.service"
import { MemberProfile, MemberProfileDocument } from "./schemas/member-profile.schema"
import { ApplyPlanDto, PlanRequestDto, SaveProfileDto } from "./dto/planning.dto"
import { idVariants, idVariantsMany } from "../common/id-variants"
import { dateAfterWorkdays, PlanMember, PlanTask, solvePlan, validatePlan, workdaysInclusive } from "./core/planner"

const DEFAULT_CAPACITY_H_PER_WEEK = 30
const DEFAULT_SKILL_PENALTY = 0.25
const iso = (d: Date) => d.toISOString().slice(0, 10)

@Injectable()
export class PlanningService {
  constructor(
    @InjectModel(Task.name) private readonly taskModel: Model<TaskDocument>,
    @InjectModel(Column.name) private readonly columnModel: Model<ColumnDocument>,
    @InjectModel(MemberProfile.name) private readonly profileModel: Model<MemberProfileDocument>,
    @Inject(forwardRef(() => BoardsService)) private readonly boardsService: BoardsService,
    @Inject(forwardRef(() => TasksService)) private readonly tasksService: TasksService,
    private readonly effortService: EffortService,
  ) {}

  // ---------------------------------------------------------------- профілі
  async listProfiles(boardId: string, userId: string) {
    const members = await this.boardsService.getBoardMembers(boardId, userId) // перевіряє доступ
    const profiles = await this.profileModel.find({ boardId: new Types.ObjectId(boardId) }).lean().exec()
    const byUser = new Map(profiles.map((p: any) => [p.userId.toString(), p]))
    return members.map((m) => {
      const p: any = byUser.get(m.userId.toString())
      return {
        userId: m.userId.toString(),
        name: m.name || m.email,
        email: m.email,
        hasProfile: !!p,
        capacityHoursPerWeek: p?.capacityHoursPerWeek ?? DEFAULT_CAPACITY_H_PER_WEEK,
        skills: p?.skills ?? [],
      }
    })
  }

  private async canManage(boardId: string, userId: string, targetUserId?: string): Promise<boolean> {
    if (targetUserId && targetUserId === userId) return true // свій профіль редагує кожен учасник
    const perms = await this.boardsService.getMemberPermissions(boardId, userId)
    return perms.includes(BoardPermission.MANAGE_MEMBERS) || perms.includes(BoardPermission.ADMIN) || (await this.boardsService.isOwner(boardId, userId))
  }

  async saveProfile(dto: SaveProfileDto, userId: string) {
    await this.boardsService.findOne(dto.boardId, userId)
    if (!(await this.canManage(dto.boardId, userId, dto.userId))) throw new ForbiddenException("You are not allowed to edit this member's profile")
    const members = await this.boardsService.getBoardMembers(dto.boardId, userId)
    if (!members.some((m) => m.userId.toString() === dto.userId)) throw new BadRequestException("The user is not a member of this board")
    const merged = new Map<string, number>()
    for (const s of dto.skills) {
      const name = s.name.trim().toLowerCase()
      if (name) merged.set(name, Math.max(merged.get(name) ?? 0, s.level))
    }
    const skills = [...merged].map(([name, level]) => ({ name, level }))
    await this.profileModel
      .updateOne({ boardId: new Types.ObjectId(dto.boardId), userId: new Types.ObjectId(dto.userId) }, { $set: { capacityHoursPerWeek: dto.capacityHoursPerWeek, skills } }, { upsert: true })
      .exec()
    return { userId: dto.userId, capacityHoursPerWeek: dto.capacityHoursPerWeek, skills }
  }

  // ---------------------------------------------------------------- план
  async plan(dto: PlanRequestDto, userId: string) {
    const board = await this.boardsService.findOne(dto.boardId, userId) // доступ
    const horizonDays = dto.horizonDays ?? 10
    const scope = dto.scope ?? "unassigned"
    const quantile = dto.effortQuantile ?? "p50"
    const start = new Date()
    const warnings: string[] = []

    // учасники та профілі
    const profiles = await this.listProfiles(dto.boardId, userId)
    let team = profiles
    if (dto.memberIds?.length) team = profiles.filter((p) => dto.memberIds!.includes(p.userId))
    if (team.length === 0) throw new BadRequestException("There are no members to plan for")
    for (const p of team) if (!p.hasProfile) warnings.push(`${p.name}: no profile set - assumed ${DEFAULT_CAPACITY_H_PER_WEEK} h/week capacity and no skills`)

    // відкриті задачі дошки
    const cols = await this.columnModel.find({ boardId: { $in: idVariants(dto.boardId) } }).lean().exec()
    const openCols = cols.filter((c: any) => !this.effortService.isDoneColumn(c))
    const open = await this.taskModel.find({ columnId: { $in: idVariantsMany(openCols.map((c: any) => c._id)) } }).exec()
    let candidates = open.filter((t) => (scope === "all_open" ? true : !t.assigneeId))
    if (dto.taskIds?.length) candidates = candidates.filter((t) => dto.taskIds!.includes(t._id.toString()))
    const candidateIds = new Set(candidates.map((t) => t._id.toString()))

    // поточне навантаження: призначені відкриті задачі, що НЕ переплановуються
    const teamIds = new Set(team.map((t) => t.userId))
    const fixed = open.filter((t) => t.assigneeId && !candidateIds.has(t._id.toString()) && teamIds.has(t.assigneeId.toString()))

    const skipped: { taskId: string; title: string; reason: string }[] = []
    const hoursOf = (pred: any, t: TaskDocument): number | null => {
      if (pred) return Math.max(0.1, quantile === "p80" ? pred.p80 : pred.p50)
      return t.estimateHours && t.estimateHours > 0 ? t.estimateHours : null // модель недоступна - лише оцінка виконавця
    }
    if (!this.effortService.available) warnings.push("The forecast model is unavailable: only executor estimates were used; tasks without an estimate were skipped")

    const userIds = team.map((t) => t.userId)
    const matrix = this.effortService.available
      ? await this.effortService.predictMatrix(dto.boardId, candidates.map((t) => ({ id: t._id.toString(), title: t.title, description: t.description, estimateHours: t.estimateHours })), userIds)
      : new Map()
    const fixedPred = this.effortService.available
      ? await this.effortService.predictPairs(dto.boardId, fixed.map((t) => ({ id: t._id.toString(), title: t.title, description: t.description, estimateHours: t.estimateHours, assigneeId: t.assigneeId.toString() })))
      : new Map()

    const hpdOf = (p: { capacityHoursPerWeek: number }) => p.capacityHoursPerWeek / 5
    const members: PlanMember[] = team.map((p) => {
      const load = fixed
        .filter((t) => t.assigneeId.toString() === p.userId)
        .reduce((s, t) => s + (hoursOf(fixedPred.get(t._id.toString()), t) ?? 0), 0)
      return {
        id: p.userId,
        hoursPerDay: hpdOf(p),
        capacityHours: hpdOf(p) * horizonDays,
        currentLoadHours: load,
        skills: Object.fromEntries(p.skills.map((s: any) => [s.name, s.level])),
      }
    })

    const planTasks: PlanTask[] = []
    const taskDocs = new Map<string, TaskDocument>()
    for (const t of candidates) {
      const id = t._id.toString()
      const row = matrix.get(id)
      const hours = userIds.map((u) => hoursOf(row?.get(u), t))
      if (hours.some((h) => h === null)) {
        skipped.push({ taskId: id, title: t.title, reason: "no_effort_estimate" })
        continue
      }
      taskDocs.set(id, t)
      planTasks.push({
        id,
        priority: t.priority ?? 2,
        dueDay: t.dueDate ? workdaysInclusive(start, new Date(t.dueDate)) : null,
        required: (t.requiredSkills ?? []).map((r) => ({ skill: r.skill, minLevel: r.minLevel })),
        hours: hours as number[],
      })
    }

    const result = solvePlan(planTasks, members, {
      weights: dto.weights,
      skillPenalty: dto.skillPenalty ?? DEFAULT_SKILL_PENALTY,
      seed: dto.seed ?? 1,
      maxMillis: 3000,
    })
    const violations = validatePlan(planTasks, members, result)
    if (violations.length) throw new Error(`Planner internal error: ${violations.join("; ")}`) // запобіжник, у нормі недосяжний

    const nameOf = new Map(team.map((t) => [t.userId, t.name]))
    const assignments: any[] = []
    const unassigned: any[] = []
    for (const tp of result.tasks) {
      const t = taskDocs.get(tp.taskId)!
      const base = { taskId: tp.taskId, title: t.title, priority: t.priority ?? 2, dueDate: t.dueDate ?? null, currentAssigneeId: t.assigneeId?.toString() ?? null }
      if (tp.memberIndex === null) {
        unassigned.push({ ...base, reason: tp.unassignedReason })
        continue
      }
      const m = members[tp.memberIndex]
      assignments.push({
        ...base,
        assigneeId: m.id,
        assigneeName: nameOf.get(m.id),
        hours: Math.round(tp.hours! * 100) / 100,
        plannedFinish: iso(dateAfterWorkdays(start, tp.finishDay!)),
        lateDays: Math.round(tp.lateDays * 100) / 100,
        fit: Math.round((tp.fit ?? 0) * 100) / 100,
        changed: base.currentAssigneeId !== m.id,
      })
    }
    return {
      boardId: dto.boardId,
      boardTitle: board.title,
      generatedAt: new Date().toISOString(),
      startDate: iso(start),
      horizonDays,
      scope,
      effortQuantile: quantile,
      modelVersion: this.effortService.available ? this.effortService.modelVersion : null,
      assignments,
      unassigned,
      skipped,
      members: result.members.map((m, j) => ({
        userId: m.memberId,
        name: nameOf.get(m.memberId),
        capacityHours: Math.round(members[j].capacityHours * 10) / 10,
        currentLoadHours: Math.round(members[j].currentLoadHours * 10) / 10,
        plannedHours: Math.round(m.assignedHours * 10) / 10,
        utilization: Math.round(m.utilization * 1000) / 1000,
      })),
      metrics: result.metrics,
      objective: result.objective,
      greedyObjective: result.greedyObjective,
      solver: result.solver,
      warnings,
    }
  }

  /** Застосування підтвердженого користувачем плану: перевірка прав і членства, далі стандартне оновлення задачі (сповіщення + перерахунок прогнозу). */
  async apply(dto: ApplyPlanDto, userId: string) {
    await this.boardsService.findOne(dto.boardId, userId)
    const perms = await this.boardsService.getMemberPermissions(dto.boardId, userId)
    const owner = await this.boardsService.isOwner(dto.boardId, userId)
    if (!owner && !perms.includes(BoardPermission.EDIT_TASKS) && !perms.includes(BoardPermission.ADMIN)) throw new ForbiddenException("You are not allowed to assign tasks")
    const members = await this.boardsService.getBoardMembers(dto.boardId, userId)
    const memberIds = new Set(members.map((m) => m.userId.toString()))
    const cols = await this.columnModel.find({ boardId: { $in: idVariants(dto.boardId) } }, { _id: 1 }).lean().exec()
    const colIds = new Set(cols.map((c: any) => c._id.toString()))
    const applied: string[] = []
    const failed: { taskId: string; reason: string }[] = []
    for (const a of dto.assignments) {
      try {
        if (!memberIds.has(a.assigneeId)) throw new Error("the assignee is not a member of this board")
        const t = await this.taskModel.findById(a.taskId).lean().exec()
        if (!t || !colIds.has((t as any).columnId.toString())) throw new NotFoundException("the task was not found on this board")
        await this.tasksService.update(a.taskId, { assigneeId: a.assigneeId } as any, userId)
        applied.push(a.taskId)
      } catch (e) {
        failed.push({ taskId: a.taskId, reason: (e as Error).message })
      }
    }
    return { applied, failed }
  }
}
