import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { config as loadDotenv } from 'dotenv';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { runPendingMigrations } from './database/run-migrations';
import { getErrorMessage } from './common/errors';
import { resolveCorsOrigins, resolveTrustProxy } from './common/config/network.config';
const compression = require('compression');
const helmet = require('helmet');

// Load .env before migrations (EC2/prod usually already has process.env set)
loadDotenv();

// Enterprise Inquiries & Scorecard Contact module enabled
async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // Auto-migrate on every boot (local + production). Set AUTO_MIGRATE=false to skip.
  const autoMigrate = String(process.env.AUTO_MIGRATE ?? 'true').toLowerCase() !== 'false';
  if (autoMigrate) {
    try {
      const result = await runPendingMigrations();
      if (result.applied.length) {
        logger.log(`Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`);
      } else {
        logger.log('Database migrations up to date.');
      }
    } catch (err: unknown) {
      logger.error(`Migration failed — refusing to start: ${getErrorMessage(err)}`);
      process.exit(1);
    }
  } else {
    logger.warn('AUTO_MIGRATE=false — skipping migrations on boot.');
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const isProd = process.env.NODE_ENV === 'production';

  // Behind nginx / a load balancer req.ip is the proxy unless we trust X-Forwarded-For.
  // Rate limiting keys on req.ip, so this keeps one abusive client from throttling everyone.
  const trustProxy = resolveTrustProxy();
  app.set('trust proxy', trustProxy);
  logger.log(`Express trust proxy: ${String(trustProxy)}`);

  // Security headers (CSP only in production: Swagger UI needs inline scripts in dev)
  app.use(
    helmet({
      contentSecurityPolicy: isProd ? undefined : false,
      // API responses are fetched cross-origin by the SPA
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // Enable HTTP Gzip compression for fast payloads
  app.use(compression());


  // CORS: explicitly allow trusted production frontend origins.
  const corsOrigins = resolveCorsOrigins();

  if (isProd && (!corsOrigins || corsOrigins.length === 0)) {
    throw new Error(
      'CORS_ORIGINS must be configured in production. Refusing to start with permissive CORS.',
    );
  }

  app.enableCors({
    origin: corsOrigins ?? '*',
    credentials: false,
    methods: [
      'GET',
      'HEAD',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'OPTIONS',
    ],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
    ],
    exposedHeaders: [
      'Retry-After',
      'Content-Disposition',
    ],
  });

  logger.log(
    `CORS allowed origins: ${corsOrigins?.join(', ') ?? 'Development fallback'}`,
  );



  // Global Interceptors & Filters
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  // Swagger Documentation Setup (disabled in production)
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Rose Associates — Prosperity Builder Scorecard API')
      .setDescription('NestJS REST API microservice for real-estate project assessments, dynamic template schemas, conditional rules, scoring, and analytics.')
      .setVersion('1.0')
      .addBearerAuth()
      .addTag('Projects')
      .addTag('Templates')
      .addTag('Analytics')
      .addTag('Settings')
      .addTag('Orders & Payments')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = process.env.PORT;
  await app.listen(port);
  logger.log(`NestJS Backend Application running on: http://localhost:${port}`);
  if (process.env.NODE_ENV !== 'production') {
    logger.log(`Swagger API Documentation available at: http://localhost:${port}/api/docs`);
  }
}

bootstrap();
