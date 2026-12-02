import { forwardRef, Module } from "@nestjs/common"
import { MongooseModule } from "@nestjs/mongoose"
import { Task, TaskSchema } from "../tasks/schemas/task.schema"
import { Column, ColumnSchema } from "../columns/schemas/column.schema"
import { BoardsModule } from "../boards/boards.module"
import { TasksModule } from "../tasks/tasks.module"
import { EffortModule } from "../effort/effort.module"
import { MemberProfile, MemberProfileSchema } from "./schemas/member-profile.schema"
import { PlanningController } from "./planning.controller"
import { PlanningService } from "./planning.service"

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Task.name, schema: TaskSchema },
      { name: Column.name, schema: ColumnSchema },
      { name: MemberProfile.name, schema: MemberProfileSchema },
    ]),
    forwardRef(() => BoardsModule),
    forwardRef(() => TasksModule),
    EffortModule,
  ],
  controllers: [PlanningController],
  providers: [PlanningService],
})
export class PlanningModule {}
