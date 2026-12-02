import { IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString, MaxLength } from "class-validator"

export class PredictEffortDto {
  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  title: string

  @IsOptional()
  @IsString()
  description?: string

  /** Оцінка виконавця в годинах - необов'язкова: без неї прогноз будується лише за текстом */
  @IsOptional()
  @IsNumber()
  @IsPositive()
  estimateHours?: number

  /** Дошка (команда): якщо вказано, до прогнозу застосовується історія завершених задач цієї дошки */
  @IsOptional()
  @IsMongoId()
  boardId?: string

  /** Виконавець: якщо вказано, додатково враховується його власна історія (ієрархічно, зі стисканням до командної) */
  @IsOptional()
  @IsMongoId()
  assigneeId?: string
}
