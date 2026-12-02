import { Injectable, Logger, OnModuleInit, ServiceUnavailableException } from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import { InjectModel } from "@nestjs/mongoose"
import { createHash } from "crypto"
import { existsSync, readFileSync } from "fs"
import { isAbsolute, join } from "path"
import { Model, Types } from "mongoose"
import { Task, TaskDocument } from "../tasks/schemas/task.schema"
import { Column, ColumnDocument } from "../columns/schemas/column.schema"
import { EffortPrediction, TieredModelJson, TieredPredictor } from "./core/tiered-predictor"

export interface StoredPrediction extends EffortPrediction {
  modelVersion: string
  predictedAt: Date
  estimateUsed: number | null
}

const DONE_TITLE = /^(done|completed|finished|closed|готово|виконано|завершено|закрито)$/i

@Injectable()
export class EffortService implements OnModuleInit {
  private readonly logger = new Logger(EffortService.name)
  private predictor: TieredPredictor | null = null
  private version = "none"

  constructor(
    private readonly config: ConfigService,
    @InjectModel(Task.name) private readonly taskModel: Model<TaskDocument>,
    @InjectModel(Column.name) private readonly columnModel: Model<ColumnDocument>,
  ) {}

  onModuleInit() {
    if (this.config.get<string>("EFFORT_ENABLED") === "false") {
      this.logger.log("Прогноз трудомісткості вимкнено (EFFORT_ENABLED=false)")
      return
    }
    const configured = this.config.get<string>("EFFORT_MODEL_PATH") || "models/effort-model.json"
    const path = isAbsolute(configured) ? configured : join(process.cwd(), configured)
    if (!existsSync(path)) {
      this.logger.warn(`Файл моделі не знайдено: ${path}. Прогноз недоступний, решта застосунку працює.`)
      return
    }
    try {
      const raw = readFileSync(path, "utf8")
      this.predictor = new TieredPredictor(JSON.parse(raw) as TieredModelJson)
      this.version = createHash("sha1").update(raw).digest("hex").slice(0, 10)
      this.logger.log(`Модель прогнозу завантажено (${this.version}): корпус ${this.predictor.info.corpus}, експертних ${this.predictor.info.expert}`)
    } catch (e) {
      this.logger.error(`Не вдалося завантажити модель прогнозу: ${(e as Error).message}`)
    }
  }

  get available(): boolean {
    return this.predictor !== null
  }

  get modelVersion(): string {
    return this.version
  }

  get modelInfo() {
    return this.predictor ? { version: this.version, ...this.predictor.info } : null
  }

  isDoneColumn(column: { isDone?: boolean; title?: string }): boolean {
    if (typeof column.isDone === "boolean") return column.isDone
    return DONE_TITLE.test((column.title || "").trim())
  }

  static textOf(title: string, description?: string): string {
    return [title, description].filter(Boolean).join("\n")
  }

  /**
   * Залишки (log1p) останніх завершених задач: team - усієї дошки, person - лише цього виконавця (за completedBy);
   * від найстарішої до найновішої, окреме вікно 30 для кожного. Лише з тієї ж версії моделі.
   * Залишок = log1p(факт) − μ без історії, збережений у момент прогнозу (effortPrediction.muLog).
   */
  async historyResiduals(boardId: string, assigneeId?: string): Promise<{ team: number[]; person: number[] }> {
    const cols = await this.columnModel.find({ boardId: new Types.ObjectId(boardId) }, { _id: 1 }).lean().exec()
    if (cols.length === 0) return { team: [], person: [] }
    const w = 30
    const base = {
      columnId: { $in: cols.map((c) => c._id) },
      completedAt: { $ne: null },
      actualHours: { $gt: 0 },
      "effortPrediction.modelVersion": this.version,
      "effortPrediction.muLog": { $type: "number" },
    }
    const fetch = async (extra: Record<string, any>) => {
      const tasks = await this.taskModel
        .find({ ...base, ...extra })
        .sort({ completedAt: -1 })
        .limit(w)
        .select({ actualHours: 1, effortPrediction: 1 })
        .lean()
        .exec()
      return tasks.reverse().map((t: any) => Math.log1p(t.actualHours) - t.effortPrediction.muLog)
    }
    const team = await fetch({})
    const person = assigneeId && Types.ObjectId.isValid(assigneeId) ? await fetch({ completedBy: new Types.ObjectId(assigneeId) }) : []
    return { team, person }
  }

  private ensure(): TieredPredictor {
    if (!this.predictor) throw new ServiceUnavailableException("Модель прогнозу трудомісткості недоступна")
    return this.predictor
  }

  async predict(input: { title: string; description?: string; estimateHours?: number | null }, boardId?: string, assigneeId?: string): Promise<StoredPrediction> {
    const p = this.ensure()
    const h = boardId ? await this.historyResiduals(boardId, assigneeId) : { team: [], person: [] }
    const out = p.predict(EffortService.textOf(input.title, input.description), input.estimateHours ?? null, h.team, h.person)
    return { ...out, modelVersion: this.version, predictedAt: new Date(), estimateUsed: input.estimateHours ?? null }
  }

  /** Тіньова оцінка якості на завершених задачах дошки: модель проти сирої оцінки виконавця. */
  async evaluation(boardId: string) {
    const cols = await this.columnModel.find({ boardId: new Types.ObjectId(boardId) }, { _id: 1 }).lean().exec()
    const tasks: any[] = await this.taskModel
      .find({ columnId: { $in: cols.map((c) => c._id) }, completedAt: { $ne: null }, actualHours: { $gt: 0 }, effortPrediction: { $ne: null } })
      .select({ actualHours: 1, estimateHours: 1, effortPrediction: 1 })
      .lean()
      .exec()
    const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null)
    const within2x = (pred: number, act: number) => pred > 0 && act / pred <= 2 && act / pred >= 0.5
    const agg = (rows: any[]) => {
      const withEst = rows.filter((t) => t.estimateHours > 0)
      return {
        n: rows.length,
        mae_model: mean(rows.map((t) => Math.abs(t.effortPrediction.p50 - t.actualHours))),
        mae_model_no_history: mean(rows.map((t) => Math.abs(Math.expm1(t.effortPrediction.muLog) - t.actualHours))),
        within2x_model: mean(rows.map((t) => (within2x(t.effortPrediction.p50, t.actualHours) ? 1 : 0))),
        interval_p10_p90_coverage: mean(rows.map((t) => (t.actualHours >= t.effortPrediction.p10 && t.actualHours <= t.effortPrediction.p90 ? 1 : 0))),
        n_with_estimate: withEst.length,
        mae_estimate: mean(withEst.map((t) => Math.abs(t.estimateHours - t.actualHours))),
        mae_model_on_estimated: mean(withEst.map((t) => Math.abs(t.effortPrediction.p50 - t.actualHours))),
        within2x_estimate: mean(withEst.map((t) => (within2x(t.estimateHours, t.actualHours) ? 1 : 0))),
      }
    }
    const byMode: Record<string, any> = {}
    for (const m of ["text", "estimate_raw", "estimate_text"]) {
      const rows = tasks.filter((t) => t.effortPrediction.mode === m)
      if (rows.length) byMode[m] = agg(rows)
    }
    const total = agg(tasks)
    return {
      modelVersion: this.version,
      ...total,
      by_mode: byMode,
      note: tasks.length < 30 ? "Менше 30 завершених задач: цифри орієнтовні, висновків про якість робити не можна." : undefined,
    }
  }
}
