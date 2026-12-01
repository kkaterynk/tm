import { forwardRef, Module } from "@nestjs/common"
import { MongooseModule } from "@nestjs/mongoose"
import { Task, TaskSchema } from "../tasks/schemas/task.schema"
import { Column, ColumnSchema } from "../columns/schemas/column.schema"
import { BoardsModule } from "../boards/boards.module"
import { EffortController } from "./effort.controller"
import { EffortService } from "./effort.service"

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Task.name, schema: TaskSchema },
      { name: Column.name, schema: ColumnSchema },
    ]),
    forwardRef(() => BoardsModule),
  ],
  controllers: [EffortController],
  providers: [EffortService],
  exports: [EffortService],
})
export class EffortModule {}
