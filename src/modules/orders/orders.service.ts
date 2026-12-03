import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/sequelize';
import { Op, QueryTypes } from 'sequelize';
import * as path from 'path';
import * as fs from 'fs';
import { Order, OrderStatus, PackageType } from './entities/order.entity';
import { PaymentAttempt } from './entities/payment-attempt.entity';
import { OrderInstallment, InstallmentDueEvent } from './entities/order-installment.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { SettingsService } from '../settings/settings.service';
import { ProjectsService } from '../projects/projects.service';
import { ProjectCyclesService } from '../projects/project-cycles.service';
import { UsersService } from '../users/users.service';
import { EmailService } from '../../integrations/email/email.service';
import { Project, ProjectStatus } from '../projects/entities/project.entity';
import { projectSlotsForOrder } from '../../common/package-allowance';
import {
  MAX_UPDATES_PER_INITIAL,
  orderHoldsReports,
  orderIsEntitled,
  ENTITLED_ORDER_WHERE,
} from '../../common/order-entitlement';
import { timelineStepFromProjectStatus } from '../../common/order-timeline';
import { getErrorMessage } from '../../common/errors';
import { getFrontendBaseUrl } from '../../common/frontend-url';
import {
  buildOrderConfirmedTemplate,
  buildOrderConfirmedText,
  buildPaymentReminderTemplate,
  buildPaymentReminderText,
  buildScorecardReportDeliveredTemplate,
  buildScorecardReportDeliveredText,
} from '../../common/email-templates';
import { buildInvoicePdf } from '../../common/invoice-pdf';
import { getInvoiceCompany, getInvoiceVatRatePercent } from '../../common/invoice-config';
import { prosperityBuilderScorecardReportFileName } from '../../common/scorecard-report-filename';
type AuthUser = { id: string; email?: string; name?: string; role?: string };

const STAFF_ROLES = new Set(['super_admin', 'project_lead']);

/** Orderable packages. 'combined' is retired for now (commented out, not removed). */
const PACKAGE_META: Partial<Record<PackageType, { name: string; priceKey: 'reportPrice' | 'subscriptionPrice' | 'combinedPrice'; description: string }>> = {
  scorecard_only: {
    name: 'Scorecard Only',
    priceKey: 'reportPrice',
    description: 'Initial scorecard report. Paid in two installments: half on order, half on delivery of the report.',
  },
  subscription: {
    name: 'Scorecard Subscription',
    priceKey: 'subscriptionPrice',
    description: `Scorecard update report: up to ${MAX_UPDATES_PER_INITIAL} per initial report, ordered whenever you choose. One invoice per update.`,
  },
  // combined: {
  //   name: 'Combined Package',
  //   priceKey: 'combinedPrice',
  //   description: 'Scorecard plus subscription bundle',
  // },
};

/** Installment schedule per package: 'scorecard_only' splits in two, everything else is one payment. */
const SPLIT_PACKAGES = new Set<PackageType>(['scorecard_only']);

function buildSchedule(
  packageType: PackageType,
  totalAmount: number,
): Array<{ sequence: number; amount: number; dueEvent: InstallmentDueEvent }> {
  const totalCents = Math.round(Number(totalAmount || 0) * 100);
  if (!SPLIT_PACKAGES.has(packageType)) {
    return [{ sequence: 1, amount: totalCents / 100, dueEvent: 'on_order' }];
  }
  const firstCents = Math.ceil(totalCents / 2);
  return [
    { sequence: 1, amount: firstCents / 100, dueEvent: 'on_order' },
    { sequence: 2, amount: (totalCents - firstCents) / 100, dueEvent: 'on_delivery' },
  ];
}

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectModel(Order) private readonly orderModel: typeof Order,
    @InjectModel(PaymentAttempt) private readonly attemptModel: typeof PaymentAttempt,
    @InjectModel(OrderInstallment) private readonly installmentModel: typeof OrderInstallment,
    @InjectModel(Project) private readonly projectModel: typeof Project,
    private readonly settingsService: SettingsService,
    @Inject(forwardRef(() => ProjectsService))
    private readonly projectsService: ProjectsService,
    @Inject(forwardRef(() => ProjectCyclesService))
    private readonly projectCyclesService: ProjectCyclesService,
    private readonly usersService: UsersService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  /** Checkout is invoice / mail-check only (no Stripe or stub card). */
  getPaymentConfig() {
    return {
      provider: 'invoice' as const,
      requested: 'invoice' as const,
      stripeConfigured: false,
      stubAllowed: false,
      message: 'Offline Invoice / mail check only. Super admin marks orders paid after payment is received.',
    };
  }

  private isStaff(user?: AuthUser | null) {
    return !!user?.role && STAFF_ROLES.has(user.role);
  }

  private assertOwner(order: Order, user: AuthUser) {
    if (!user?.id) {
      throw new UnauthorizedException('Authentication required.');
    }
    if (this.isStaff(user)) return;
    if (order.customerUserId !== user.id) {
      throw new ForbiddenException('You do not have access to this order.');
    }
  }

  async onModuleInit() {
    try {
      await this.backfillProjectOrderLinks();
    } catch (err: unknown) {
      this.logger.warn(`Project↔Order backfill soft-failed: ${getErrorMessage(err)}`);
    }
  }

  async syncTimelineForProject(_projectId: string, _projectStatus?: string): Promise<void> {
    return;
  }

  async getPackages() {
    const settings = await this.settingsService.getSettings();
    const prices = settings.planPrices || {
      reportPrice: 15000,
      subscriptionPrice: 12000,
      combinedPrice: 48000,
    };

    return (Object.keys(PACKAGE_META) as PackageType[]).map((key) => {
      const meta = PACKAGE_META[key]!;
      const amount = Number(prices[meta.priceKey] ?? 0);
      return {
        id: key,
        packageType: key,
        name: meta.name,
        description: meta.description,
        amount,
        currency: 'USD',
        /** Payment schedule shown at checkout (one invoice per installment). */
        installments: buildSchedule(key, amount).map((s, _i, all) => ({
          ...s,
          label: this.installmentLabel(s.sequence, all.length),
        })),
      };
    });
  }

  private installmentLabel(sequence: number, count: number): string {
    return `Installment ${sequence} of ${count}`;
  }

  /** Ensure an order has its installment rows (legacy pending orders get theirs lazily). */
  private async ensureInstallments(order: Order): Promise<OrderInstallment[]> {
    const existing = await this.installmentModel.findAll({
      where: { orderId: order.id },
      order: [['sequence', 'ASC']],
    });
    if (existing.length > 0) return existing;
    const schedule = buildSchedule(order.packageType, Number(order.amountDue));
    const created: OrderInstallment[] = [];
    for (const s of schedule) {
      created.push(
        await this.installmentModel.create({
          orderId: order.id,
          sequence: s.sequence,
          amount: s.amount,
          dueEvent: s.dueEvent,
          status: 'pending',
        } as any),
      );
    }
    return created;
  }

  /** Drop unpaid installments and rebuild them (used when a pending order is re-requested). */
  private async resetInstallments(order: Order): Promise<void> {
    await this.installmentModel.destroy({ where: { orderId: order.id } });
    await this.ensureInstallments(order);
  }

  private orderIncludes() {
    return [
      { model: PaymentAttempt, as: 'paymentAttempts' },
      { model: OrderInstallment, as: 'installments' },
    ];
  }

  /**
   * Customer's initial-report projects that can still order updates (max 3 per initial report).
   * Requires the initial order to be entitled (first installment recorded or paid).
   */
  async getUpdateEligibility(user: AuthUser) {
    if (!user?.id) throw new UnauthorizedException('Authentication required.');
    const email = String(user.email || '').trim().toLowerCase();

    const ownerWhere: any[] = [{ customerUserId: user.id }];
    if (email) ownerWhere.push({ clientEmail: email });

    const projects = await this.projectModel.findAll({
      where: {
        deleted: { [Op.ne]: true },
        orderId: { [Op.ne]: null },
        [Op.or]: ownerWhere,
      },
      attributes: ['id', 'name', 'county', 'state', 'year', 'orderId', 'status'],
      order: [['createdAt', 'ASC']],
    });
    if (projects.length === 0) return [];

    const orderIds = Array.from(new Set(projects.map((p) => p.orderId as string)));
    const initialOrders = await this.orderModel.findAll({
      where: {
        id: { [Op.in]: orderIds },
        packageType: 'scorecard_only',
        [Op.and]: [ENTITLED_ORDER_WHERE],
      },
    });
    const initialById = new Map(initialOrders.map((o) => [o.id, o]));

    const eligible = projects.filter((p) => initialById.has(p.orderId as string));
    if (eligible.length === 0) return [];

    const updateOrders = await this.orderModel.findAll({
      where: {
        packageType: 'subscription',
        parentProjectId: { [Op.in]: eligible.map((p) => p.id) },
        status: { [Op.in]: ['pending', 'paid'] },
      },
      attributes: ['parentProjectId', 'status', 'amountPaid'],
    });
    const usedByProject = new Map<string, number>();
    const unpaidByProject = new Set<string>();
    for (const o of updateOrders) {
      const k = String(o.parentProjectId);
      usedByProject.set(k, (usedByProject.get(k) || 0) + 1);
      if (o.status === 'pending' && Number(o.amountPaid || 0) <= 0) unpaidByProject.add(k);
    }

    const cycleStatus = await this.projectCyclesService.statusByProject(eligible.map((p) => p.id));

    return eligible.map((p) => {
      const updatesUsed = usedByProject.get(p.id) || 0;
      const latestStatus = cycleStatus.get(p.id)?.status || p.status;
      const released = latestStatus === ProjectStatus.PUBLISHED;
      const unpaid = unpaidByProject.has(p.id);
      let updatesRemaining = Math.max(0, MAX_UPDATES_PER_INITIAL - updatesUsed);
      let blockedReason: string | null = null;
      if (updatesUsed >= MAX_UPDATES_PER_INITIAL) {
        updatesRemaining = 0;
        blockedReason = `All ${MAX_UPDATES_PER_INITIAL} updates for this project have already been ordered.`;
      } else if (unpaid) {
        updatesRemaining = 0;
        blockedReason = 'An update order is already waiting for payment.';
      } else if (!released) {
        updatesRemaining = 0;
        blockedReason = 'The previous report must be Released before the next update can be ordered.';
      }
      return {
        projectId: p.id,
        name: p.name,
        county: p.county,
        state: p.state,
        year: p.year,
        orderNumber: initialById.get(p.orderId as string)?.orderNumber,
        updatesUsed,
        updatesRemaining,
        nextUpdateNumber: Math.min(MAX_UPDATES_PER_INITIAL, updatesUsed + 1),
        maxUpdates: MAX_UPDATES_PER_INITIAL,
        blockedReason,
      };
    });
  }

  private async nextOrderNumber(): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `ORD-${year}-`;
    // Use max existing suffix (not row count) so gaps/deletes don't collide on unique orderNumber.
    const latest = await this.orderModel.findOne({
      where: { orderNumber: { [Op.like]: `${prefix}%` } },
      order: [['orderNumber', 'DESC']],
      attributes: ['orderNumber'],
    });
    let next = 1;
    if (latest?.orderNumber) {
      const suffix = Number(String(latest.orderNumber).slice(prefix.length));
      if (Number.isFinite(suffix) && suffix >= next) next = suffix + 1;
    }
    return `${prefix}${String(next).padStart(3, '0')}`;
  }


  async createOrder(dto: CreateOrderDto, user: AuthUser) {
    if (!user?.id || !user?.email) {
      throw new UnauthorizedException('Authentication required to start checkout.');
    }

    const packages = await this.getPackages();
    const selected = packages.find((p) => p.packageType === dto.packageType);
    if (!selected || !selected.amount) {
      throw new BadRequestException('Invalid package or price not configured in Settings.');
    }

    const email = String(user.email).trim().toLowerCase();
    const name = (dto.customerName || user.name || '').trim();
    if (name.length < 2) {
      throw new BadRequestException('Client name is required.');
    }
    let organization = dto.organization?.trim() || null;
    const customerUserId = user.id;
    const provider = 'invoice';

    // Subscription = a scorecard "update": only for a project whose initial report was ordered,
    // up to MAX_UPDATES_PER_INITIAL per initial report, one invoice per update.
    let parentProjectId: string | null = null;
    let updateNumber: number | null = null;
    if (dto.packageType === 'subscription') {
      if (!dto.parentProjectId) {
        throw new BadRequestException('Choose the project you want to order an update for.');
      }
      const eligibility = await this.getUpdateEligibility(user);
      const target = eligibility.find((e) => e.projectId === dto.parentProjectId);
      if (!target) {
        throw new BadRequestException(
          'Updates can only be ordered for a project whose initial report has been ordered.',
        );
      }
      parentProjectId = target.projectId;
      updateNumber = target.updatesUsed + 1;
    }

    const existing = await this.orderModel.findOne({
      where: {
        packageType: dto.packageType,
        parentProjectId,
        // Never recycle an order that already has a recorded installment.
        amountPaid: 0,
        status: { [Op.in]: ['pending', 'failed'] },
        [Op.or]: [{ customerUserId }, { customerEmail: email }],
      },
      order: [['updatedAt', 'DESC']],
    });

    if (parentProjectId && !existing) {
      const target = (await this.getUpdateEligibility(user)).find((e) => e.projectId === parentProjectId);
      if (!target || target.updatesRemaining <= 0) {
        throw new BadRequestException(
          target?.blockedReason ||
            `All ${MAX_UPDATES_PER_INITIAL} updates for this project have already been ordered.`,
        );
      }
      if (!organization) organization = `${target.name} - Subsequent Report ${updateNumber}`;
    }

    let order: Order;
    if (existing) {
      await existing.update({
        packageName: selected.name,
        amountDue: selected.amount,
        amountPaid: 0,
        status: 'pending' as OrderStatus,
        customerName: name,
        customerEmail: email,
        organization: organization ?? existing.organization,
        customerUserId,
        provider,
        stripePaymentIntentId: null,
        updateNumber: existing.updateNumber ?? updateNumber,
      });
      order = existing;
      await this.resetInstallments(order);
    } else {
      order = await this.orderModel.create({
        orderNumber: await this.nextOrderNumber(),
        packageType: dto.packageType,
        packageName: selected.name,
        amountDue: selected.amount,
        amountPaid: 0,
        status: 'pending' as OrderStatus,
        customerName: name,
        customerEmail: email,
        organization,
        customerUserId,
        provider,
        parentProjectId,
        updateNumber,
      } as any);
      await this.ensureInstallments(order);
    }

    // No email here: an invoice is sent each time an admin records an installment as paid.
    const fresh = await this.orderModel.findByPk(order.id, { include: this.orderIncludes() });
    const formatted = this.formatOrder(fresh || order);
    return {
      ...formatted,
      message: 'Your order request was sent successfully. Our team will review it shortly.',
    };
  }

  async findOneForUser(id: string, user: AuthUser) {
    const order = await this.orderModel.findByPk(id, {
      include: this.orderIncludes(),
    });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    this.assertOwner(order, user);
    const [formatted] = await this.formatOrdersWithCustomerProjects([order], {
      forCustomer: !this.isStaff(user),
    });
    return formatted;
  }

  async getCustomerProjectAllowance(opts: { customerUserId?: string | null; customerEmail?: string | null; }) {
    if (opts.customerUserId) {
      return this.projectsService.getCustomerAllowance(
        opts.customerUserId,
        opts.customerEmail || undefined,
      );
    }
    if (!opts.customerEmail) {
      return { maxProjects: 0, usedProjects: 0, remaining: 0, paidPackages: [] as any[] };
    }

    const paidOrders = await this.orderModel.findAll({
      where: { [Op.and]: [ENTITLED_ORDER_WHERE, { customerEmail: String(opts.customerEmail).toLowerCase() }] },
      order: [['paidAt', 'ASC']],
    });
    const maxProjects = paidOrders.reduce((sum, o) => sum + projectSlotsForOrder(o), 0);
    const orderIds = paidOrders.map((o) => o.id);
    const usedProjects = orderIds.length > 0 ? await this.projectModel.count({ where: { orderId: { [Op.in]: orderIds }, deleted: { [Op.ne]: true } }, }) : 0;
    const paidPackages = [];
    for (const o of paidOrders) {
      const slots = projectSlotsForOrder(o);
      const usedSlots = await this.projectsService.countForOrder(o.id);
      paidPackages.push({
        orderId: o.id,
        orderNumber: o.orderNumber,
        packageType: o.packageType,
        packageName: o.packageName,
        slots,
        usedSlots,
        remainingSlots: Math.max(0, slots - usedSlots),
        paidAt: o.paidAt,
        amountPaid: Number(o.amountPaid),
      });
    }
    return {
      maxProjects,
      usedProjects,
      remaining: Math.max(0, maxProjects - usedProjects),
      paidPackages,
    };
  }

  async findForCustomer(opts: { customerUserId?: string; customerEmail?: string }) {
    const where: any = {};
    if (opts.customerUserId && opts.customerEmail) {
      where[Op.or] = [
        { customerUserId: opts.customerUserId },
        { customerEmail: String(opts.customerEmail).toLowerCase() },
      ];
    } else if (opts.customerUserId) {
      where.customerUserId = opts.customerUserId;
    } else if (opts.customerEmail) {
      where.customerEmail = String(opts.customerEmail).toLowerCase();
    } else {
      return [];
    }
    const orders = await this.orderModel.findAll({
      where,
      include: this.orderIncludes(),
      order: [['createdAt', 'DESC']],
    });
    return this.formatOrdersWithCustomerProjects(orders, { forCustomer: true });
  }

  async findAll(options?: { status?: string; search?: string; page?: number; limit?: number; }) {
    const where: any = {};
    const allowedStatuses = new Set(['pending', 'paid', 'failed', 'refunded']);
    const statusFilter =
      options?.status && options.status !== 'all' && allowedStatuses.has(options.status)
        ? options.status
        : null;
    if (options?.search?.trim()) {
      const s = `%${options.search.trim()}%`;
      where[Op.or] = [
        { orderNumber: { [Op.iLike]: s } },
        { customerName: { [Op.iLike]: s } },
        { customerEmail: { [Op.iLike]: s } },
        { organization: { [Op.iLike]: s } },
        { packageName: { [Op.iLike]: s } },
      ];
    }

    const pageNum = Math.max(1, Number(options?.page) || 1);
    const limitNum = Math.max(1, Number(options?.limit) || 5);
    const offset = (pageNum - 1) * limitNum;

    const matched = await this.orderModel.findAll({
      where,
      include: this.orderIncludes(),
      order: [['createdAt', 'DESC']],
    });
    const familyOrders = await this.withFamilySiblings(matched);
    const formatted = await this.formatOrdersWithCustomerProjects(familyOrders);
    const matchedIds = new Set(matched.map((o) => o.id));
    let families = this.groupOrderFamilies(formatted, matchedIds);
    if (statusFilter) {
      families = families.filter((f) => String(f.status) === statusFilter);
    }
    families.sort((a, b) => {
      const ta = new Date(a.createdAt || 0).getTime();
      const tb = new Date(b.createdAt || 0).getTime();
      return tb - ta;
    });
    const page = families.slice(offset, offset + limitNum);
    await this.attachPreviousCycles(page);
    const summary = await this.buildOrdersSummary(options?.search);

    return {
      data: page,
      total: families.length,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(families.length / limitNum) || 1,
      summary,
    };
  }

  /** Pull the rest of a parent/update family so a search hit still groups with its invoices. */
  private async withFamilySiblings(matched: Order[]): Promise<Order[]> {
    if (matched.length === 0) return [];
    const parentIds = new Set<string>();
    for (const o of matched) {
      if (o.parentProjectId) parentIds.add(o.parentProjectId);
    }
    const linked = await this.projectModel.findAll({
      where: { orderId: { [Op.in]: matched.map((o) => o.id) }, deleted: { [Op.ne]: true } },
      attributes: ['id', 'orderId'],
    });
    for (const p of linked) parentIds.add(p.id);
    if (parentIds.size === 0) return matched;

    const parents = await this.projectModel.findAll({
      where: { id: { [Op.in]: [...parentIds] }, deleted: { [Op.ne]: true } },
      attributes: ['id', 'orderId'],
    });
    const initialOrderIds = parents.map((p) => p.orderId).filter(Boolean) as string[];
    const or: any[] = [{ parentProjectId: { [Op.in]: [...parentIds] } }];
    if (initialOrderIds.length > 0) or.push({ id: { [Op.in]: initialOrderIds } });
    const siblings = await this.orderModel.findAll({
      where: { [Op.or]: or },
      include: this.orderIncludes(),
    });
    const byId = new Map<string, Order>();
    for (const o of [...matched, ...siblings]) byId.set(o.id, o);
    return [...byId.values()];
  }

  /**
   * One row per parent project once an update invoice exists.
   * Update orders that already created their own project stay separate.
   * A single invoice is returned unchanged.
   */
  private groupOrderFamilies(orders: any[], matchedIds: Set<string>): any[] {
    const groups = new Map<string, any[]>();
    for (const order of orders) {
      const ownProjects = order.customerProjects || [];
      let key: string;
      if (order.parentProjectId && ownProjects.length === 0) key = `project:${order.parentProjectId}`;
      else if (!order.parentProjectId && ownProjects.length > 0) key = `project:${ownProjects[0].id}`;
      else key = `order:${order.id}`;
      const list = groups.get(key) || [];
      list.push(order);
      groups.set(key, list);
    }

    const families: any[] = [];
    for (const [key, members] of groups) {
      if (!members.some((m) => matchedIds.has(m.id))) continue;
      if (members.length < 2 || !key.startsWith('project:')) {
        for (const member of members) {
          if (matchedIds.has(member.id)) families.push(member);
        }
        continue;
      }
      const sorted = [...members].sort((a, b) => {
        const ua = a.updateNumber || 0;
        const ub = b.updateNumber || 0;
        if (ua !== ub) return ua - ub;
        return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
      });
      const unpaid = [...sorted].reverse().find((m) => {
        const status = String(m.status || '');
        return (status === 'pending' || status === 'failed') && Number(m.amountPaid || 0) < Number(m.amountDue || 0);
      });
      const paidUpdates = sorted.filter((m) => m.updateNumber && Number(m.amountPaid || 0) > 0);
      const active = unpaid || paidUpdates[paidUpdates.length - 1] || sorted[sorted.length - 1];
      const entitled = active.status === 'paid' || Number(active.amountPaid || 0) > 0;
      const initial = sorted.find((m) => !m.updateNumber) || sorted[0];
      const parentProject = (initial.customerProjects || [])[0] || null;
      const timelineStep = entitled
        ? timelineStepFromProjectStatus(parentProject?.status, true)
        : 1;
      const amountDue = sorted.reduce((sum, m) => sum + Number(m.amountDue || 0), 0);
      const amountPaid = sorted.reduce((sum, m) => sum + Number(m.amountPaid || 0), 0);
      const parentName = parentProject?.name || active.projectName;
      const cycleName = active.updateNumber
        ? `${parentName} · Subsequent Report ${active.updateNumber}`
        : parentName;
      families.push({
        ...active,
        amountDue,
        amountPaid,
        timelineStep,
        projectName: parentName,
        organization: parentName || active.organization,
        packageName: `${sorted.length} invoices`,
        packageSlots: MAX_UPDATES_PER_INITIAL,
        projectsUsed: sorted.filter((m) => m.updateNumber).length,
        customerProjects: parentProject
          ? [{ ...parentProject, name: cycleName, timelineStep, status: entitled ? parentProject.status : parentProject.status }]
          : [],
        familyInvoices: sorted.map((m) => ({
          id: m.id,
          orderNumber: m.orderNumber,
          invoiceLabel: m.updateNumber ? `Subsequent Report ${m.updateNumber}` : 'Initial report',
          packageName: m.packageName,
          packageType: m.packageType,
          amountDue: Number(m.amountDue || 0),
          amountPaid: Number(m.amountPaid || 0),
          status: m.status,
          createdAt: m.createdAt,
          paidAt: m.paidAt,
          updateNumber: m.updateNumber ?? null,
          installments: m.installments || [],
          paymentAttempts: m.paymentAttempts || [],
          reminderSentCount: m.reminderSentCount || 0,
          customerName: m.customerName,
          customerEmail: m.customerEmail,
          organization: m.organization,
        })),
      });
    }
    return families;
  }

  /** Earlier reports on a grouped family, for the orders child table. */
  private async attachPreviousCycles(families: any[]) {
    const projectIds = families
      .map((family) => family.customerProjects?.[0]?.id)
      .filter(Boolean);
    if (projectIds.length === 0) return;
    const byProject = await this.projectCyclesService.previousByProject(projectIds);
    for (const family of families) {
      const project = family.customerProjects?.[0];
      if (!project?.id) {
        family.previousCycles = [];
        continue;
      }
      const parentName = String(family.projectName || project.name || 'Project').replace(
        / · (?:Update|Subsequent Report) \d+$/,
        '',
      );
      const headerIsUnopenedUpdate =
        (String(family.status || '') === 'pending' || String(family.status || '') === 'failed') &&
        Number(family.updateNumber || 0) > 0;
      const cycles = (byProject.get(project.id) || []).filter((cycle) => {
        if (cycle.frozen) return true;
        return headerIsUnopenedUpdate && cycle.sequence < Number(family.updateNumber || 0);
      });
      family.previousCycles = cycles.map((cycle) => {
        const stillLive = !cycle.frozen;
        return {
          id: cycle.id,
          projectId: project.id,
          sequence: cycle.sequence,
          label: cycle.label,
          name: `${parentName} · ${cycle.label}`,
          status: cycle.status,
          frozen: cycle.frozen,
          timelineStep: cycle.timelineStep,
          county: project.county,
          state: project.state,
          year: project.year,
          orderId: cycle.orderId,
          hasCertifiedReport: stillLive
            ? Boolean(String(project.certifiedReportUrl || '').trim())
            : cycle.hasCertifiedReport,
          certifiedReportFileName: stillLive
            ? project.certifiedReportFileName || null
            : cycle.certifiedReportFileName,
          certifiedReportUploadedAt: stillLive
            ? project.certifiedReportUploadedAt || null
            : cycle.certifiedReportUploadedAt,
          ingestionCompletedAt: stillLive
            ? project.ingestionCompletedAt || null
            : cycle.ingestionCompletedAt,
          scoreCalculatedAt: stillLive
            ? project.scoreCalculatedAt || null
            : cycle.scoreCalculatedAt,
        };
      });
    }
  }

  private async buildOrdersSummary(search?: string) {
    const where: any = {};
    if (search?.trim()) {
      const s = `%${search.trim()}%`;
      where[Op.or] = [
        { orderNumber: { [Op.iLike]: s } },
        { customerName: { [Op.iLike]: s } },
        { customerEmail: { [Op.iLike]: s } },
        { organization: { [Op.iLike]: s } },
        { packageName: { [Op.iLike]: s } },
      ];
    }

    const orders = await this.orderModel.findAll({
      where,
      attributes: ['status', 'amountDue', 'amountPaid'],
    });

    let totalCollected = 0;
    let totalRemaining = 0;
    let contractValue = 0;
    const counts = { pending: 0, paid: 0, failed: 0, refunded: 0 };

    for (const o of orders) {
      const due = Number(o.amountDue || 0);
      const paidAmt = Number(o.amountPaid || 0);
      contractValue += due;
      totalCollected += paidAmt;
      totalRemaining += Math.max(0, due - paidAmt);
      const st = String(o.status || 'pending') as keyof typeof counts;
      if (st in counts) counts[st] += 1;
    }

    return {
      totalCount: orders.length,
      pendingCount: counts.pending,
      paidCount: counts.paid,
      failedCount: counts.failed,
      refundedCount: counts.refunded,
      totalCollected,
      totalRemaining,
      contractValue,
    };
  }

  async findOne(id: string) {
    const order = await this.orderModel.findByPk(id, {
      include: this.orderIncludes(),
    });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    const [formatted] = await this.formatOrdersWithCustomerProjects([order]);
    return formatted;
  }

  /** Attach projects that belong to each order via Projects.orderId. */
  private async formatOrdersWithCustomerProjects(
    orders: Order[],
    opts: { forCustomer?: boolean } = {},
  ) {
    if (orders.length === 0) return [];

    const orderIds = orders.map((o) => o.id);
    const projects = await this.projectModel.findAll({
      where: {
        deleted: { [Op.ne]: true },
        orderId: { [Op.in]: orderIds },
      },
      attributes: [
        'id',
        'name',
        'status',
        'year',
        'county',
        'state',
        'customerUserId',
        'clientEmail',
        'clientName',
        'orderId',
        'initialReportUrl',
        'initialReportFileName',
        'initialReportGeneratedAt',
        'certifiedReportUrl',
        'certifiedReportFileName',
        'certifiedReportUploadedAt',
        'createdAt',
        'updatedAt',
      ],
      order: [['createdAt', 'ASC']],
    });

    const submittedAtByProject = new Map<string, Date | null>();
    const projectIds = projects.map((p) => p.id);
    if (projectIds.length > 0) {
      const rows = await this.projectModel.sequelize.query<{ projectId: string; submittedAt: Date | null }>(
        `SELECT "projectId", "submittedAt" FROM "QuestionnaireSubmissions" WHERE "projectId" IN (:projectIds)`,
        { replacements: { projectIds }, type: QueryTypes.SELECT },
      );
      for (const row of rows) submittedAtByProject.set(row.projectId, row.submittedAt);
    }
    const ingestionAtByProject = new Map<string, Date | null>();
    const scoreAtByProject = new Map<string, Date | null>();
    if (projectIds.length > 0) {
      const syncRows = await this.projectModel.sequelize.query<{ projectId: string; syncedAt: Date | null }>(
        `SELECT "projectId", MAX("updatedAt") AS "syncedAt" FROM "ExternalDataStaging" WHERE "projectId" IN (:projectIds) GROUP BY "projectId"`,
        { replacements: { projectIds }, type: QueryTypes.SELECT },
      );
      for (const row of syncRows) ingestionAtByProject.set(row.projectId, row.syncedAt);
      const scoreRows = await this.projectModel.sequelize.query<{ projectId: string; scoreCalculatedAt: Date | null }>(
        `SELECT "projectId", "updatedAt" AS "scoreCalculatedAt" FROM "ScorecardRollups" WHERE "projectId" IN (:projectIds)`,
        { replacements: { projectIds }, type: QueryTypes.SELECT },
      );
      for (const row of scoreRows) scoreAtByProject.set(row.projectId, row.scoreCalculatedAt);
    }

    const byOrderId = new Map<string, typeof projects>();
    for (const p of projects) {
      if (!p.orderId) continue;
      const list = byOrderId.get(p.orderId) || [];
      list.push(p);
      byOrderId.set(p.orderId, list);
    }

    return orders.map((order) => {
      const linked = byOrderId.get(order.id) || [];
      const base = this.formatOrder(order, linked);
      const packageSlots = projectSlotsForOrder(order);
      // Access is granted from the first recorded installment, not only when fully paid.
      const paid = orderIsEntitled(order);
      const holdReports = orderHoldsReports(order);
      const hideReportFiles = holdReports && Boolean(opts.forCustomer);

      const customerProjects = linked.map((p, idx) => {
        const timelineStep = timelineStepFromProjectStatus(p.status, paid);
        return {
          id: p.id,
          name: p.name,
          status: p.status,
          year: p.year,
          county: p.county,
          state: p.state,
          clientName: p.clientName,
          orderId: p.orderId || order.id,
          timelineStep,
          reportsLocked: holdReports,
          // The initial PDF is internal: never sent to customers.
          initialReportUrl: opts.forCustomer ? null : p.initialReportUrl,
          initialReportFileName: opts.forCustomer ? null : p.initialReportFileName,
          initialReportGeneratedAt: p.initialReportGeneratedAt,
          certifiedReportUrl: hideReportFiles ? null : p.certifiedReportUrl,
          certifiedReportFileName: hideReportFiles ? null : p.certifiedReportFileName,
          certifiedReportUploadedAt: p.certifiedReportUploadedAt,
          intakeSubmittedAt: submittedAtByProject.get(p.id) || null,
          ingestionCompletedAt: ingestionAtByProject.get(p.id) || null,
          scoreCalculatedAt: scoreAtByProject.get(p.id) || null,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
          isPrimary: idx === 0,
        };
      });

      const timelineStep = customerProjects.length > 0 ? Math.max(...customerProjects.map((p) => p.timelineStep)) : paid ? 2 : 1;
      const first = customerProjects[0];

      return {
        ...base,
        packageSlots,
        projectsUsed: customerProjects.length,
        customerProjects,
        timelineStep,
        projectName: first?.name || order.packageName,
        countyOrState: [first?.county, first?.state].filter(Boolean).join(', ') || null,
        year: first?.year || null,
      };
    });
  }


  async backfillProjectOrderLinks(): Promise<{ linkedFromSlots: number }> {
    let linkedFromSlots = 0;
    const paidOrders = await this.orderModel.findAll({
      where: { status: 'paid' },
      order: [
        ['paidAt', 'ASC'],
        ['createdAt', 'ASC'],
      ],
    });

    for (const order of paidOrders) {
      if (order.parentProjectId) continue; // update orders never adopt unlinked projects
      const slots = projectSlotsForOrder(order);
      if (slots <= 0) continue;
      let used = await this.projectsService.countForOrder(order.id);
      if (used >= slots) continue;

      const unlinkedWhere: any = {
        orderId: null,
        deleted: { [Op.ne]: true },
      };
      if (order.customerUserId && order.customerEmail) {
        unlinkedWhere[Op.or] = [
          { customerUserId: order.customerUserId },
          { clientEmail: String(order.customerEmail).toLowerCase() },
        ];
      } else if (order.customerUserId) {
        unlinkedWhere.customerUserId = order.customerUserId;
      } else if (order.customerEmail) {
        unlinkedWhere.clientEmail = String(order.customerEmail).toLowerCase();
      } else {
        continue;
      }

      const open = slots - used;
      const candidates = await this.projectModel.findAll({
        where: unlinkedWhere,
        order: [['createdAt', 'ASC']],
        limit: open,
      });

      for (const project of candidates) {
        await project.update({ orderId: order.id });
        linkedFromSlots += 1;
        used += 1;
      }
    }

    this.logger.log(`Project↔Order backfill: slot-fill=${linkedFromSlots}`);
    return { linkedFromSlots };
  }

  /**
   * Record the next unpaid installment of an order as paid (offline invoice / mail check).
   * - First installment: grants access and creates the client's project. The order stays 'pending'
   *   while installments remain (there is no "partially paid" status).
   * - Last installment: the order becomes 'paid' and any held reports are released to the customer.
   * Every recorded installment emails its own paid invoice.
   */
  async finalizePaidOrder(
    orderId: string,
    meta: { provider: string; method: string; reference: string; cardLast4?: string | null },
    options?: { sendInvoice?: boolean },
  ) {
    const order = await this.orderModel.findByPk(orderId, {
      include: this.orderIncludes(),
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    if (order.status === 'paid') {
      const existingProject = await this.projectModel.findOne({
        where: { orderId: order.id, deleted: { [Op.ne]: true } },
        order: [['createdAt', 'ASC']],
      });
      return {
        order: await this.findOne(order.id),
        project: existingProject ? await this.projectsService.findOne(existingProject.id) : null,
        paymentAttempt: null,
        message: 'Order already paid.',
      };
    }

    if (order.status === 'refunded') {
      throw new BadRequestException('Order was refunded and cannot be charged again.');
    }

    const installments = await this.ensureInstallments(order);
    const next = installments.find((i) => i.status === 'pending');
    if (!next) {
      throw new BadRequestException('All installments on this order are already recorded.');
    }
    const installmentCount = installments.length;
    const isFirstPayment = !installments.some((i) => i.status === 'paid');

    if (order.parentProjectId && isFirstPayment) {
      const existingCycle = await this.projectCyclesService.findByOrderId(order.id);
      if (!existingCycle) {
        await this.projectCyclesService.assertCanOpenUpdate(order.parentProjectId);
      }
    }

    const reference =
      installmentCount > 1 ? `${meta.reference}-I${next.sequence}` : meta.reference;
    let attempt = await this.attemptModel.findOne({
      where: { orderId: order.id, status: 'succeeded', reference },
    });
    if (!attempt) {
      attempt = await this.attemptModel.create({
        orderId: order.id,
        amount: next.amount,
        status: 'succeeded',
        provider: meta.provider,
        method: meta.method,
        cardLast4: meta.cardLast4 || null,
        reference,
      } as any);
    }

    const paidAt = new Date();
    await next.update({ status: 'paid', paidAt, paymentAttemptId: attempt.id });

    const paidTotal = installments
      .filter((i) => i.status === 'paid')
      .reduce((sum, i) => sum + Number(i.amount), 0);
    const remainingInstallments = installments.filter((i) => i.status === 'pending');
    const isFinal = remainingInstallments.length === 0;
    const remainingAmount = Math.max(0, Number(order.amountDue) - paidTotal);

    await order.update({
      status: (isFinal ? 'paid' : 'pending') as OrderStatus,
      amountPaid: paidTotal,
      paidAt: isFinal ? paidAt : order.paidAt,
      provider: meta.provider,
    });

    let ownerUserId = order.customerUserId || null;
    if (isFirstPayment) {
      try {
        const entitled = await this.usersService.activateSubscriptionByEmail(
          order.customerEmail,
          order.packageType,
          order.customerUserId,
        );
        if (entitled) {
          ownerUserId = entitled.id;
          if (!order.customerUserId) {
            await order.update({ customerUserId: entitled.id });
          }
        }
      } catch (err: unknown) {
        this.logger.warn(`Subscription entitlement soft-failed for ${order.customerEmail}: ${getErrorMessage(err)}`);
      }
    }

    let project: any = null;
    let projectSkippedReason: string | null = null;
    let openedUpdateCycle = false;
    try {
      if (order.parentProjectId) {
        if (isFirstPayment) {
          await this.projectCyclesService.openUpdateCycle(order.parentProjectId, order.id);
          openedUpdateCycle = true;
        }
        project = await this.projectsService.findOne(order.parentProjectId);
      }
      const slots = projectSlotsForOrder(order);
      const usedOnOrder = await this.projectsService.countForOrder(order.id);
      if (!order.parentProjectId && usedOnOrder === 0 && slots > 0) {
        const seedName = order.organization?.trim()
          ? order.organization.trim()
          : `${order.packageName} - ${order.customerName}`;
        let seedJurisdiction: 'CITY' | 'COUNTY' = 'COUNTY';
        if (ownerUserId) {
          try {
            const owner = await this.usersService.findById(ownerUserId);
            if (String(owner?.jurisdictionType || '').toUpperCase() === 'CITY') {
              seedJurisdiction = 'CITY';
            } else if (String(owner?.leadRole || '').toLowerCase() === 'city') {
              seedJurisdiction = 'CITY';
            }
          } catch {
            /* soft — default COUNTY */
          }
        }

        // Update orders reuse the initial project's location.
        let geo: Record<string, any> = {};
        if (order.parentProjectId) {
          const parent = await this.projectModel.findByPk(order.parentProjectId);
          if (parent) {
            seedJurisdiction =
              String(parent.jurisdictionType || '').toUpperCase() === 'CITY' ? 'CITY' : 'COUNTY';
            if (parent.locationConfirmed) {
              geo = {
                state: parent.state,
                county: parent.county,
                city: parent.city || undefined,
                stateFips: parent.stateFips,
                countyFips: parent.countyFips,
                placeFips: parent.placeFips || undefined,
              };
            }
          }
        }

        project = await this.projectsService.create({
          name: seedName,
          clientName: order.customerName,
          year: new Date().getFullYear(),
          customerUserId: ownerUserId || undefined,
          clientEmail: order.customerEmail,
          packageType: order.packageName,
          orderId: order.id,
          jurisdictionType: seedJurisdiction,
          locationConfirmed: Object.keys(geo).length > 0,
          ...geo,
        } as any);

        await this.projectsService.update(project.id, {
          packageType: order.packageName,
          clientEmail: order.customerEmail,
          customerUserId: ownerUserId || undefined,
          orderId: order.id,
          bypassPayments: false,
          status: ProjectStatus.INTAKE_PENDING,
        } as any);

        project = await this.projectsService.findOne(project.id);
      } else if (!order.parentProjectId && isFirstPayment && usedOnOrder >= slots && slots > 0) {
        projectSkippedReason = `Project slot limit reached for ${order.orderNumber} (${usedOnOrder}/${slots}). Payment recorded.`;
        this.logger.warn(projectSkippedReason);
      } else if (!order.parentProjectId && usedOnOrder > 0) {
        const existing = await this.projectModel.findOne({
          where: { orderId: order.id, deleted: { [Op.ne]: true } },
          order: [['createdAt', 'ASC']],
        });
        if (existing) {
          project = await this.projectsService.findOne(existing.id);
        }
      }
    } catch (err: unknown) {
      this.logger.error(`Failed to create project after payment for order ${order.id}: ${getErrorMessage(err)}`);
    }

    const sendInvoice = options?.sendInvoice !== false;
    if (sendInvoice) {
      this.sendOrderConfirmedEmail(order, attempt, next, {
        installmentCount,
        isFinal,
        isFirstPayment,
        remainingAmount,
      }).catch((err: unknown) => {
        this.logger.warn(`Order confirmation email soft-failed for ${order.customerEmail}: ${getErrorMessage(err)}`);
      });
    }

    // Final installment after earlier ones: the held report(s) can now go to the customer.
    if (isFinal && !isFirstPayment) {
      this.releaseHeldReports(order).catch((err: unknown) => {
        this.logger.warn(`Report release soft-failed for order ${order.orderNumber}: ${getErrorMessage(err)}`);
      });
    }

    const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    const invoiceNote = sendInvoice ? 'Invoice emailed' : 'Invoice was not emailed';
    let message: string;
    if (projectSkippedReason) {
      message = projectSkippedReason;
    } else if (openedUpdateCycle) {
      message = `Payment recorded. ${invoiceNote} and the update questionnaire is open on the existing project.`;
    } else if (order.parentProjectId && isFirstPayment) {
      message = 'Payment recorded, but the update questionnaire could not be opened. The previous report must be Released.';
    } else if (installmentCount === 1) {
      message = `Payment recorded. ${invoiceNote} and project created.`;
    } else if (isFinal) {
      message = 'Final installment recorded. Order paid in full and the final report is released to the client.';
    } else {
      message = `${this.installmentLabel(next.sequence, installmentCount)} recorded (${money(Number(next.amount))}). ${invoiceNote} and project created. ${money(remainingAmount)} remains due on report delivery.`;
    }

    return {
      order: await this.findOne(order.id),
      project,
      paymentAttempt: attempt.toJSON(),
      message,
    };
  }

  /** After the final installment: email any already-published report(s) that were held back. */
  private async releaseHeldReports(order: Order) {
    const projects = await this.projectModel.findAll({
      where: {
        orderId: order.id,
        deleted: { [Op.ne]: true },
        status: ProjectStatus.PUBLISHED,
      },
    });
    // Customers only receive the final (detailed) report; the initial PDF is internal.
    for (const p of projects) {
      if (String(p.certifiedReportUrl || '').trim()) {
        await this.sendCertifiedReportEmail(p.id, { orderId: order.id, reportKind: 'detailed' });
      }
    }
  }

  /** Super admin only: record the next installment (offline invoice / mail check) as paid. Emails that installment's paid invoice. */
  async markPaid(orderId: string, user: AuthUser, sendInvoice = true) {
    if (user?.role !== 'super_admin') {
      throw new ForbiddenException('Only a super admin can mark an invoice order as paid.');
    }

    const order = await this.orderModel.findByPk(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    if (order.status === 'paid') {
      throw new BadRequestException('Order is already paid in full.');
    }
    if (order.status === 'refunded') {
      throw new BadRequestException('Order was refunded and cannot be marked paid.');
    }
    if (!['pending', 'failed'].includes(order.status)) {
      throw new BadRequestException(`Order cannot be marked paid (status: ${order.status}).`);
    }

    // Offline-only product: each installment is settled manually as invoice / mail check.
    return this.finalizePaidOrder(
      orderId,
      {
        provider: 'invoice',
        method: 'Invoice / mail check',
        reference: `MANUAL-${order.orderNumber}`,
      },
      { sendInvoice },
    );
  }

  async refund(orderId: string) {
    const order = await this.orderModel.findByPk(orderId, {
      include: this.orderIncludes(),
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    const hasPayment = Number(order.amountPaid || 0) > 0;
    if (order.status !== 'paid' && !(order.status === 'pending' && hasPayment)) {
      throw new BadRequestException('Only orders with a recorded payment can be refunded.');
    }

    const reference = `REFUND-${Date.now().toString(36).toUpperCase()}`;
    await this.attemptModel.create({
      orderId: order.id,
      amount: order.amountPaid,
      status: 'refunded',
      provider: order.provider || 'invoice',
      method: 'Full refund',
      reference,
    } as any);

    await this.installmentModel.update(
      { status: 'refunded' },
      { where: { orderId: order.id, status: 'paid' } },
    );

    await order.update({
      status: 'refunded' as OrderStatus,
      amountPaid: 0,
      refundedAt: new Date(),
    });

    const otherPaid = await this.orderModel.count({
      where: {
        customerEmail: order.customerEmail,
        [Op.and]: [ENTITLED_ORDER_WHERE],
        id: { [Op.ne]: order.id },
      },
    });
    try {
      await this.usersService.syncSubscriptionAfterRefund(order.customerEmail, otherPaid > 0);
    } catch (err: unknown) {
      this.logger.warn(`Subscription cancel sync soft-failed for ${order.customerEmail}: ${getErrorMessage(err)}`);
    }

    return this.findOne(order.id);
  }

  /** Flattened ledger for Payments module (paginated). */
  async listPaymentLedger(options?: {
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
    /** all | installment_1 | installment_2 | subsequent */
    paymentType?: string;
    /** YYYY-MM-DD, inclusive: filters on when the payment was recorded */
    dateFrom?: string;
    dateTo?: string;
  }) {
    const where: any = {};
    const statusKey = String(options?.status || 'all').toLowerCase();
    // FE filter keys map to PaymentAttempt.status
    if (statusKey === 'paid') where.status = 'succeeded';
    else if (statusKey === 'failed' || statusKey === 'issue') where.status = 'failed';
    else if (statusKey === 'refunded') where.status = 'refunded';
    else if (statusKey !== 'all') {
      // Unknown / legacy keys (partial, hold) → empty result set
      where.status = '__none__';
    }

    const orderWhere: any = {};
    if (options?.search?.trim()) {
      const s = `%${options.search.trim()}%`;
      orderWhere[Op.or] = [
        { orderNumber: { [Op.iLike]: s } },
        { customerName: { [Op.iLike]: s } },
        { customerEmail: { [Op.iLike]: s } },
        { packageName: { [Op.iLike]: s } },
      ];
    }

    // Payment type: 1st / 2nd installment of a Scorecard Only order, or a Subsequent Report (update) payment.
    const paymentType = String(options?.paymentType || 'all').toLowerCase();
    if (paymentType === 'subsequent') {
      orderWhere.packageType = 'subscription';
    } else if (paymentType === 'installment_1' || paymentType === 'installment_2') {
      const sequence = paymentType === 'installment_1' ? 1 : 2;
      const subscriptionOrders = await this.orderModel.findAll({
        where: { packageType: 'subscription' },
        attributes: ['id'],
      });
      const subscriptionIds = subscriptionOrders.map((o) => o.id);
      const instWhere: any = { sequence, paymentAttemptId: { [Op.ne]: null } };
      if (subscriptionIds.length) instWhere.orderId = { [Op.notIn]: subscriptionIds };
      const instRows = await this.installmentModel.findAll({ where: instWhere, attributes: ['paymentAttemptId'] });
      where.id = { [Op.in]: instRows.map((r) => r.paymentAttemptId as string) };
    }

    // Recorded-date range (inclusive, by calendar day).
    const isDay = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
    if (isDay(options?.dateFrom) || isDay(options?.dateTo)) {
      const range: any = {};
      if (isDay(options?.dateFrom)) range[Op.gte] = new Date(`${options!.dateFrom}T00:00:00`);
      if (isDay(options?.dateTo)) range[Op.lte] = new Date(`${options!.dateTo}T23:59:59.999`);
      where.createdAt = range;
    }

    const pageNum = Math.max(1, Number(options?.page) || 1);
    const limitNum = Math.max(1, Number(options?.limit) || 10);
    const offset = (pageNum - 1) * limitNum;

    // Reflect.ownKeys (not Object.keys) so the Op.or search condition counts as a filter too.
    const hasOrderFilter = Reflect.ownKeys(orderWhere).length > 0;
    const { rows, count } = await this.attemptModel.findAndCountAll({
      where,
      include: [
        {
          model: Order,
          as: 'order',
          required: hasOrderFilter,
          where: hasOrderFilter ? orderWhere : undefined,
        },
      ],
      order: [['createdAt', 'DESC']],
      limit: limitNum,
      offset,
      distinct: true,
    });

    // Installment label per payment (e.g. "Installment 1 of 2"), so each ledger row maps to its invoice.
    const attemptIds = rows.map((a) => a.id);
    const instRows = attemptIds.length
      ? await this.installmentModel.findAll({ where: { paymentAttemptId: { [Op.in]: attemptIds } } })
      : [];
    const orderIdsForRows = Array.from(new Set(rows.map((a) => a.orderId)));
    const countsRows = orderIdsForRows.length
      ? await this.installmentModel.findAll({
          where: { orderId: { [Op.in]: orderIdsForRows } },
          attributes: ['orderId'],
        })
      : [];
    const countByOrder = new Map<string, number>();
    for (const r of countsRows) countByOrder.set(r.orderId, (countByOrder.get(r.orderId) || 0) + 1);
    const labelByAttempt = new Map<string, string>();
    for (const i of instRows) {
      const total = countByOrder.get(i.orderId) || 1;
      if (total > 1 && i.paymentAttemptId) {
        labelByAttempt.set(i.paymentAttemptId, this.installmentLabel(i.sequence, total));
      }
    }

    const data = rows.map((a) => {
      const order = (a as any).order as Order | undefined;
      const installmentLabel = labelByAttempt.get(a.id) || null;
      return {
        id: a.id,
        orderId: a.orderId,
        orderNumber: order?.orderNumber,
        customerName: order?.customerName,
        customerEmail: order?.customerEmail,
        projectName: order?.packageName,
        installmentLabel,
        paymentType: installmentLabel ? `${order?.packageName} - ${installmentLabel}` : order?.packageName,
        paidAmount: Number(a.amount),
        totalAmount: Number(order?.amountDue || a.amount),
        status: this.mapAttemptToLedgerStatus(a.status, order?.status),
        method: a.method,
        reference: a.reference,
        cardLast4: a.cardLast4,
        provider: a.provider,
        date: a.createdAt,
      };
    });

    const summary = await this.buildPaymentLedgerSummary(options?.search);

    return {
      data,
      total: count,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(count / limitNum) || 1,
      summary,
    };
  }

  private async buildPaymentLedgerSummary(search?: string) {
    const orderWhere: any = {};
    if (search?.trim()) {
      const s = `%${search.trim()}%`;
      orderWhere[Op.or] = [
        { orderNumber: { [Op.iLike]: s } },
        { customerName: { [Op.iLike]: s } },
        { customerEmail: { [Op.iLike]: s } },
        { packageName: { [Op.iLike]: s } },
      ];
    }

    const attempts = await this.attemptModel.findAll({
      include: [
        {
          model: Order,
          as: 'order',
          required: Object.keys(orderWhere).length > 0,
          where: Object.keys(orderWhere).length > 0 ? orderWhere : undefined,
          attributes: ['packageName', 'packageType', 'customerEmail'],
        },
      ],
      attributes: ['status', 'amount'],
    });

    let totalCollected = 0;
    let paidCount = 0;
    let failedCount = 0;
    let refundedCount = 0;
    let scorecardOnlyCount = 0;
    let subscriptionCount = 0;
    let combinedCount = 0;
    const paidCustomers = new Set<string>();

    for (const a of attempts) {
      const order = (a as any).order as Order | undefined;
      if (a.status === 'succeeded') {
        paidCount += 1;
        totalCollected += Number(a.amount || 0);
        const email = String(order?.customerEmail || '').trim().toLowerCase();
        if (email) paidCustomers.add(email);
      } else if (a.status === 'failed') {
        failedCount += 1;
      } else if (a.status === 'refunded') {
        refundedCount += 1;
      }
      const pkg = String(order?.packageName || order?.packageType || '').toLowerCase();
      if (pkg.includes('combined')) combinedCount += 1;
      else if (pkg.includes('subscription')) subscriptionCount += 1;
      else if (pkg.includes('scorecard')) scorecardOnlyCount += 1;
    }

    return {
      totalCount: attempts.length,
      paidCount,
      failedCount,
      refundedCount,
      totalCollected,
      scorecardOnlyCount,
      subscriptionCount,
      combinedCount,
      customerCount: paidCustomers.size,
    };
  }

  private mapAttemptToLedgerStatus(attemptStatus: string, orderStatus?: string) {
    if (attemptStatus === 'succeeded') return 'Paid';
    if (attemptStatus === 'refunded') return 'Refunded';
    if (attemptStatus === 'failed') return 'Failed';
    return orderStatus || attemptStatus;
  }

  private formatOrder(order: Order, linkedProjects: Project[] = []) {
    const json = typeof (order as any).toJSON === 'function' ? order.toJSON() : order;
    return {
      ...json,
      amountDue: Number(json.amountDue),
      amountPaid: Number(json.amountPaid),
      reminderSentCount: Number(json.reminderSentCount || 0),
      paymentAttempts: (json.paymentAttempts || []).map((a: any) => ({
        ...a,
        amount: Number(a.amount),
      })),
      installments: this.formatInstallments(order, json, linkedProjects),
    };
  }

  /**
   * Installment schedule for display: amount, due date and status per installment.
   * Orders created before installments existed get a computed schedule while unpaid.
   */
  private formatInstallments(order: Order, json: any, linkedProjects: Project[]) {
    let rows: Array<{
      id: string | null;
      sequence: number;
      amount: number;
      dueEvent: InstallmentDueEvent;
      status: string;
      paidAt: Date | string | null;
      paymentAttemptId: string | null;
    }> = (json.installments || [])
      .map((i: any) => ({
        id: i.id,
        sequence: Number(i.sequence),
        amount: Number(i.amount),
        dueEvent: i.dueEvent,
        status: i.status,
        paidAt: i.paidAt || null,
        paymentAttemptId: i.paymentAttemptId || null,
      }))
      .sort((a: any, b: any) => a.sequence - b.sequence);

    if (rows.length === 0) {
      if (order.status === 'paid' || order.status === 'refunded') return [];
      rows = buildSchedule(order.packageType, Number(json.amountDue)).map((s) => ({
        id: null,
        sequence: s.sequence,
        amount: s.amount,
        dueEvent: s.dueEvent,
        status: 'pending',
        paidAt: null,
        paymentAttemptId: null,
      }));
    }

    // "On delivery" installments fall due once the report is published.
    const published = linkedProjects.filter((p) => p.status === ProjectStatus.PUBLISHED);
    const deliveredAt = published.length
      ? published
          .map((p) => p.certifiedReportUploadedAt || p.initialReportGeneratedAt || p.updatedAt)
          .filter(Boolean)
          .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0] || null
      : null;

    return rows.map((r) => {
      const isDeliveryEvent = r.dueEvent === 'on_delivery';
      const released = !isDeliveryEvent || published.length > 0;
      return {
        ...r,
        label: this.installmentLabel(r.sequence, rows.length),
        dueLabel: isDeliveryEvent ? 'Due on report delivery' : 'Due on order',
        dueDate: isDeliveryEvent ? deliveredAt : json.createdAt,
        isDue: r.status === 'pending' && released,
      };
    });
  }

  /** Staff: soft-nudge payment reminder to order.customerEmail. */
  async sendPaymentReminder(orderId: string) {
    const order = await this.orderModel.findByPk(orderId);
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    const status = String(order.status || '').toLowerCase();
    if (status === 'paid') {
      throw new BadRequestException('This order is already paid in full.');
    }
    if (status === 'refunded') {
      throw new BadRequestException('Cannot send a payment reminder for a refunded order.');
    }

    const to = String(order.customerEmail || '').trim().toLowerCase();
    if (!to) {
      throw new BadRequestException('Order has no client email.');
    }

    const amountDue = Number(order.amountDue || 0);
    const amountPaid = Number(order.amountPaid || 0);
    const remaining = Math.max(0, amountDue - amountPaid);
    if (remaining <= 0) {
      throw new BadRequestException('Nothing remaining due on this order.');
    }

    // Reminders stay manual (no automatic or overdue emails). Name the next installment when there is one.
    const installments = await this.installmentModel.findAll({
      where: { orderId: order.id },
      order: [['sequence', 'ASC']],
    });
    const nextInstallment = installments.find((i) => i.status === 'pending') || null;

    const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

    const frontendBase = getFrontendBaseUrl(this.configService);
    const loginUrl = `${frontendBase}/login`;

    const orderDate = order.createdAt ? new Date(order.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', }) : null;

    const templateData = {
      customerName: order.customerName,
      orderNumber: order.orderNumber,
      packageName: order.packageName,
      amountDueFormatted: money(amountDue),
      amountPaidFormatted: money(amountPaid),
      remainingDueFormatted: money(remaining),
      orderDate,
      loginUrl,
      nextInstallmentLabel:
        nextInstallment && installments.length > 1
          ? this.installmentLabel(nextInstallment.sequence, installments.length)
          : null,
      nextInstallmentFormatted:
        nextInstallment && installments.length > 1 ? money(Number(nextInstallment.amount)) : null,
    };

    const { logoUrl, attachments } = this.resolveEmailLogo();

    await this.emailService.sendEmail({
      to,
      subject: `Payment reminder - ${order.packageName} (${order.orderNumber})`,
      html: buildPaymentReminderTemplate(templateData, logoUrl),
      text: buildPaymentReminderText(templateData),
      attachments,
    });

    const nextCount = Number(order.reminderSentCount || 0) + 1;
    await order.update({ reminderSentCount: nextCount });

    return {
      to,
      reminderSentCount: nextCount,
      remainingDue: remaining,
      message: `Payment reminder emailed to ${to}.`,
    };
  }

 
  async sendCertifiedReportEmail(
    projectId: string,
    opts: {
      isResend?: boolean;
      orderId?: string;
      /** initial = publish PDF; detailed = admin-uploaded certified report (default) */
      reportKind?: 'initial' | 'detailed';
      /** Released report. Its saved detailed PDF is emailed instead of the live project file. */
      cycleId?: string;
    } = {},
  ): Promise<{ sent: boolean; skipped?: boolean; reason?: string; to?: string }> {
    const project = await this.projectModel.findByPk(projectId);
    if (!project || project.deleted) {
      throw new NotFoundException(`Project ${projectId} not found`);
    }

    if (!project.orderId) {
      this.logger.log(
        `Skipping scorecard report email for project ${projectId}: no linked order (admin-only).`,
      );
      return { sent: false, skipped: true, reason: 'no_order' };
    }

    const cycle = opts.cycleId
      ? await this.projectCyclesService.getDetail(projectId, opts.cycleId)
      : null;
    if (cycle && !cycle.readOnly) {
      throw new BadRequestException('Send the active report from the current project.');
    }
    const linkedOrderId = cycle?.orderId || project.orderId;
    if (opts.orderId && String(opts.orderId) !== String(linkedOrderId)) {
      throw new BadRequestException(
        cycle ? 'This report does not belong to this invoice.' : 'Project does not belong to this order.',
      );
    }

    const reportKind: 'initial' | 'detailed' =
      opts.reportKind === 'initial' ? 'initial' : 'detailed';
    const downloadUrl = cycle
      ? String(cycle.certifiedReportUrl || '').trim()
      : reportKind === 'initial'
        ? String(project.initialReportUrl || '').trim()
        : String(project.certifiedReportUrl || '').trim();
    if (!downloadUrl) {
      throw new BadRequestException(
        reportKind === 'initial' && !cycle
          ? 'Initial scorecard PDF is required before sending the delivery email.'
          : 'Prosperity Builder Scorecard® PDF is required before sending the delivery email.',
      );
    }

    const order = await this.orderModel.findByPk(linkedOrderId);
    if (!order) {
      this.logger.warn(`Skipping scorecard report email for project ${projectId}: order ${project.orderId} missing.`);
      return { sent: false, skipped: true, reason: 'order_missing' };
    }

    // Final report is withheld until the last installment is recorded; it is emailed automatically then.
    if (orderHoldsReports(order)) {
      this.logger.log(
        `Holding scorecard report email for project ${projectId}: order ${order.orderNumber} has an unpaid installment.`,
      );
      return { sent: false, skipped: true, reason: 'payment_due' };
    }

    const to = String(order.customerEmail || project.clientEmail || '').trim().toLowerCase();
    if (!to) {
      throw new BadRequestException('No client email on order or project - cannot send report delivery email.');
    }

    const customerName = String(order.customerName || project.clientName || 'Client').trim() || 'Client';
    const defaultDetailedName = prosperityBuilderScorecardReportFileName(project.name);
    const reportFileName = cycle
      ? String(cycle.certifiedReportFileName || '').trim() || defaultDetailedName
      : reportKind === 'initial'
        ? String(project.initialReportFileName || '').trim() || 'Initial-Scorecard-Report.pdf'
        : String(project.certifiedReportFileName || '').trim() || defaultDetailedName;
    const isResend = Boolean(opts.isResend);
    const projectName = cycle ? `${project.name} · ${cycle.label}` : project.name;

    const templateData = {
      customerName,
      orderNumber: order.orderNumber,
      projectName,
      reportFileName,
      downloadUrl,
      isResend,
      reportKind,
    };

    const { logoUrl, attachments } = this.resolveEmailLogo();
    const subject =
      reportKind === 'initial'
        ? isResend
          ? `Updated initial scorecard - ${projectName} (${order.orderNumber})`
          : `Your initial scorecard is ready - ${projectName} (${order.orderNumber})`
        : isResend
          ? `Updated Prosperity Builder Scorecard® - ${projectName} (${order.orderNumber})`
          : `Your Prosperity Builder Scorecard® is ready - ${projectName} (${order.orderNumber})`;

    await this.emailService.sendEmail({
      to,
      subject,
      html: buildScorecardReportDeliveredTemplate(templateData, logoUrl),
      text: buildScorecardReportDeliveredText(templateData),
      attachments,
    });

    return { sent: true, to };
  }

  async sendProjectReportForOrder(orderId: string, projectId: string, cycleId?: string) {
    const project = await this.projectModel.findByPk(projectId);
    if (!project || project.deleted) {
      throw new NotFoundException(`Project ${projectId} not found`);
    }
    if (cycleId) {
      const cycle = await this.projectCyclesService.getDetail(projectId, cycleId);
      if (!String(cycle.certifiedReportUrl || '').trim()) {
        throw new BadRequestException('Upload the final report before emailing the client.');
      }
    } else if (!String(project.certifiedReportUrl || '').trim()) {
      // Only the final (detailed) report is sent to customers.
      throw new BadRequestException('Upload the final report before emailing the client.');
    }
    const result = await this.sendCertifiedReportEmail(projectId, {
      isResend: true,
      orderId,
      reportKind: 'detailed',
      cycleId: cycleId || undefined,
    });
    if (result.skipped) {
      throw new BadRequestException(
        result.reason === 'payment_due'
          ? 'The second installment has not been recorded yet. The report is sent automatically once it is.'
          : 'This project is not linked to a client order, so the report email was not sent.',
      );
    }
    return {
      ...result,
      message: `Scorecard report emailed to ${result.to}.`,
    };
  }

  private formatShortDate(d?: Date | string | null): string {
    return new Date(d || Date.now()).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }

  /** Paid invoice PDF: VAT breakdown, payment details, company block. */
  private async renderPaidInvoicePdf(order: Order, attempt: PaymentAttempt) {
    const installments = await this.installmentModel.findAll({
      where: { orderId: order.id },
      order: [['sequence', 'ASC']],
    });
    const installment = installments.find((i) => i.paymentAttemptId === attempt.id) || null;

    // One invoice per installment. Single-payment orders keep the plain invoice.
    if (installment && installments.length > 1) {
      const orderTotal = installments.reduce((s, i) => s + Number(i.amount), 0);
      const paidToDate = installments
        .filter((i) => i.sequence <= installment.sequence)
        .reduce((s, i) => s + Number(i.amount), 0);
      return buildInvoicePdf({
        orderNumber: order.orderNumber,
        invoiceNumber: `${order.orderNumber}-${installment.sequence}`,
        issueDate: this.formatShortDate(attempt.createdAt || installment.paidAt),
        paidOn: this.formatShortDate(attempt.createdAt || installment.paidAt),
        paymentMethod: attempt.method || null,
        paymentReference: attempt.reference || null,
        customerName: order.customerName,
        customerEmail: order.customerEmail,
        organization: order.organization,
        packageName: order.packageName,
        totalAmount: Number(installment.amount),
        vatRatePercent: getInvoiceVatRatePercent(this.configService),
        company: getInvoiceCompany(this.configService),
        installment: {
          label: this.installmentLabel(installment.sequence, installments.length),
          orderTotal,
          paidToDate,
          remaining: Math.max(0, orderTotal - paidToDate),
        },
      });
    }

    return buildInvoicePdf({
      orderNumber: order.orderNumber,
      issueDate: this.formatShortDate(order.createdAt),
      paidOn: this.formatShortDate(attempt.createdAt || order.paidAt),
      paymentMethod: attempt.method || null,
      paymentReference: attempt.reference || null,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      organization: order.organization,
      packageName: order.packageName,
      totalAmount: Number(attempt.amount ?? order.amountDue),
      vatRatePercent: getInvoiceVatRatePercent(this.configService),
      company: getInvoiceCompany(this.configService),
    });
  }

  private sanitizeFilenameSegment(value?: string | null): string {
    return String(value || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
  }

  private async resolveOrderProjectName(order: Order): Promise<string | null> {
    if (order.parentProjectId) {
      const parent = await this.projectModel.findByPk(order.parentProjectId, {
        attributes: ['id', 'name'],
      });
      if (parent?.name) return parent.name;
    }
    const linked = await this.projectModel.findOne({
      where: { orderId: order.id, deleted: { [Op.ne]: true } },
      attributes: ['id', 'name'],
      order: [['createdAt', 'ASC']],
    });
    return linked?.name || order.organization || order.packageName || null;
  }

  /** Invoice-Projectname-Update-<N|Initial>-<orderNumber>[-<installment>].pdf */
  private async invoiceFileName(order: Order, attempt: PaymentAttempt): Promise<string> {
    const [installments, rawProjectName] = await Promise.all([
      this.installmentModel.findAll({ where: { orderId: order.id } }),
      this.resolveOrderProjectName(order),
    ]);
    const installment = installments.find((i) => i.paymentAttemptId === attempt.id);
    const projectPart = this.sanitizeFilenameSegment(rawProjectName);
    const updatePart = order.updateNumber ? `Update-${order.updateNumber}` : 'Initial';
    const orderPart = this.sanitizeFilenameSegment(order.orderNumber) || order.id;
    const installmentSuffix =
      installment && installments.length > 1 ? `-${installment.sequence}` : '';
    const segments = ['Invoice', projectPart, updatePart, orderPart].filter(Boolean);
    return `${segments.join('-')}${installmentSuffix}.pdf`;
  }

  private latestSucceededAttempt(order: Order): PaymentAttempt | null {
    const succeeded = (order.paymentAttempts || []).filter((a) => a.status === 'succeeded');
    succeeded.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return succeeded[0] || null;
  }

  /** Owner or staff: paid invoice PDF, generated on request. Nothing is stored. */
  async getPaidInvoicePdf(orderId: string, user: AuthUser, attemptId?: string) {
    const order = await this.orderModel.findByPk(orderId, {
      include: this.orderIncludes(),
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    this.assertOwner(order, user);

    // Invoices exist per recorded payment; the latest one is served unless a specific payment is asked for.
    const attempt = attemptId
      ? (order.paymentAttempts || []).find((a) => a.id === attemptId && a.status === 'succeeded') || null
      : this.latestSucceededAttempt(order);
    if (!attempt) {
      throw new BadRequestException('The invoice is available once payment is recorded.');
    }

    const buffer = await this.renderPaidInvoicePdf(order, attempt);
    return { buffer, filename: await this.invoiceFileName(order, attempt) };
  }

  private resolveEmailLogo(): { logoUrl: string; attachments: Array<{ filename: string; path: string; cid: string }>; } {
    const configuredLogoUrl = this.configService.get<string>('APP_LOGO_URL');
    const localLogoPath = path.resolve(process.cwd(), 'assets', 'logo.png');
    const hasLocalLogo = fs.existsSync(localLogoPath);
    const logoUrl = configuredLogoUrl || (hasLocalLogo ? 'cid:roselogo' : '/logo.png');
    const attachments =
      !configuredLogoUrl && hasLocalLogo
        ? [
            {
              filename: 'logo.png',
              path: localLogoPath,
              cid: 'roselogo',
            },
          ]
        : [];
    return { logoUrl, attachments };
  }

  /** Sent when an admin marks the order paid: "order confirmed" plus the paid invoice PDF. */
  private async sendOrderConfirmedEmail(
    order: Order,
    attempt: PaymentAttempt,
    installment: OrderInstallment,
    ctx: { installmentCount: number; isFinal: boolean; isFirstPayment: boolean; remainingAmount: number },
  ) {
    const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    const frontendBase = getFrontendBaseUrl(this.configService);
    const split = ctx.installmentCount > 1;
    const finalOfMany = split && ctx.isFinal && !ctx.isFirstPayment;

    const templateData = {
      customerName: order.customerName,
      orderNumber: order.orderNumber,
      packageName: order.packageName,
      amountFormatted: money(Number(installment.amount)),
      loginUrl: `${frontendBase}/login`,
      installmentLabel: split ? this.installmentLabel(installment.sequence, ctx.installmentCount) : null,
      remainingFormatted: split && ctx.remainingAmount > 0 ? money(ctx.remainingAmount) : null,
      isFinalInstallment: finalOfMany,
    };

    const { logoUrl, attachments } = this.resolveEmailLogo();
    const invoicePdf = await this.renderPaidInvoicePdf(order, attempt);

    await this.emailService.sendEmail({
      to: order.customerEmail,
      subject: finalOfMany
        ? `Final payment received - ${order.packageName} (${order.orderNumber})`
        : `Your order is confirmed - ${order.packageName} (${order.orderNumber})`,
      html: buildOrderConfirmedTemplate(templateData, logoUrl),
      text: buildOrderConfirmedText(templateData),
      attachments: [
        ...attachments,
        {
          filename: await this.invoiceFileName(order, attempt),
          content: invoicePdf,
          contentType: 'application/pdf',
        },
      ],
    });
  }
}
