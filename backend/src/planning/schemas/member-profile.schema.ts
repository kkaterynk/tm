import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose"
import { type Document, Types } from "mongoose"

export type MemberProfileDocument = MemberProfile & Document

/** Профіль виконавця на дошці: місткість і компетенції (окремо від BoardMember, бо власник дошки не є записом BoardMember). */
@Schema({ timestamps: true })
export class MemberProfile {
  @Prop({ type: Types.ObjectId, ref: "Board", required: true })
  boardId: Types.ObjectId

  @Prop({ type: Types.ObjectId, ref: "User", required: true })
  userId: Types.ObjectId

  /** Робочих годин на тиждень (5-денний тиждень) */
  @Prop({ type: Number, min: 0, max: 80, default: 30 })
  capacityHoursPerWeek: number

  /** Компетенції: рівень 1..5 */
  @Prop({ type: [{ name: { type: String, required: true }, level: { type: Number, min: 1, max: 5, required: true }, _id: false }], default: [] })
  skills: { name: string; level: number }[]
}

export const MemberProfileSchema = SchemaFactory.createForClass(MemberProfile)
MemberProfileSchema.index({ boardId: 1, userId: 1 }, { unique: true })
