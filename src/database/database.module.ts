import { Module } from '@nestjs/common';
import { SequelizeModule } from '@nestjs/sequelize';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { AppSettings } from '../modules/settings/entities/app-settings.entity';
import { RatingBand } from '../modules/settings/entities/rating-band.entity';
import { TemplateSection } from '../modules/templates/entities/template-section.entity';
import { TemplateCategory } from '../modules/templates/entities/template-category.entity';
import { TemplateGroup } from '../modules/templates/entities/template-group.entity';
import { TemplateColumn } from '../modules/templates/entities/template-column.entity';
import { Project } from '../modules/projects/entities/project.entity';
import { ProjectCycle } from '../modules/projects/entities/project-cycle.entity';
import { ProjectDataRecord } from '../modules/projects/entities/project-data-record.entity';
import { PaymentMilestone } from '../modules/payments/entities/payment-milestone.entity';
import { Order } from '../modules/orders/entities/order.entity';
import { PaymentAttempt } from '../modules/orders/entities/payment-attempt.entity';
import { OrderInstallment } from '../modules/orders/entities/order-installment.entity';
import { QuestionnaireSubmission } from '../modules/intake/entities/questionnaire-submission.entity';
import { ExternalDataStaging } from '../modules/ingestion/entities/external-data-staging.entity';
import { ScorecardRollup } from '../modules/engine/entities/scorecard-rollup.entity';
import { LandingReport } from '../modules/landing-cms/entities/landing-report.entity';
import { LandingProject } from '../modules/landing-cms/entities/landing-project.entity';
import { LandingMedia } from '../modules/landing-cms/entities/landing-media.entity';
import { LandingPartner } from '../modules/landing-cms/entities/landing-partner.entity';
import { AnalyticsWidget } from '../modules/analytics/entities/analytics-widget.entity';
import { User } from '../modules/users/entities/user.entity';
import { Inquiry } from '../modules/inquiries/entities/inquiry.entity';
import { postgresDialectOptions } from './sequelize';

function poolNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

@Module({
  imports: [
    SequelizeModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        dialect: 'postgres',
        host: configService.get<string>('DB_HOST'),
        port: configService.get<number>('DB_PORT'),
        username: configService.get<string>('DB_USERNAME'),
        password: configService.get<string>('DB_PASSWORD'),
        database: configService.get<string>('DB_DATABASE'),
        dialectOptions: postgresDialectOptions(configService.get<string>('DB_HOST')),
        // Bounded pool: under a request flood we queue briefly then fail fast (503-ish)
        // instead of hanging on Sequelize's default 30s acquire wait.
        pool: {
          max: poolNumber(configService.get<string>('DB_POOL_MAX'), 10),
          min: 0,
          acquire: poolNumber(configService.get<string>('DB_POOL_ACQUIRE_MS'), 15000),
          idle: poolNumber(configService.get<string>('DB_POOL_IDLE_MS'), 10000),
        },
        models: [
          User,
          AppSettings,
          RatingBand,
          TemplateSection,
          TemplateCategory,
          TemplateGroup,
          TemplateColumn,
          Project,
          ProjectCycle,
          ProjectDataRecord,
          PaymentMilestone,
          Order,
          PaymentAttempt,
          OrderInstallment,
          QuestionnaireSubmission,
          ExternalDataStaging,
          ScorecardRollup,
          LandingReport,
          LandingProject,
          LandingMedia,
          LandingPartner,
          AnalyticsWidget,
          Inquiry,
        ],
        autoLoadModels: true,
        // Schema changes must go through Umzug migrations (src/database/migrations).
        synchronize: false,
        logging: process.env.NODE_ENV === 'development' ? console.log : false,
      }),
    }),
  ],
})
export class DatabaseModule { }
