import { IsBoolean, IsNotEmpty, IsOptional, IsString, IsMongoId } from "class-validator"

export class CreateColumnDto {
  @IsNotEmpty()
  @IsString()
  title: string

  @IsNotEmpty()
  @IsMongoId()
  boardId: string

  @IsOptional()
  @IsBoolean()
  isDone?: boolean
}
