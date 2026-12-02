import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength, IsIn, IsUUID, IsBoolean } from 'class-validator';

export class CreateOrderDto {
  // 'combined' is retired for new orders (code kept, just not accepted right now).
  // @ApiProperty({ enum: ['scorecard_only', 'subscription', 'combined'] })
  // @IsIn(['scorecard_only', 'subscription', 'combined'])
  // packageType: 'scorecard_only' | 'subscription' | 'combined';
  @ApiProperty({ enum: ['scorecard_only', 'subscription'] })
  @IsIn(['scorecard_only', 'subscription'])
  packageType: 'scorecard_only' | 'subscription';

  @ApiProperty({ description: 'Display name (email always taken from JWT)' })
  @IsString()
  @MinLength(2)
  customerName: string;

  /** Project name entered at checkout (stored as order.organization; seeds project name on mark-paid). */
  @ApiProperty({ required: false, description: 'Project name for the scorecard (optional)' })
  @IsOptional()
  @IsString()
  organization?: string;

  /** Subscription (update) orders: the initial-report project to update. Required for 'subscription'. */
  @ApiProperty({ required: false, description: 'Project to update (subscription orders only)' })
  @IsOptional()
  @IsUUID()
  parentProjectId?: string;

  /** Optional; checkout is always invoice / mail check. */
  @ApiProperty({ enum: ['invoice'], required: false, default: 'invoice' })
  @IsOptional()
  @IsIn(['invoice'])
  checkoutMethod?: 'invoice';
}

export class MarkPaidDto {
  /** False records the payment and does not email the paid invoice. Defaults to sending it. */
  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  sendInvoice?: boolean;
}
