import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose"
import { type Document, Types } from "mongoose"

export type TaskDocument = Task & Document

@Schema({ timestamps: true })
export class TaskLabel {
  @Prop({ required: true })
  name: string

  @Prop({ required: true })
  color: string
}

@Schema({ timestamps: true })
export class TaskAttachment {
  @Prop({ required: true })
  name: string

  @Prop({ required: true })
  url: string

  @Prop({ required: true })
  size: number

  @Prop({ required: true })
  type: string

  @Prop({ type: Types.ObjectId, ref: "User", required: true })
  uploadedBy: Types.ObjectId
}

@Schema({ timestamps: true })
export class Task {
  @Prop({ required: true })
  title: string

  @Prop()
  description: string

  @Prop({ type: Types.ObjectId, ref: "Column", required: true })
  columnId: Types.ObjectId

  @Prop({ default: 0 })
  position: number

  @Prop({type: Date})
  dueDate: Date

  @Prop([String])
  labels: string[]

  @Prop({ type: Types.ObjectId, ref: "User" })
  assigneeId: Types.ObjectId

  @Prop([TaskLabel])
  customLabels: TaskLabel[]

  @Prop([TaskAttachment])
  attachments: TaskAttachment[]

  /** Пріоритет 1 (низький) .. 3 (високий) - використовується планувальником розподілу */
  @Prop({ type: Number, min: 1, max: 3, default: 2 })
  priority?: number

  /** Необхідні компетенції: [{skill, minLevel 1..5}] - жорстка вимога планувальника */
  @Prop({ type: [{ skill: { type: String, required: true }, minLevel: { type: Number, min: 1, max: 5, required: true }, _id: false }], default: [] })
  requiredSkills?: { skill: string; minLevel: number }[]

  /** Оцінка виконавця, години (необов'язкова) */
  @Prop({ type: Number, min: 0 })
  estimateHours?: number

  /** Фактичні витрати, години (вносяться при завершенні) */
  @Prop({ type: Number, min: 0 })
  actualHours?: number

  /** Момент потрапляння у колонку «готово» */
  @Prop({ type: Date })
  completedAt?: Date

  /** Виконавець НА МОМЕНТ завершення (assigneeId може змінитись пізніше) - для історії по виконавцях */
  @Prop({ type: Types.ObjectId })
  completedBy?: Types.ObjectId

  /** Останній прогноз ML до завершення задачі (знімок для тіньової оцінки якості) */
  @Prop({ type: Object })
  effortPrediction?: Record<string, any>
}

export const TaskSchema = SchemaFactory.createForClass(Task)
