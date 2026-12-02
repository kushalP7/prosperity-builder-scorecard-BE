import { Module, forwardRef } from '@nestjs/common';
import { SequelizeModule } from '@nestjs/sequelize';
import { ScorecardRollup } from './entities/scorecard-rollup.entity';
import { Project } from '../projects/entities/project.entity';
import { ProjectCycle } from '../projects/entities/project-cycle.entity';
import { ProjectDataRecord } from '../projects/entities/project-data-record.entity';
import { QuestionnaireSubmission } from '../intake/entities/questionnaire-submission.entity';
import { ExternalDataStaging } from '../ingestion/entities/external-data-staging.entity';
import { ScoringEngine } from './scoring.engine';
import { FormulaEngine } from './formula.engine';
import { CalculatorService } from './calculator.service';
import { CalibrationController } from './calibration.controller';
import { PaymentsModule } from '../payments/payments.module';
import { AuthModule } from '../auth/auth.module';
import { OrdersModule } from '../orders/orders.module';
import { UploadsModule } from '../uploads/uploads.module';

import { ScorecardCalcService } from './scorecard-calc.service';

@Module({
  imports: [
    SequelizeModule.forFeature([
      ScorecardRollup,
      Project,
      ProjectCycle,
      ProjectDataRecord,
      QuestionnaireSubmission,
      ExternalDataStaging,
    ]),
    PaymentsModule,
    AuthModule,
    UploadsModule,
    forwardRef(() => OrdersModule),
  ],
  controllers: [CalibrationController],
  providers: [CalculatorService, ScoringEngine, FormulaEngine, ScorecardCalcService],
  exports: [CalculatorService, ScoringEngine, FormulaEngine, ScorecardCalcService],
})
export class EngineModule {}
