import { Body, Controller, forwardRef, Get, Inject, Post, Query, Request, UseGuards } from "@nestjs/common"
import { ApiTags } from "@nestjs/swagger"
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard"
import { BoardsService } from "../boards/boards.service"
import { EffortService } from "./effort.service"
import { PredictEffortDto } from "./dto/predict-effort.dto"

interface AuthenticatedRequest extends Request {
  user: { userId: string }
}

@ApiTags("Effort")
@Controller("effort")
@UseGuards(JwtAuthGuard)
export class EffortController {
  constructor(
    private readonly effortService: EffortService,
    @Inject(forwardRef(() => BoardsService)) private readonly boardsService: BoardsService,
  ) {}

  /** Попередній перегляд прогнозу для чернетки задачі (нічого не зберігає). */
  @Post("predict")
  async predict(@Body() dto: PredictEffortDto, @Request() req: AuthenticatedRequest) {
    if (dto.boardId) await this.boardsService.findOne(dto.boardId, req.user.userId) // перевірка доступу до дошки
    const prediction = await this.effortService.predict(dto, dto.boardId, dto.assigneeId)
    return { ...prediction, model: this.effortService.modelInfo }
  }

  /** Метрики моделі проти оцінок виконавців на завершених задачах дошки. */
  @Get("evaluation")
  async evaluation(@Query("boardId") boardId: string, @Request() req: AuthenticatedRequest) {
    await this.boardsService.findOne(boardId, req.user.userId)
    return this.effortService.evaluation(boardId)
  }
}
