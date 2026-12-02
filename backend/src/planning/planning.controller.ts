import { Body, Controller, Get, Post, Put, Query, Request, UseGuards } from "@nestjs/common"
import { ApiTags } from "@nestjs/swagger"
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard"
import { PlanningService } from "./planning.service"
import { ApplyPlanDto, PlanRequestDto, SaveProfileDto } from "./dto/planning.dto"

interface AuthenticatedRequest extends Request {
  user: { userId: string }
}

@ApiTags("Planning")
@Controller("planning")
@UseGuards(JwtAuthGuard)
export class PlanningController {
  constructor(private readonly planning: PlanningService) {}

  /** Формує оптимізований план розподілу. Нічого не змінює в БД - лише пропонує. */
  @Post("plan")
  plan(@Body() dto: PlanRequestDto, @Request() req: AuthenticatedRequest) {
    return this.planning.plan(dto, req.user.userId)
  }

  /** Застосовує підтверджені користувачем призначення. */
  @Post("apply")
  apply(@Body() dto: ApplyPlanDto, @Request() req: AuthenticatedRequest) {
    return this.planning.apply(dto, req.user.userId)
  }

  @Get("profiles")
  profiles(@Query("boardId") boardId: string, @Request() req: AuthenticatedRequest) {
    return this.planning.listProfiles(boardId, req.user.userId)
  }

  @Put("profiles")
  saveProfile(@Body() dto: SaveProfileDto, @Request() req: AuthenticatedRequest) {
    return this.planning.saveProfile(dto, req.user.userId)
  }
}
