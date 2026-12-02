import { idVariants, idVariantsMany } from "../common/id-variants"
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

  private embedder: ((text: string) => Promise<number[]>) | null = null

  /**
   * Embedder для моделей з embeddings-частиною (all-MiniLM-L6-v2, mean pooling + L2-нормалізація - так отримано навчальні embeddings).
   * Потрібен пакет @xenova/transformers (опційна залежність; модель завантажується з HuggingFace при першому запуску).
   * ПАРИТЕТ з sentence-transformers у цьому репозиторії не перевірявся: перед використанням запустіть `npm run check:embedder`.
   */
  private static async loadEmbedder(): Promise<(text: string) => Promise<number[]>> {
    // new Function - щоб tsc (commonjs) не перетворив import() на require(): пакет лише ESM
    const dynamicImport = new Function("m", "return import(m)") as (m: string) => Promise<any>
    const { pipeline } = await dynamicImport("@xenova/transformers")
    const extractor = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2")
    return async (text: string) => {
      const out = await extractor(text.slice(0, 5000), { pooling: "mean", normalize: true })
      return Array.from(out.data as Float32Array)
    }
  }

  async onModuleInit() {
    if (this.config.get<string>("EFFORT_ENABLED") === "false") {
      this.logger.log("Effort forecasting is disabled (EFFORT_ENABLED=false)")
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
      const predictor = new TieredPredictor(JSON.parse(raw) as TieredModelJson)
      if (predictor.needsEmbedding) {
        this.embedder = await EffortService.loadEmbedder()
      }
      this.predictor = predictor
      this.version = createHash("sha1").update(raw).digest("hex").slice(0, 10)
      this.logger.log(`Модель прогнозу завантажено (${this.version}): корпус ${this.predictor.info.corpus}, експертних ${this.predictor.info.expert}`)
    } catch (e) {
      this.predictor = null
      this.logger.error(`Failed to load the forecast model (an embeddings model requires @xenova/transformers): ${(e as Error).message}`)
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
   * Залишки (log1p) останніх завершених задач: team - усієї дошки, person[userId] - лише цього виконавця (за completedBy);
   * від найстарішої до найновішої, окреме вікно 30 для кожного. Лише з тієї ж версії моделі.
   * Залишок = log1p(факт) − μ без історії, збережений у момент прогнозу (effortPrediction.muLog).
   */
  async historyBundle(boardId: string, assigneeIds: string[] = []): Promise<{ team: number[]; person: Record<string, number[]> }> {
    const cols = await this.columnModel.find({ boardId: { $in: idVariants(boardId) } }, { _id: 1 }).lean().exec()
    if (cols.length === 0) return { team: [], person: {} }
    const w = 30
    const base = {
      columnId: { $in: idVariantsMany(cols.map((c) => c._id)) },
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
    const person: Record<string, number[]> = {}
    for (const id of new Set(assigneeIds.filter((x) => x && Types.ObjectId.isValid(x)))) {
      person[id] = await fetch({ completedBy: { $in: idVariants(id) } })
    }
    return { team, person }
  }

  async historyResiduals(boardId: string, assigneeId?: string): Promise<{ team: number[]; person: number[] }> {
    const b = await this.historyBundle(boardId, assigneeId ? [assigneeId] : [])
    return { team: b.team, person: assigneeId ? b.person[assigneeId] ?? [] : [] }
  }

  private async embed(text: string): Promise<number[] | null> {
    return this.predictor?.needsEmbedding && this.embedder ? this.embedder(text) : null
  }

  /**
   * Прогноз годин для кожної пари (задача, виконавець) для планувальника: історія завантажується один раз на дошку,
   * embedding - один раз на задачу. Повертає map taskId -> userId -> EffortPrediction.
   */
  async predictMatrix(
    boardId: string,
    tasks: { id: string; title: string; description?: string; estimateHours?: number | null }[],
    userIds: string[],
  ): Promise<Map<string, Map<string, EffortPrediction>>> {
    const p = this.ensure()
    const h = await this.historyBundle(boardId, userIds)
    const out = new Map<string, Map<string, EffortPrediction>>()
    for (const t of tasks) {
      const text = EffortService.textOf(t.title, t.description)
      const emb = await this.embed(text)
      const row = new Map<string, EffortPrediction>()
      for (const u of userIds) row.set(u, p.predict(text, t.estimateHours ?? null, h.team, h.person[u] ?? [], emb))
      out.set(t.id, row)
    }
    return out
  }

  /** Прогноз для кожної задачі її власним виконавцем (поточне навантаження): item.assigneeId береться з задачі. */
  async predictPairs(
    boardId: string,
    items: { id: string; title: string; description?: string; estimateHours?: number | null; assigneeId: string }[],
  ): Promise<Map<string, EffortPrediction>> {
    const p = this.ensure()
    const h = await this.historyBundle(boardId, items.map((x) => x.assigneeId))
    const out = new Map<string, EffortPrediction>()
    for (const t of items) {
      const text = EffortService.textOf(t.title, t.description)
      out.set(t.id, p.predict(text, t.estimateHours ?? null, h.team, h.person[t.assigneeId] ?? [], await this.embed(text)))
    }
    return out
  }

  private ensure(): TieredPredictor {
    if (!this.predictor) throw new ServiceUnavailableException("The effort forecast model is unavailable")
    return this.predictor
  }

  async predict(input: { title: string; description?: string; estimateHours?: number | null }, boardId?: string, assigneeId?: string): Promise<StoredPrediction> {
    const p = this.ensure()
    const h = boardId ? await this.historyResiduals(boardId, assigneeId) : { team: [], person: [] }
    const text = EffortService.textOf(input.title, input.description)
    const out = p.predict(text, input.estimateHours ?? null, h.team, h.person, await this.embed(text))
    return { ...out, modelVersion: this.version, predictedAt: new Date(), estimateUsed: input.estimateHours ?? null }
  }

  /** Тіньова оцінка якості на завершених задачах дошки: модель проти сирої оцінки виконавця. */
  async evaluation(boardId: string) {
    const cols = await this.columnModel.find({ boardId: { $in: idVariants(boardId) } }, { _id: 1 }).lean().exec()
    // лише прогнози ПОТОЧНОЇ версії моделі: метрики різних версій не змішуються; решту лише рахуємо
    const all: any[] = await this.taskModel
      .find({ columnId: { $in: idVariantsMany(cols.map((c) => c._id)) }, completedAt: { $ne: null }, actualHours: { $gt: 0 }, effortPrediction: { $ne: null } })
      .select({ actualHours: 1, estimateHours: 1, effortPrediction: 1 })
      .lean()
      .exec()
    const tasks = all.filter((t) => t.effortPrediction?.modelVersion === this.version)
    const otherVersions: Record<string, number> = {}
    for (const t of all) {
      const v = t.effortPrediction?.modelVersion ?? "unknown"
      if (v !== this.version) otherVersions[v] = (otherVersions[v] ?? 0) + 1
    }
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
      excluded_other_model_versions: otherVersions,
      note: tasks.length < 30 ? "Fewer than 30 completed tasks: figures are indicative only, no conclusions about quality can be drawn." : undefined,
    }
  }
}
