import { Type } from "class-transformer"
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsMongoId, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from "class-validator"

export class WeightsDto {
  @IsOptional() @IsNumber() @Min(0) unassigned?: number
  @IsOptional() @IsNumber() @Min(0) late?: number
  @IsOptional() @IsNumber() @Min(0) balance?: number
  @IsOptional() @IsNumber() @Min(0) fit?: number
}

export class PlanRequestDto {
  @IsMongoId()
  boardId: string

  /** Горизонт планування, робочих днів */
  @IsOptional() @IsInt() @Min(1) @Max(60)
  horizonDays?: number

  /** unassigned - лише задачі без виконавця (поточні призначення рахуються як навантаження); all_open - перепланувати всі незавершені */
  @IsOptional() @IsIn(["unassigned", "all_open"])
  scope?: "unassigned" | "all_open"

  /** p50 - очікуваний час; p80 - обережне планування */
  @IsOptional() @IsIn(["p50", "p80"])
  effortQuantile?: "p50" | "p80"

  /** Штраф до тривалості за недостатній рівень компетенцій (0 - вимкнено) */
  @IsOptional() @IsNumber() @Min(0) @Max(1)
  skillPenalty?: number

  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsMongoId({ each: true })
  taskIds?: string[]

  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsMongoId({ each: true })
  memberIds?: string[]

  @IsOptional() @ValidateNested() @Type(() => WeightsDto)
  weights?: WeightsDto

  @IsOptional() @IsInt()
  seed?: number
}

export class SkillDto {
  @IsString() @MaxLength(40)
  name: string

  @IsInt() @Min(1) @Max(5)
  level: number
}

export class SaveProfileDto {
  @IsMongoId() boardId: string
  @IsMongoId() userId: string

  @IsNumber() @Min(0) @Max(80)
  capacityHoursPerWeek: number

  @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => SkillDto)
  skills: SkillDto[]
}

export class AssignmentDto {
  @IsMongoId() taskId: string
  @IsMongoId() assigneeId: string
}

export class ApplyPlanDto {
  @IsMongoId() boardId: string

  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => AssignmentDto)
  assignments: AssignmentDto[]
}
