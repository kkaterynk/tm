import {
  IsNotEmpty,
  IsString,
  IsMongoId,
  IsOptional,
  IsDateString,
  IsArray,
  IsInt,
  IsNumber,
  Max,
  Min,
  ValidateNested
} from "class-validator"
import {Type} from "class-transformer";

class TaskLabel {
  @IsString()
  name: string

  @IsString()
  color: string
}

class TaskAttachment {
  @IsString()
  name: string

  @IsString()
  url: string

  @IsNumber()
  size: number

  @IsString()
  type: string

  @IsString()
  uploadedBy: string
}

export class RequiredSkillDto {
  @IsString()
  skill: string

  @IsInt()
  @Min(1)
  @Max(5)
  minLevel: number
}

export class CreateTaskDto {
  @IsNotEmpty()
  @IsString()
  title: string

  @IsOptional()
  @IsString()
  description?: string

  @IsNotEmpty()
  @IsMongoId()
  columnId: string

  @IsOptional()
  @IsDateString()
  dueDate?: Date

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  labels?: string[]

  @IsOptional()
  @IsMongoId()
  assigneeId?: string

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TaskLabel)
  customLabels?: TaskLabel[]

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TaskAttachment)
  attachments?: TaskAttachment[]

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3)
  priority?: number

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RequiredSkillDto)
  requiredSkills?: RequiredSkillDto[]

  @IsOptional()
  @IsNumber()
  @Min(0.01)
  estimateHours?: number

  @IsOptional()
  @IsNumber()
  @Min(0.01)
  actualHours?: number
}
