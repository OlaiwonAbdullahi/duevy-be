import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { Prisma, type Report, KycStatus, TxnStatus, TxnType, DisputeStatus, DisputeType, PollStatus, type RepApplication, type User } from '@prisma/client';
import { db } from '../config/db';
import { cached, invalidate } from '../lib/cache';
import { validate } from '../middleware/validate';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth';
import { requireAdmin, requireSuperAdmin, requireAdminPermission } from '../middleware/requireRole';
import { ok, fail, errors } from '../lib/response';
import { parseListQuery, buildMeta } from '../lib/pagination';
import { serializeAppUser, serializeAdminAuditLog, serializeDispute, serializeFeedback, serializeTransaction, serializePayout } from '../lib/serializers';
import { writeAdminAudit } from '../lib/adminAudit';
import { checkoutFee, computeChargeFor, feeBpsForSpace, generateReference, PROVIDER_COLLECTION_FEE_BPS, providerCollectionFee } from '../lib/money';
import { appendLedgerEntry, lockSpace } from '../services/ledger.service';
import { CLEARED_PIN, cancelPayout } from '../services/withdrawal.service';
import { adminKycSummary, listLivenessForReview, listNinReviews, listStudentIdsForReview, reviewLiveness, reviewNin, reviewStudentId } from '../services/kyc.service';
import { getKycPolicy, leadRepsNotMeeting, setKycPolicy } from '../services/kycPolicy.service';
import { notify, notifyMany } from '../lib/notifications';
import { writeAudit } from '../lib/audit';
import { env } from '../config/env';
import { generateJoinCode } from '../lib/joincode';
import { generateReferralCode } from '../lib/referral';
import { sendCoRepApprovedEmail, sendRepApprovedEmail, sendRepRejectedEmail } from '../lib/email';
import { renderReportPdf } from '../lib/pdf';
import { buildReport, formatCell, lagosDate, lagosDayEnd, lagosDayStart, SCOPE_TITLES, type ReportTable } from '../services/reports.service';
import { AppError } from '../lib/errors';
import { openSpaceAccountInBackground, renameSpaceAccountInBackground } from '../services/sweep.service';
import { adminPaymentsRouter } from './adminPayments';

export const adminRouter = Router();
adminRouter.use(authenticate, requireAdmin);
// 9jaPay money flow: summary, sweeps, direct deposits, webhooks, payout/checkout actions.
adminRouter.use(adminPaymentsRouter);

const userSpaces = {
  spaceMemberships: { select: { space: { select: { name: true } } } },
  spaceReps: { select: { space: { select: { name: true } } } },
} as const;

// ---------------------------------------------------------------------------
// Shared financial aggregation over a set of spaces.
// ---------------------------------------------------------------------------
type SpaceMoney = { collected: number; held: number };

/** Roll per-space money up into the shape the admin views show. */
function summarizeFinancials(parts: Iterable<SpaceMoney | undefined>) {
  let collected = 0;
  let held = 0;
  for (const p of parts) {
    if (!p) continue;
    collected += p.collected;
    held += p.held;
  }
  return { collected, held };
}

/**
 * Money per space for a page of spaces, in a constant number of queries
 * (no per-row aggregates). Spaces with no activity map to zeros.
 */
async function financialsBySpace(spaceIds: string[]): Promise<Map<string, SpaceMoney>> {
  const out = new Map<string, SpaceMoney>(spaceIds.map((id) => [id, { collected: 0, held: 0 }]));
  if (spaceIds.length === 0) return out;

  const [dues, paidPerDue, ledgerGroups] = await Promise.all([
    db.due.findMany({ where: { spaceId: { in: spaceIds } }, select: { id: true, spaceId: true } }),
    db.duePayment.groupBy({ by: ['dueId'], where: { due: { spaceId: { in: spaceIds } } }, _sum: { netToSpace: true } }),
    db.ledgerEntry.groupBy({ by: ['spaceId', 'direction'], where: { spaceId: { in: spaceIds } }, _sum: { amountKobo: true } }),
  ]);

  const paid = new Map(paidPerDue.map((p) => [p.dueId, p._sum.netToSpace ?? 0]));
  for (const d of dues) {
    out.get(d.spaceId)!.collected += paid.get(d.id) ?? 0;
  }
  // The ledger is the balance: credits − debits per space.
  for (const g of ledgerGroups) {
    const m = out.get(g.spaceId)!;
    m.held += (g.direction === 'credit' ? 1 : -1) * (g._sum.amountKobo ?? 0);
  }
  return out;
}

/** Platform-wide financials over every space matching a filter (no id lists). */
async function spacesFinancials(spaceWhere: Prisma.SpaceWhereInput) {
  const [collectedAgg, ledgerAgg] = await Promise.all([
    db.duePayment.aggregate({ where: { due: { space: spaceWhere } }, _sum: { netToSpace: true } }),
    db.ledgerEntry.groupBy({ by: ['direction'], where: { space: spaceWhere }, _sum: { amountKobo: true } }),
  ]);

  return {
    collected: collectedAgg._sum.netToSpace ?? 0,
    // The ledger is the balance: credits − debits across these spaces.
    held:
      (ledgerAgg.find((g) => g.direction === 'credit')?._sum.amountKobo ?? 0) -
      (ledgerAgg.find((g) => g.direction === 'debit')?._sum.amountKobo ?? 0),
  };
}

/**
 * Parse req.query against a schema. Express 5's req.query is getter-only, so
 * validate(schema, 'query') can't be used; on failure this sends the 400.
 */
function parseQuery<T extends z.ZodTypeAny>(req: Request, res: Response, schema: T): z.infer<T> | null {
  const result = schema.safeParse(req.query);
  if (!result.success) {
    errors.validation(res, result.error.errors.map((e) => ({ field: e.path.join('.'), issue: e.message })));
    return null;
  }
  return result.data;
}

/** Optional query string filter: empty string counts as absent. */
const optionalQuery = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

// ===========================================================================
// §14.1 Overview
// ===========================================================================
// ---------------------------------------------------------------------------
// GET /admin/health — the money-plumbing view.
//
// Everything that means money is stuck or needs a human: dead/failing webhook
// jobs, withdrawals stuck in flight, checkouts flagged for review (underpaid,
// overpaid, late or duplicate money), and checkouts that never resolved.
// ---------------------------------------------------------------------------
adminRouter.get('/health', requireAdminPermission('userManagement'), async (_req: Request, res: Response): Promise<void> => {
  const now = Date.now();
  const payoutStale = new Date(now - 60 * 60 * 1000);
  const checkoutStale = new Date(now - 30 * 60 * 1000);

  const [deadWebhooks, retryingWebhooks, stuckPayouts, checkoutsNeedingReview, unresolvedCheckouts, pendingStudentIds, samples] = await Promise.all([
    db.webhookEvent.count({ where: { status: 'dead', provider: { not: 'anchor' } } }),
    db.webhookEvent.count({ where: { status: 'failed' } }),
    db.payout.count({ where: { status: { in: ['pending', 'processing'] }, requestedAt: { lte: payoutStale } } }),
    db.checkout.count({ where: { needsReview: true } }),
    db.checkout.count({ where: { status: 'pending', expiresAt: { lte: checkoutStale } } }),
    db.user.count({ where: { studentIdStatus: 'pending' } }),
    db.webhookEvent.findMany({
      where: { status: { in: ['dead', 'failed'] }, provider: { not: 'anchor' } },
      orderBy: { receivedAt: 'desc' },
      take: 10,
      select: { providerEventId: true, type: true, status: true, attempts: true, error: true, receivedAt: true },
    }),
  ]);

  ok(res, {
    deadWebhooks,
    retryingWebhooks,
    stuckPayouts,
    checkoutsNeedingReview,
    unresolvedCheckouts,
    pendingStudentIds,
    healthy: deadWebhooks === 0 && stuckPayouts === 0 && checkoutsNeedingReview === 0 && unresolvedCheckouts === 0,
    recentWebhookFailures: samples.map((e) => ({
      eventId: e.providerEventId,
      type: e.type,
      status: e.status,
      attempts: e.attempts,
      error: e.error,
      receivedAt: e.receivedAt.toISOString(),
    })),
  });
});

// ---------------------------------------------------------------------------
// GET /admin/checkouts — every checkout, filterable; ?needsReview=true is the
// queue of underpaid / overpaid / late / duplicate payments.
// ---------------------------------------------------------------------------
adminRouter.get('/checkouts', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const where: Prisma.CheckoutWhereInput = {};
  if (typeof req.query.status === 'string' && ['pending', 'paid', 'expired', 'underpaid'].includes(req.query.status)) {
    where.status = req.query.status as never;
  }
  if (req.query.needsReview === 'true') where.needsReview = true;
  if (req.query.overpaid === 'true') where.overpaidKobo = { gt: 0 };
  if (typeof req.query.spaceId === 'string') where.spaceId = req.query.spaceId;
  if (q) where.OR = [{ reference: { contains: q, mode: 'insensitive' } }, { user: { email: { contains: q, mode: 'insensitive' } } }];

  const [total, rows] = await Promise.all([
    db.checkout.count({ where }),
    db.checkout.findMany({
      where,
      include: {
        user: { select: { name: true, email: true, isGuest: true } },
        space: { select: { name: true } },
        items: { select: { faceKobo: true, tierLabel: true, due: { select: { id: true, title: true } } } },
        _count: { select: { items: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
  ]);
  ok(
    res,
    rows.map((c) => {
      // The dues this checkout settles, deduped (a group checkout repeats one
      // due per person) and keyed by due + chosen tier.
      const byDue = new Map<string, { title: string; tier: string | null; amount: number }>();
      for (const it of c.items) {
        const key = `${it.due.id}|${it.tierLabel ?? ''}`;
        if (!byDue.has(key)) byDue.set(key, { title: it.due.title, tier: it.tierLabel, amount: it.faceKobo });
      }
      return {
      reference: c.reference,
      status: c.status,
      user: { id: c.userId, name: c.user.name, email: c.user.email },
      space: { id: c.spaceId, name: c.space.name },
      dueCount: c._count.items,
      dues: [...byDue.values()],
      face: c.faceKobo,
      fee: c.feeKobo,
      total: c.totalKobo,
      received: c.receivedKobo,
      overpaid: c.overpaidKobo,
      needsReview: c.needsReview,
      reviewReason: c.reviewReason,
      isGuest: c.user.isGuest,
      // The one-time 9jaPay account the student was told to pay into.
      account: c.vaAccountNumber ? { number: c.vaAccountNumber, bankName: c.vaBankName, name: c.vaAccountName } : null,
      providerTransactionId: c.providerTransactionId,
      expiresAt: c.expiresAt.toISOString(),
      paidAt: c.paidAt?.toISOString() ?? null,
      createdAt: c.createdAt.toISOString(),
      };
    }),
    200,
    buildMeta(page, perPage, total),
  );
});

// POST /admin/checkouts/:reference/resolve — clear a review flag once handled off-platform.
const resolveCheckoutSchema = z.object({ note: z.string().min(1).max(500) });

adminRouter.post('/checkouts/:reference/resolve', requireAdminPermission('overrides'), validate(resolveCheckoutSchema), async (req: Request, res: Response): Promise<void> => {
  const reference = req.params.reference as string;
  const { note } = req.body as z.infer<typeof resolveCheckoutSchema>;
  const updated = await db.checkout.updateMany({
    where: { reference, needsReview: true },
    data: { needsReview: false, reviewReason: note },
  });
  if (updated.count === 0) {
    errors.notFound(res, 'No checkout awaiting review with that reference');
    return;
  }
  await writeAdminAudit(req, 'checkout.review_resolved', { target: reference, severity: 'warning', metadata: { note } });
  ok(res, { reference, needsReview: false });
});

// ---------------------------------------------------------------------------
// GET /admin/payouts — every withdrawal across spaces
// ---------------------------------------------------------------------------
adminRouter.get('/payouts', requireAdminPermission('payouts'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const where: Prisma.PayoutWhereInput = {};
  if (typeof req.query.status === 'string' && ['awaiting_approval', 'pending', 'processing', 'success', 'failed', 'reversed', 'cancelled'].includes(req.query.status)) {
    where.status = req.query.status as never;
  }
  // ?status=active: anything in flight to the bank.
  if (req.query.status === 'active') where.status = { in: ['pending', 'processing'] };
  // ?stuck=true: pending/processing for over an hour.
  if (req.query.stuck === 'true') {
    where.status = { in: ['pending', 'processing'] };
    where.requestedAt = { lte: new Date(Date.now() - 60 * 60 * 1000) };
  }
  if (typeof req.query.spaceId === 'string' && req.query.spaceId) where.spaceId = req.query.spaceId;
  if (q) {
    where.OR = [
      { reference: { contains: q, mode: 'insensitive' } },
      { accountName: { contains: q, mode: 'insensitive' } },
      { space: { name: { contains: q, mode: 'insensitive' } } },
    ];
  }
  const [total, sum, rows] = await Promise.all([
    db.payout.count({ where }),
    db.payout.aggregate({ where, _sum: { amount: true, feeKobo: true } }),
    db.payout.findMany({
      where,
      include: { space: { select: { name: true, short: true } }, requestedBy: { select: { id: true, name: true } } },
      orderBy: { requestedAt: 'desc' },
      skip,
      take,
    }),
  ]);
  const stuckBefore = Date.now() - 60 * 60 * 1000;
  ok(
    res,
    rows.map((p) => ({
      ...serializePayout(p),
      spaceId: p.spaceId,
      spaceName: p.space.name,
      spaceShort: p.space.short,
      provider: p.provider,
      requestedBy: p.requestedBy,
      stuck: (p.status === 'pending' || p.status === 'processing') && p.requestedAt.getTime() < stuckBefore,
    })),
    200,
    { ...buildMeta(page, perPage, total), totalAmount: sum._sum.amount ?? 0, totalFees: sum._sum.feeKobo ?? 0 },
  );
});

/**
 * Duevy's revenue and payment counts, all-time and for the last 30 days.
 *  revenue      = processing fees on paid checkouts
 *  transactions = paid student checkouts; volume is what students paid
 */
async function platformMetrics() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const paidCheckouts = (from?: Date) =>
    db.checkout.aggregate({
      where: { status: 'paid', provider: 'ninejapay', ...(from ? { paidAt: { gte: from } } : {}) },
      _count: { _all: true },
      _sum: { feeKobo: true, totalKobo: true },
    });
  // 9jaPay charges 0.5% (capped ₦750) + ₦50 stamp duty (≥ ₦10K) per sweep.
  // Computed per-checkout so the cap and stamp duty apply correctly.
  const providerFeesSql = (from?: Date) => db.$queryRaw<[{ fees: bigint }]>`
    SELECT COALESCE(SUM(
      LEAST(CEIL("totalKobo" * ${PROVIDER_COLLECTION_FEE_BPS} / 10000), 75000)
      + CASE WHEN "totalKobo" >= 1000000 THEN 5000 ELSE 0 END
    ), 0)::bigint AS fees
    FROM checkouts
    WHERE status = 'paid' AND provider = 'ninejapay' ${from ? Prisma.sql`AND "paidAt" >= ${from}` : Prisma.empty}
  `;
  const directDeposits = (from?: Date) =>
    db.directDeposit.aggregate({
      where: from ? { receivedAt: { gte: from } } : {},
      _sum: { feeKobo: true, amountKobo: true },
    });
  const directDepositProviderFees = (from?: Date) => db.$queryRaw<[{ fees: bigint }]>`
    SELECT COALESCE(SUM(
      LEAST(CEIL("amountKobo" * ${PROVIDER_COLLECTION_FEE_BPS} / 10000), 75000)
      + CASE WHEN "amountKobo" >= 1000000 THEN 5000 ELSE 0 END
    ), 0)::bigint AS fees
    FROM "direct_deposits"
    ${from ? Prisma.sql`WHERE "receivedAt" >= ${from}` : Prisma.empty}
  `;
  const [all, recent, payouts, provAll, provRecent, ddAll, ddRecent, ddProvAll, ddProvRecent] = await Promise.all([
    paidCheckouts(),
    paidCheckouts(since),
    db.payout.count({ where: { status: 'success' } }),
    providerFeesSql(),
    providerFeesSql(since),
    directDeposits(),
    directDeposits(since),
    directDepositProviderFees(),
    directDepositProviderFees(since),
  ]);
  const checkoutFees = all._sum.feeKobo ?? 0;
  const ddFees = ddAll._sum.feeKobo ?? 0;
  const ddFeesRecent = ddRecent._sum.feeKobo ?? 0;
  const providerFeesTotal = Number(provAll[0]?.fees ?? 0n) + Number(ddProvAll[0]?.fees ?? 0n);
  const providerFeesRecent = Number(provRecent[0]?.fees ?? 0n) + Number(ddProvRecent[0]?.fees ?? 0n);
  const totalRevenue = checkoutFees + ddFees;
  return {
    revenue: {
      total: totalRevenue,
      checkoutFees,
      directDepositFees: ddFees,
      last30Days: (recent._sum.feeKobo ?? 0) + ddFeesRecent,
    },
    profit: {
      total: totalRevenue - providerFeesTotal,
      providerFees: providerFeesTotal,
      last30Days: (recent._sum.feeKobo ?? 0) + ddFeesRecent - providerFeesRecent,
    },
    transactions: {
      count: all._count._all,
      volume: all._sum.totalKobo ?? 0,
      last30Days: recent._count._all,
      payouts,
    },
  };
}

/**
 * Collections over time for the overview chart, at three zoom levels: the last
 * 24 hours by hour, the last 7 days by day, and the last 30 days by day. Each
 * bucket carries what students paid (`volume`), how many payments, the
 * processing fees Duevy earned (`revenue`) and its take-home after 9jaPay's cut
 * (`profit`). Empty buckets are filled with zeros so the axis stays continuous.
 */
export type AdminTrendPoint = { bucket: string; volume: number; payments: number; revenue: number; profit: number };
export type AdminTrends = { day: AdminTrendPoint[]; week: AdminTrendPoint[]; month: AdminTrendPoint[] };

type TrendRow = { bucket: string; volume: bigint; payments: number; fees: bigint };

function toTrendPoints(rows: TrendRow[]): AdminTrendPoint[] {
  return rows.map((r) => {
    const volume = Number(r.volume);
    const revenue = Number(r.fees);
    return { bucket: r.bucket, volume, payments: r.payments, revenue, profit: revenue - providerCollectionFee(volume) };
  });
}

/** The last `hours` hourly buckets (Lagos), zero-filled, oldest first. */
async function hourlyTrend(hours: number): Promise<AdminTrendPoint[]> {
  const rows = await db.$queryRaw<TrendRow[]>`
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('hour', (now() AT TIME ZONE 'Africa/Lagos')) - make_interval(hours => ${hours - 1}::int),
        date_trunc('hour', (now() AT TIME ZONE 'Africa/Lagos')),
        interval '1 hour'
      ) AS b
    ),
    data AS (
      SELECT date_trunc('hour', ("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos') AS b,
             SUM("totalKobo") AS volume, COUNT(*) AS payments, SUM("feeKobo") AS fees
      FROM "checkouts"
      WHERE "status" = 'paid' AND "paidAt" >= now() - make_interval(hours => ${hours + 2}::int)
      GROUP BY 1
    )
    SELECT to_char(buckets.b, 'YYYY-MM-DD"T"HH24:00:00') AS bucket,
           COALESCE(data.volume, 0)::bigint AS volume,
           COALESCE(data.payments, 0)::int AS payments,
           COALESCE(data.fees, 0)::bigint AS fees
    FROM buckets LEFT JOIN data ON data.b = buckets.b
    ORDER BY buckets.b
  `;
  return toTrendPoints(rows);
}

/** The last `days` daily buckets (Lagos), zero-filled, oldest first. */
async function dailyTrend(days: number): Promise<AdminTrendPoint[]> {
  const rows = await db.$queryRaw<TrendRow[]>`
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('day', (now() AT TIME ZONE 'Africa/Lagos')) - make_interval(days => ${days - 1}::int),
        date_trunc('day', (now() AT TIME ZONE 'Africa/Lagos')),
        interval '1 day'
      ) AS b
    ),
    data AS (
      SELECT date_trunc('day', ("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos') AS b,
             SUM("totalKobo") AS volume, COUNT(*) AS payments, SUM("feeKobo") AS fees
      FROM "checkouts"
      WHERE "status" = 'paid' AND "paidAt" >= now() - make_interval(days => ${days + 1}::int)
      GROUP BY 1
    )
    SELECT to_char(buckets.b, 'YYYY-MM-DD') AS bucket,
           COALESCE(data.volume, 0)::bigint AS volume,
           COALESCE(data.payments, 0)::int AS payments,
           COALESCE(data.fees, 0)::bigint AS fees
    FROM buckets LEFT JOIN data ON data.b = buckets.b
    ORDER BY buckets.b
  `;
  return toTrendPoints(rows);
}

async function adminTrends(): Promise<AdminTrends> {
  const [day, week, month] = await Promise.all([hourlyTrend(24), dailyTrend(7), dailyTrend(30)]);
  return { day, week, month };
}

/**
 * Platform-wide aggregates: their cost grows with the whole database, not the
 * page, so they're cached for 30s and shared by every API instance (Redis).
 * Rep approval/rejection drops the cache so its alert updates at once.
 */
const ADMIN_OVERVIEW_TTL_MS = 30_000;
const ADMIN_OVERVIEW_CACHE_KEY = 'admin:overview';

adminRouter.get('/overview', async (_req: Request, res: Response): Promise<void> => {
  ok(res, await cached(ADMIN_OVERVIEW_CACHE_KEY, ADMIN_OVERVIEW_TTL_MS, computeAdminOverview));
});

async function computeAdminOverview() {
  const now = new Date();

  // One round trip: every figure below is independent.
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const liveSpace = { space: { isArchived: false } } as const;
  const [totalUsers, activeReps, activeLeadReps, activeCoReps, pendingReps, metrics, fin, breachedRows, payments, trends, duesByStatus, tieredDues] = await Promise.all([
    db.user.count(),
    db.user.count({ where: { isRep: true, isSuspended: false } }),
    // Leads: active reps who lead at least one live space.
    db.user.count({ where: { isRep: true, isSuspended: false, spaceReps: { some: { role: 'lead', ...liveSpace } } } }),
    // Co-reps: active reps who assist on a live space but lead none (no double count).
    db.user.count({
      where: { isRep: true, isSuspended: false, spaceReps: { some: { role: 'co', ...liveSpace }, none: { role: 'lead', ...liveSpace } } },
    }),
    db.user.count({ where: { repApplicationStatus: 'pending' } }),
    platformMetrics(),
    spacesFinancials({ isArchived: false }),
    // Open disputes past their SLA window, counted in the database.
    db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM "disputes"
      WHERE "status" IN ('open', 'under_review')
        AND "createdAt" + make_interval(days => "slaDays") < ${now}
    `,
    // 9jaPay plumbing that needs a human.
    Promise.all([
      db.payout.count({ where: { status: { in: ['pending', 'processing'] }, requestedAt: { lte: hourAgo } } }),
      db.checkout.count({ where: { needsReview: true } }),
      db.webhookEvent.count({ where: { status: 'dead', provider: { not: 'anchor' } } }),
      db.sweep.count({ where: { status: 'failed', failedAt: { gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) } } }),
      db.space.count({ where: { isArchived: false, walletAccountNumber: null } }),
    ]).then(([stuckPayouts, reviewCheckouts, deadWebhooks, failedSweeps, spacesWithoutAccount]) => ({
      stuckPayouts,
      reviewCheckouts,
      deadWebhooks,
      failedSweeps,
      spacesWithoutAccount,
    })),
    adminTrends(),
    // Dues raised across every space, grouped by lifecycle, plus how many are tiered.
    db.due.groupBy({ by: ['status'], _count: { _all: true } }),
    db.due.count({ where: { pricingMode: 'tiered' } }),
  ]);
  const breachedDisputes = breachedRows[0]?.n ?? 0;

  const dueCount = (status: 'active' | 'draft' | 'closed') => duesByStatus.find((r) => r.status === status)?._count._all ?? 0;
  const dues = {
    total: duesByStatus.reduce((sum, r) => sum + r._count._all, 0),
    active: dueCount('active'),
    draft: dueCount('draft'),
    closed: dueCount('closed'),
    tiered: tieredDues,
  };

  const attention: unknown[] = [];
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  if (payments.stuckPayouts > 0) {
    attention.push({
      id: 'stuck-payouts',
      tone: 'danger',
      badge: 'Withdrawals',
      title: `${plural(payments.stuckPayouts, 'withdrawal')} stuck for over an hour`,
      detail: 'Recheck them with 9jaPay. Reps are waiting on this money.',
      href: '/admin/withdrawals?view=stuck',
      linkLabel: 'Open withdrawals',
    });
  }
  if (payments.reviewCheckouts > 0) {
    attention.push({
      id: 'checkout-review',
      tone: 'danger',
      badge: 'Collections',
      title: `${plural(payments.reviewCheckouts, 'payment')} flagged for review`,
      detail: 'Underpaid, overpaid, late or duplicate money that needs a decision.',
      href: '/admin/collections?view=review',
      linkLabel: 'Review payments',
    });
  }
  if (payments.deadWebhooks > 0) {
    attention.push({
      id: 'dead-webhooks',
      tone: 'danger',
      badge: 'Webhooks',
      title: `${plural(payments.deadWebhooks, '9jaPay event')} failed every retry`,
      detail: 'Payments or transfers may not be reflected until these are retried.',
      href: '/admin/webhooks?view=dead',
      linkLabel: 'Open webhooks',
    });
  }
  if (payments.failedSweeps > 0) {
    attention.push({
      id: 'failed-sweeps',
      tone: 'warning',
      badge: 'Sweeps',
      title: `${plural(payments.failedSweeps, 'sweep')} failed in the last 7 days`,
      detail: 'That money is still in the business account and will be retried by the next sweep.',
      href: '/admin/settlement?view=failed',
      linkLabel: 'Open sweeps',
    });
  }
  if (payments.spacesWithoutAccount > 0) {
    attention.push({
      id: 'spaces-no-account',
      tone: 'warning',
      badge: '9jaPay account',
      title: `${plural(payments.spacesWithoutAccount, 'space')} without a 9jaPay account`,
      detail: 'They can collect, but can’t receive sweeps or withdraw until an account is opened.',
      href: '/admin/spaces?account=missing',
      linkLabel: 'Open spaces',
    });
  }
  if (pendingReps > 0) {
    attention.push({
      id: 'pending-reps',
      tone: 'warning',
      badge: 'Verification',
      title: `${pendingReps} rep application${pendingReps === 1 ? '' : 's'} awaiting review`,
      detail: 'New reps cannot collect dues until verified.',
      href: '/admin/reps',
      linkLabel: 'Review reps',
    });
  }
  if (breachedDisputes > 0) {
    attention.push({
      id: 'dispute-sla',
      tone: 'warning',
      badge: 'SLA breach',
      title: `${breachedDisputes} dispute${breachedDisputes === 1 ? '' : 's'} past their SLA window`,
      detail: 'Open disputes should be claimed and resolved before their SLA expires.',
      href: '/admin/disputes',
      linkLabel: 'Review disputes',
    });
  }

  return {
    totalUsers,
    activeReps,
    activeLeadReps,
    activeCoReps,
    duesCollected: fin.collected,
    dues,
    floatHeld: Math.max(0, fin.held),
    revenue: metrics.revenue,
    profit: metrics.profit,
    transactions: metrics.transactions,
    trends,
    attention,
  };
}

// ===========================================================================
// §14.2 Users
// ===========================================================================
const usersQuerySchema = z.object({ kycStatus: optionalQuery(z.nativeEnum(KycStatus)) });

adminRouter.get('/users', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const query = parseQuery(req, res, usersQuerySchema);
  if (!query) return;
  const role = typeof req.query.role === 'string' ? req.query.role : undefined;
  const { kycStatus } = query;
  const suspended = req.query.suspended;

  const where: Prisma.UserWhereInput = {};
  if (role && ['student', 'rep', 'admin'].includes(role)) where.role = role as never;
  if (kycStatus) where.kycStatus = kycStatus;
  if (suspended === 'true') where.isSuspended = true;
  if (suspended === 'false') where.isSuspended = false;
  if (q) where.OR = [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { matricNo: { contains: q, mode: 'insensitive' } }];

  const [total, users] = await Promise.all([
    db.user.count({ where }),
    db.user.findMany({ where, include: userSpaces, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);

  ok(res, users.map(serializeAppUser), 200, buildMeta(page, perPage, total));
});

adminRouter.get('/users/:userId', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const user = await db.user.findUnique({ where: { id: req.params.userId as string }, include: userSpaces });
  if (!user) {
    errors.notFound(res, 'User not found');
    return;
  }
  ok(res, serializeAppUser(user));
});

const reasonSchema = z.object({ reason: z.string().min(1).max(500) });

adminRouter.post('/users/:userId/suspend', requireAdminPermission('userManagement'), validate(reasonSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.userId as string;
  const { reason } = req.body as z.infer<typeof reasonSchema>;
  const updated = await db.user.updateMany({ where: { id }, data: { isSuspended: true, suspendedReason: reason } });
  if (updated.count === 0) {
    errors.notFound(res, 'User not found');
    return;
  }
  await Promise.all([
    db.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } }),
    writeAdminAudit(req, 'user.suspend', { target: id, severity: 'warning', metadata: { reason } }),
  ]);
  res.status(204).end();
});

adminRouter.post('/users/:userId/unsuspend', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.userId as string;
  const updated = await db.user.updateMany({ where: { id }, data: { isSuspended: false, suspendedReason: null } });
  if (updated.count === 0) {
    errors.notFound(res, 'User not found');
    return;
  }
  await writeAdminAudit(req, 'user.unsuspend', { target: id });
  res.status(204).end();
});

adminRouter.post('/users/:userId/deactivate', requireAdminPermission('userManagement'), validate(reasonSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.userId as string;
  const { reason } = req.body as z.infer<typeof reasonSchema>;
  const updated = await db.user.updateMany({ where: { id }, data: { isDeactivated: true, deactivatedReason: reason } });
  if (updated.count === 0) {
    errors.notFound(res, 'User not found');
    return;
  }
  await Promise.all([
    db.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } }),
    writeAdminAudit(req, 'user.deactivate', { target: id, severity: 'critical', metadata: { reason } }),
  ]);
  res.status(204).end();
});

// An admin may revoke a rep's verification (block them) here but never mark
// someone verified; the only way in is a NIN match or a partial-match review.
const kycSchema = z.object({ decision: z.literal('rejected'), note: z.string().max(500).optional() });

adminRouter.post('/users/:userId/kyc/review', requireAdminPermission('userManagement'), validate(kycSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.userId as string;
  const { decision, note } = req.body as z.infer<typeof kycSchema>;
  const updated = await db.user.updateMany({ where: { id }, data: { kycStatus: decision } });
  if (updated.count === 0) {
    errors.notFound(res, 'User not found');
    return;
  }
  await writeAdminAudit(req, 'user.kyc_review', { target: id, metadata: { decision, note: note ?? null } });
  ok(res, { kycStatus: decision });
});


// ---------------------------------------------------------------------------
// Rep NIN review: a NIN check that only partly matched (name or date of birth)
// waits here. Approving verifies the rep; rejecting counts as a failed attempt.
// The NIN was never stored, so only the match score is shown.
// ---------------------------------------------------------------------------
adminRouter.get('/kyc/nin-reviews', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const raw = typeof req.query.status === 'string' ? req.query.status : 'pending';
  const status = (['pending', 'approved', 'rejected'].includes(raw) ? raw : 'pending') as 'pending' | 'approved' | 'rejected';
  const { total, rows } = await listNinReviews(status, skip, take);
  ok(res, rows, 200, buildMeta(page, perPage, total));
});

const ninReviewSchema = z
  .object({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().min(1).max(500).optional() })
  .strict();

adminRouter.post(
  '/users/:userId/nin/review',
  requireAdminPermission('userManagement'),
  validate(ninReviewSchema),
  async (req: Request, res: Response): Promise<void> => {
    const userId = req.params.userId as string;
    const { decision, note } = req.body as z.infer<typeof ninReviewSchema>;
    const state = await reviewNin((req as AuthenticatedRequest).user.sub as string, userId, decision, note);
    await writeAdminAudit(req, 'user.nin_review', { target: userId, severity: 'warning', metadata: { decision, note: note ?? null } });
    ok(res, state);
  },
);

// ---------------------------------------------------------------------------
// Rep student ID review. Didit checks identity (NIN); Duevy verifies the rep
// is a student. A space can only collect once its lead rep's student ID is
// approved here. View links are signed and expire after a few minutes.
// ---------------------------------------------------------------------------
adminRouter.get('/kyc/student-ids', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const raw = typeof req.query.status === 'string' ? req.query.status : 'pending';
  const status = (['pending', 'approved', 'rejected'].includes(raw) ? raw : 'pending') as 'pending' | 'approved' | 'rejected';
  const { total, rows } = await listStudentIdsForReview(status, skip, take);
  ok(res, rows, 200, buildMeta(page, perPage, total));
});

const studentIdReviewSchema = z
  .object({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().min(1).max(500).optional() })
  .strict();

adminRouter.post(
  '/users/:userId/student-id/review',
  requireAdminPermission('userManagement'),
  validate(studentIdReviewSchema),
  async (req: Request, res: Response): Promise<void> => {
    const userId = req.params.userId as string;
    const { decision, note } = req.body as z.infer<typeof studentIdReviewSchema>;
    const state = await reviewStudentId((req as AuthenticatedRequest).user.sub as string, userId, decision, note);
    await writeAdminAudit(req, 'user.student_id_review', { target: userId, metadata: { decision, note: note ?? null } });
    ok(res, state);
  },
);

// ---------------------------------------------------------------------------
// Face capture (liveness) review: the photo or short video the rep took in
// the app, shown next to their student ID card. Links are signed and expire.
// ---------------------------------------------------------------------------
adminRouter.get('/kyc/liveness', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const raw = typeof req.query.status === 'string' ? req.query.status : 'pending';
  const status = (['pending', 'approved', 'rejected'].includes(raw) ? raw : 'pending') as 'pending' | 'approved' | 'rejected';
  const { total, rows } = await listLivenessForReview(status, skip, take);
  ok(res, rows, 200, buildMeta(page, perPage, total));
});

adminRouter.post(
  '/users/:userId/liveness/review',
  requireAdminPermission('userManagement'),
  validate(studentIdReviewSchema),
  async (req: Request, res: Response): Promise<void> => {
    const userId = req.params.userId as string;
    const { decision, note } = req.body as z.infer<typeof studentIdReviewSchema>;
    const state = await reviewLiveness((req as AuthenticatedRequest).user.sub as string, userId, decision, note);
    await writeAdminAudit(req, 'user.liveness_review', { target: userId, metadata: { decision, note: note ?? null } });
    ok(res, state);
  },
);

// ---------------------------------------------------------------------------
// KYC policy: which checks a rep must pass before their space can collect.
// The student ID is always required. Changing it takes effect for every rep
// at once (within seconds on every instance) and is audit-logged.
// ---------------------------------------------------------------------------
adminRouter.get('/settings/kyc', requireAdminPermission('userManagement'), async (_req: Request, res: Response): Promise<void> => {
  const policy = await getKycPolicy();
  ok(res, { ...policy, studentIdRequired: true, leadRepsNotMeetingPolicy: await leadRepsNotMeeting(policy) });
});

const kycPolicySchema = z
  .object({ ninRequired: z.boolean().optional(), livenessRequired: z.boolean().optional() })
  .strict()
  .refine((v) => v.ninRequired !== undefined || v.livenessRequired !== undefined, 'send ninRequired and/or livenessRequired');

adminRouter.put(
  '/settings/kyc',
  requireAdminPermission('overrides'),
  validate(kycPolicySchema),
  async (req: Request, res: Response): Promise<void> => {
    const patch = req.body as z.infer<typeof kycPolicySchema>;
    const before = await getKycPolicy();
    const policy = await setKycPolicy((req as AuthenticatedRequest).user.sub as string, patch);
    await writeAdminAudit(req, 'settings.kyc_policy', { severity: 'warning', metadata: { before: { ...before }, after: { ...policy } } });
    // How many spaces' lead reps don't meet the new rules (their spaces can't collect until they do).
    ok(res, { ...policy, studentIdRequired: true, leadRepsNotMeetingPolicy: await leadRepsNotMeeting(policy) });
  },
);

// ===========================================================================
// §14.3 Reps
// ===========================================================================
/**
 * One rep directory row: status and money, plus everything the rep gave us —
 * sign-up details, the space they applied with, and KYC/payout state.
 * Sensitive identity numbers (NIN, BVN, DOB) are never stored, so never shown.
 */
async function buildAdminReps(users: User[]) {
  const userIds = users.map((u) => u.id);
  const [allReps, applications] = await Promise.all([
    db.spaceRep.findMany({
      where: { userId: { in: userIds } },
      select: { userId: true, role: true, space: { select: { id: true, name: true, short: true, payoutsFrozen: true } } },
    }),
    db.repApplication.findMany({ where: { userId: { in: userIds } } }),
  ]);
  const fins = await financialsBySpace([...new Set(allReps.map((r) => r.space.id))]);
  const appByUser = new Map(applications.map((a) => [a.userId, a]));
  return users.map((user) => {
    const reps = allReps.filter((r) => r.userId === user.id);
    return serializeAdminRep(user, reps, appByUser.get(user.id) ?? null, fins);
  });
}

async function buildAdminRep(user: User) {
  return (await buildAdminReps([user]))[0]!;
}

function serializeAdminRep(
  user: User,
  reps: { role: string; space: { id: string; name: string; short: string; payoutsFrozen: boolean } }[],
  application: RepApplication | null,
  fins: Map<string, SpaceMoney>,
) {
  const spaceIds = reps.map((r) => r.space.id);
  const fin = summarizeFinancials(spaceIds.map((id) => fins.get(id)));
  const verification = user.repApplicationStatus === 'approved' || user.isRep ? 'verified' : user.repApplicationStatus === 'pending' ? 'pending' : 'unverified';
  const status = user.isSuspended ? 'suspended' : user.repApplicationStatus === 'pending' ? 'pending' : 'active';
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    phone: user.phone,
    gender: user.gender,
    matricNo: user.matricNo,
    level: user.level,
    institution: user.institution,
    joinedAt: user.createdAt.toISOString(),
    departmentIds: spaceIds,
    spaces: reps.map((r) => ({ id: r.space.id, name: r.space.name, short: r.space.short, role: r.role })),
    status,
    verification,
    payoutsFrozen: reps.some((r) => r.role === 'lead' && r.space.payoutsFrozen),
    kyc: {
      status: user.kycStatus,
      studentIdStatus: user.studentIdStatus,
      ninReviewStatus: user.ninReviewStatus,
      submittedAt: user.kycSubmittedAt?.toISOString() ?? null,
    },
    application: application
      ? {
          status: application.status,
          requestedSpace: { name: application.spaceName, short: application.spaceShort, kind: application.spaceKind, school: application.school, faculty: application.faculty },
          coRepInvites: application.coRepInvites,
          referralCode: application.referralCode,
          submittedAt: application.createdAt.toISOString(),
          reviewedAt: application.reviewedAt?.toISOString() ?? null,
        }
      : null,
    heldAmount: Math.max(0, fin.held),
  };
}

adminRouter.get('/reps', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const where: Prisma.UserWhereInput = {
    OR: [{ isRep: true }, { repApplicationStatus: 'pending' }],
  };
  if (q) where.AND = [{ OR: [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }] }];

  const [total, users] = await Promise.all([
    db.user.count({ where }),
    db.user.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);

  const rows = await buildAdminReps(users);
  ok(res, rows, 200, buildMeta(page, perPage, total));
});

// ---------------------------------------------------------------------------
// Rep application review queue — the detail an admin needs to approve/reject.
// ---------------------------------------------------------------------------
/** Applicant fields read alongside an application, including what the KYC summary needs. */
const applicantSelect = {
  id: true,
  name: true,
  email: true,
  emailVerified: true,
  matricNo: true,
  level: true,
  phone: true,
  gender: true,
  kycStatus: true,
  kycRejectionReason: true,
  kycSubmittedAt: true,
  ninCheckOutcome: true,
  ninNameMatchScore: true,
  ninReviewStatus: true,
  ninReviewNote: true,
  kycResolvedAt: true,
  studentIdStatus: true,
  studentIdFilePath: true,
  studentIdMimeType: true,
  studentIdUploadedAt: true,
  studentIdReviewedAt: true,
  studentIdReviewNote: true,
  livenessStatus: true,
  livenessFilePath: true,
  livenessMimeType: true,
  livenessUploadedAt: true,
  livenessReviewedAt: true,
  livenessReviewNote: true,
} satisfies Prisma.UserSelect;

type Applicant = Prisma.UserGetPayload<{ select: typeof applicantSelect }>;

function serializeRepApplication(app: RepApplication, user?: Applicant) {
  return {
    userId: app.userId,
    applicant: user
      ? { id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified, matricNo: user.matricNo, level: user.level, phone: user.phone, gender: user.gender }
      : null,
    // The NIN check, the student ID card and the face capture, so the admin can give final approval.
    kyc: user ? adminKycSummary(user) : null,
    status: app.status,
    requestedSpace: {
      name: app.spaceName,
      short: app.spaceShort,
      kind: app.spaceKind,
      school: app.school,
      faculty: app.faculty,
      theme: app.theme,
    },
    coRepInvites: app.coRepInvites,
    referralCode: app.referralCode,
    submittedAt: app.createdAt.toISOString(),
    reviewedAt: app.reviewedAt?.toISOString() ?? null,
    reviewNote: app.reviewNote,
  };
}

// GET /admin/reps/applications — pending applications (default) with full detail.
adminRouter.get('/reps/applications', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const statusFilter = typeof req.query.status === 'string' ? req.query.status : 'pending';
  const where: Prisma.RepApplicationWhereInput =
    ['pending', 'approved', 'rejected'].includes(statusFilter) ? { status: statusFilter as never } : { status: 'pending' };

  const [total, apps] = await Promise.all([
    db.repApplication.count({ where }),
    db.repApplication.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);

  const users = await db.user.findMany({
    where: { id: { in: apps.map((a) => a.userId) } },
    select: applicantSelect,
  });
  const byId = new Map(users.map((u) => [u.id, u]));

  ok(res, apps.map((a) => serializeRepApplication(a, byId.get(a.userId))), 200, buildMeta(page, perPage, total));
});

// GET /admin/reps/:repId/application — single application detail.
adminRouter.get('/reps/:repId/application', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const userId = req.params.repId as string;
  const app = await db.repApplication.findUnique({ where: { userId } });
  if (!app) {
    errors.notFound(res, 'No application on file for this user');
    return;
  }
  const [user, matchingSpaces] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: applicantSelect }),
    // Spaces that may already be this department, so the admin can approve the
    // applicant as a co-rep of one (POST /reps/:repId/approve-as-co-rep).
    app.status === 'pending'
      ? db.space.findMany({
          where: { isArchived: false, school: app.school, name: { contains: app.spaceName.trim(), mode: 'insensitive' } },
          select: { id: true, name: true, short: true, kind: true, faculty: true, _count: { select: { memberships: true } } },
          orderBy: { createdAt: 'asc' },
          take: 5,
        })
      : [],
  ]);
  ok(res, {
    ...serializeRepApplication(app, user ?? undefined),
    matchingSpaces: matchingSpaces.map((s) => ({ id: s.id, name: s.name, short: s.short, kind: s.kind, faculty: s.faculty, memberCount: s._count.memberships })),
  });
});

/**
 * Final approval comes after KYC, per the current policy: the student ID card
 * must be on file; while required, the face capture must be on file and the
 * NIN verified. Null when the applicant can be approved.
 */
async function applicantKycProblem(user: Pick<User, 'kycStatus' | 'studentIdStatus' | 'livenessStatus'>): Promise<string | null> {
  const kycPolicy = await getKycPolicy();
  if (kycPolicy.ninRequired && user.kycStatus !== 'verified') return "The applicant's NIN verification hasn't passed yet";
  if (user.studentIdStatus !== 'pending' && user.studentIdStatus !== 'approved') return "The applicant hasn't uploaded an acceptable student ID yet";
  if (kycPolicy.livenessRequired && user.livenessStatus !== 'pending' && user.livenessStatus !== 'approved') {
    return "The applicant hasn't sent an acceptable face capture yet";
  }
  return null;
}

/** Approving an application approves the pending student ID and face capture the admin just reviewed on that page. */
function approveReviewedKyc(user: Pick<User, 'studentIdStatus' | 'livenessStatus'>, adminId: string, note: string | undefined) {
  const at = new Date();
  return {
    ...(user.studentIdStatus === 'pending'
      ? { studentIdStatus: 'approved' as const, studentIdReviewedAt: at, studentIdReviewedById: adminId, studentIdReviewNote: note ?? null }
      : {}),
    ...(user.livenessStatus === 'pending'
      ? { livenessStatus: 'approved' as const, livenessReviewedAt: at, livenessReviewedById: adminId, livenessReviewNote: note ?? null }
      : {}),
  };
}

/** Link the referral code entered at signup, outside any provisioning transaction (best effort). */
async function linkApplicationReferral(userId: string, referralCode: string | null): Promise<void> {
  if (!referralCode) return;
  const referrer = await db.user.findUnique({ where: { referralCode } });
  if (!referrer || referrer.id === userId) return;
  await db.referral
    .upsert({ where: { referredId: userId }, update: { status: 'joined' }, create: { referrerId: referrer.id, referredId: userId, status: 'joined' } })
    .catch((err) => console.error('[referral link]', err));
}

// POST /reps/:repId/verify — the rep-approval keystone.
const verifySchema = z.object({ note: z.string().max(500).optional() });

adminRouter.post('/reps/:repId/verify', requireAdminPermission('userManagement'), validate(verifySchema), async (req: Request, res: Response): Promise<void> => {
  const userId = req.params.repId as string;
  const { note } = req.body as z.infer<typeof verifySchema>;

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) {
    errors.notFound(res, 'User not found');
    return;
  }
  if (user.repApplicationStatus !== 'pending') {
    errors.conflict(res, 'NOT_PENDING', 'This account has no pending rep application');
    return;
  }
  const app = await db.repApplication.findUnique({ where: { userId } });
  if (!app) {
    errors.conflict(res, 'NO_APPLICATION', 'No rep application on file');
    return;
  }
  const kycProblem = await applicantKycProblem(user);
  if (kycProblem) {
    errors.conflict(res, 'KYC_INCOMPLETE', kycProblem);
    return;
  }

  const joinCode = await (async () => {
    let code = generateJoinCode(app.spaceShort);
    for (let i = 0; i < 5; i++) {
      if (!(await db.space.findUnique({ where: { joinCode: code } }))) break;
      code = generateJoinCode(app.spaceShort);
    }
    return code;
  })();
  const referralCode = await generateReferralCode(user.name);

  const space = await db.$transaction(
    async (tx) => {
      const created = await tx.space.create({
        data: {
          name: app.spaceName,
          short: app.spaceShort,
          kind: app.spaceKind,
          theme: app.theme,
          school: app.school,
          faculty: app.faculty,
          joinCode,
          // The withdrawal code the rep chose at signup, if any.
          ...(app.withdrawalPinHash ? { withdrawalPinHash: app.withdrawalPinHash, withdrawalPinSetAt: new Date() } : {}),
        },
      });
      await tx.spaceRep.create({ data: { userId, spaceId: created.id, role: 'lead' } });
      await tx.spaceMembership.create({ data: { userId, spaceId: created.id, kind: 'member' } });
      await tx.user.update({
        where: { id: userId },
        data: {
          role: 'rep',
          isRep: true,
          repApplicationStatus: 'approved',
          referralCode,
          // Approving the application approves the student ID the admin just reviewed.
          ...approveReviewedKyc(user, (req as AuthenticatedRequest).user.sub as string, note),
        },
      });
      await tx.repApplication.update({ where: { userId }, data: { status: 'approved', spaceId: created.id, reviewedAt: new Date(), reviewNote: note } });
      return created;
    },
    { timeout: 20_000 },
  );
  openSpaceAccountInBackground(space.id);

  await linkApplicationReferral(userId, app.referralCode);

  await writeAdminAudit(req, 'rep.verify', { target: userId, metadata: { spaceId: space.id } });
  sendRepApprovedEmail(user.email, user.name, space.name).catch(console.error);
  await invalidate(ADMIN_OVERVIEW_CACHE_KEY);

  ok(res, await buildAdminRep({ ...user, role: 'rep', isRep: true, repApplicationStatus: 'approved' }));
});

// POST /reps/:repId/approve-as-co-rep — the applicant's department already
// has a space: approve them as a co-rep of it instead of opening a second
// space (and a second bank account) for the same department. No KYC bar: the
// space's lead rep is already verified, and that's what gates collection; a
// co-rep can't withdraw on their own (only the lead's code or the signatories
// can), so userManagement is enough, as for rep invites.
const approveAsCoRepSchema = z.object({ spaceId: z.string().min(1), note: z.string().max(500).optional() });

adminRouter.post(
  '/reps/:repId/approve-as-co-rep',
  requireAdminPermission('userManagement'),
  validate(approveAsCoRepSchema),
  async (req: Request, res: Response): Promise<void> => {
    const userId = req.params.repId as string;
    const adminId = (req as AuthenticatedRequest).user.sub as string;
    const { spaceId, note } = req.body as z.infer<typeof approveAsCoRepSchema>;

    const [user, app, space] = await Promise.all([
      db.user.findUnique({ where: { id: userId } }),
      db.repApplication.findUnique({ where: { userId } }),
      db.space.findUnique({ where: { id: spaceId }, select: { id: true, name: true, isArchived: true } }),
    ]);
    if (!user) {
      errors.notFound(res, 'User not found');
      return;
    }
    if (user.repApplicationStatus !== 'pending' || app?.status !== 'pending') {
      errors.conflict(res, 'NOT_PENDING', 'This account has no pending rep application');
      return;
    }
    if (!space || space.isArchived) {
      errors.notFound(res, 'Space not found');
      return;
    }
    if (user.isSuspended || user.isDeactivated) {
      errors.conflict(res, 'USER_INACTIVE', 'Suspended or deactivated users cannot be approved as reps');
      return;
    }

    const [adminUser, referralCode] = await Promise.all([
      db.user.findUnique({ where: { id: adminId }, select: { name: true } }),
      user.referralCode ?? generateReferralCode(user.name),
    ]);
    const added = await db.$transaction(
      async (tx) => {
        // Re-checked inside: a second click, or a rep invite racing this, must not double-apply.
        const claimed = await tx.repApplication.updateMany({
          where: { userId, status: 'pending' },
          // spaceId stays null: it's unique, and the space belongs to the application that opened it.
          data: { status: 'approved', reviewedAt: new Date(), reviewNote: note ?? `Approved as co-rep of ${space.name}` },
        });
        if (claimed.count === 0) return false;
        await tx.spaceRep.upsert({ where: { userId_spaceId: { userId, spaceId } }, update: {}, create: { userId, spaceId, role: 'co' } });
        await tx.spaceMembership.upsert({ where: { userId_spaceId: { userId, spaceId } }, update: {}, create: { userId, spaceId, kind: 'member' } });
        await tx.user.update({
          where: { id: userId },
          data: {
            role: user.role === 'admin' ? 'admin' : 'rep',
            isRep: true,
            repApplicationStatus: 'approved',
            referralCode,
            ...approveReviewedKyc(user, adminId, note),
          },
        });
        await writeAudit(spaceId, { id: adminId, name: adminUser?.name ? `${adminUser.name} (Duevy admin)` : 'Duevy admin' }, 'rep_invited', `Added ${user.name} as a co-rep (rep application approved)`, tx);
        return true;
      },
      { timeout: 20_000 },
    );
    if (!added) {
      errors.conflict(res, 'NOT_PENDING', 'This account has no pending rep application');
      return;
    }

    await linkApplicationReferral(userId, app.referralCode);
    await writeAdminAudit(req, 'rep.approve_as_co_rep', { target: userId, severity: 'warning', metadata: { spaceId, requestedSpace: app.spaceName } });

    const leads = await db.spaceRep.findMany({ where: { spaceId, role: 'lead' }, select: { userId: true } });
    await Promise.all([
      notify({ userId, kind: 'system', title: 'You are now a co-rep', detail: `Your rep application was approved: you're a co-rep of ${space.name}.`, href: '/dashboard' }),
      notifyMany(
        leads.map((l) => l.userId),
        { kind: 'system', title: 'New co-rep', detail: `Duevy approved ${user.name} as a co-rep of ${space.name}.`, href: '/dashboard/manage' },
      ),
    ]).catch((err) => console.error('[co-rep notify]', err));
    sendCoRepApprovedEmail(user.email, user.name, space.name).catch(console.error);
    await invalidate(ADMIN_OVERVIEW_CACHE_KEY);

    ok(res, { ...(await buildAdminRep({ ...user, role: 'rep', isRep: true, repApplicationStatus: 'approved' })), space: { id: space.id, name: space.name, role: 'co' } });
  },
);

adminRouter.post('/reps/:repId/reject', requireAdminPermission('userManagement'), validate(reasonSchema), async (req: Request, res: Response): Promise<void> => {
  const userId = req.params.repId as string;
  const { reason } = req.body as z.infer<typeof reasonSchema>;

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user || user.repApplicationStatus !== 'pending') {
    errors.conflict(res, 'NOT_PENDING', 'This account has no pending rep application');
    return;
  }

  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { repApplicationStatus: 'rejected' } }),
    db.repApplication.updateMany({ where: { userId }, data: { status: 'rejected', reviewNote: reason, reviewedAt: new Date() } }),
  ]);
  await writeAdminAudit(req, 'rep.reject', { target: userId, severity: 'warning', metadata: { reason } });
  sendRepRejectedEmail(user.email, user.name, reason).catch(console.error);
  await invalidate(ADMIN_OVERVIEW_CACHE_KEY);
  res.status(204).end();
});

adminRouter.post('/reps/:repId/suspend', requireAdminPermission('userManagement'), validate(reasonSchema), async (req: Request, res: Response): Promise<void> => {
  const userId = req.params.repId as string;
  const { reason } = req.body as z.infer<typeof reasonSchema>;
  const updated = await db.user.updateMany({ where: { id: userId, isRep: true }, data: { isSuspended: true, suspendedReason: reason } });
  if (updated.count === 0) {
    errors.notFound(res, 'Rep not found');
    return;
  }
  await Promise.all([
    db.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    writeAdminAudit(req, 'rep.suspend', { target: userId, severity: 'warning', metadata: { reason } }),
  ]);
  res.status(204).end();
});

adminRouter.post('/reps/:repId/reinstate', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const userId = req.params.repId as string;
  await db.user.updateMany({ where: { id: userId }, data: { isSuspended: false, suspendedReason: null } });
  await writeAdminAudit(req, 'rep.reinstate', { target: userId });
  res.status(204).end();
});

async function setPayoutFreeze(req: Request, res: Response, frozen: boolean, reason?: string): Promise<void> {
  const userId = req.params.repId as string;
  const reps = await db.spaceRep.findMany({ where: { userId, role: 'lead' }, select: { spaceId: true } });
  if (reps.length === 0) {
    errors.notFound(res, 'Rep leads no spaces');
    return;
  }
  await db.space.updateMany({
    where: { id: { in: reps.map((r) => r.spaceId) } },
    data: { payoutsFrozen: frozen, frozenReason: frozen ? reason : null },
  });
  await writeAdminAudit(req, frozen ? 'rep.freeze_payouts' : 'rep.unfreeze_payouts', { target: userId, severity: frozen ? 'warning' : 'info', metadata: { reason: reason ?? null } });
  res.status(204).end();
}

adminRouter.post('/reps/:repId/freeze-payouts', requireAdminPermission('payouts'), validate(reasonSchema), async (req: Request, res: Response) => {
  await setPayoutFreeze(req, res, true, (req.body as z.infer<typeof reasonSchema>).reason);
});
adminRouter.post('/reps/:repId/unfreeze-payouts', requireAdminPermission('payouts'), async (req: Request, res: Response) => {
  await setPayoutFreeze(req, res, false);
});

// ===========================================================================
// §14.4 Spaces
// ===========================================================================
adminRouter.get('/spaces', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const kind = typeof req.query.type === 'string' ? req.query.type : undefined;
  const school = typeof req.query.school === 'string' ? req.query.school : undefined;

  const where: Prisma.SpaceWhereInput = {};
  if (kind && ['department', 'association', 'faculty', 'club'].includes(kind)) where.kind = kind as never;
  if (school) where.school = { contains: school, mode: 'insensitive' };
  if (q) where.OR = [{ name: { contains: q, mode: 'insensitive' } }, { short: { contains: q, mode: 'insensitive' } }];
  // ?account=missing|open: whether the space's own 9jaPay account exists.
  if (req.query.account === 'missing') {
    where.walletAccountNumber = null;
    where.isArchived = false;
  } else if (req.query.account === 'open') where.walletAccountNumber = { not: null };
  if (req.query.frozen === 'true') where.payoutsFrozen = true;

  const [total, spaces] = await Promise.all([
    db.space.count({ where }),
    db.space.findMany({ where, include: { _count: { select: { memberships: true } }, reps: { select: { userId: true } } }, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);

  const fins = await financialsBySpace(spaces.map((s) => s.id));
  const rows = spaces.map((s) => {
    const fin = fins.get(s.id);
    return {
      id: s.id,
      name: s.name,
      short: s.short,
      kind: s.kind,
      school: s.school,
      memberCount: s._count.memberships,
      collectedAmount: fin?.collected ?? 0,
      assignedRepIds: s.reps.map((r) => r.userId),
      isArchived: s.isArchived,
      payoutsFrozen: s.payoutsFrozen,
      withdrawalAuthMode: s.withdrawalAuthMode,
      withdrawalPinSet: !!s.withdrawalPinHash,
      withdrawalPinSetAt: s.withdrawalPinSetAt,
      withdrawalPinLocked: !!s.withdrawalPinLockedUntil && s.withdrawalPinLockedUntil > new Date(),
      withdrawalPinHoldUntil: s.withdrawalPinHoldUntil && s.withdrawalPinHoldUntil > new Date() ? s.withdrawalPinHoldUntil : null,
      frozenReason: s.frozenReason,
      // The ledger balance: owed to the space, wherever 9jaPay holds it.
      balance: Math.max(0, fin?.held ?? 0),
      // The space's own 9jaPay account (null until opened).
      account: s.walletAccountNumber ? { number: s.walletAccountNumber, bankName: s.walletBankName, name: s.walletAccountName } : null,
    };
  });
  ok(res, rows, 200, buildMeta(page, perPage, total));
});

// ---------------------------------------------------------------------------
// DELETE /admin/spaces/:spaceId/withdrawal-pin — clear the space's withdrawal
// security code (e.g. a compromised account). Admins never set or see codes:
// the lead rep sets a new one themselves, with their password, before the
// space can withdraw again.
// ---------------------------------------------------------------------------
adminRouter.delete(
  '/spaces/:spaceId/withdrawal-pin',
  requireAdminPermission('payouts'),
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.spaceId as string;
    const space = await db.space.findUnique({ where: { id }, select: { name: true, reps: { select: { userId: true } } } });
    if (!space) {
      errors.notFound(res, 'Space not found');
      return;
    }
    await db.space.update({ where: { id }, data: CLEARED_PIN });
    await writeAdminAudit(req, 'space.withdrawal_pin_cleared', { target: id, severity: 'critical' });
    await Promise.all(
      space.reps.map((r) =>
        notify({
          userId: r.userId,
          kind: 'system',
          title: 'Withdrawal security code cleared',
          detail: `Duevy cleared the withdrawal code for ${space.name}. The lead rep must set a new one on the Payout page before withdrawing.`,
          href: '/dashboard/payout',
        }),
      ),
    );
    ok(res, { withdrawalPinSet: false });
  },
);

const createSpaceSchema = z.object({
  name: z.string().min(2).max(120),
  short: z.string().min(2).max(6),
  kind: z.enum(['department', 'association', 'faculty', 'club']),
  school: z.string().min(2),
  faculty: z.string().optional(),
});

adminRouter.post('/spaces', requireAdminPermission('userManagement'), validate(createSpaceSchema), async (req: Request, res: Response): Promise<void> => {
  const d = req.body as z.infer<typeof createSpaceSchema>;
  let joinCode = generateJoinCode(d.short);
  for (let i = 0; i < 5; i++) {
    if (!(await db.space.findUnique({ where: { joinCode } }))) break;
    joinCode = generateJoinCode(d.short);
  }
  const space = await db.space.create({ data: { name: d.name, short: d.short, kind: d.kind, school: d.school, faculty: d.faculty, joinCode } });
  openSpaceAccountInBackground(space.id);
  await writeAdminAudit(req, 'space.create', { target: space.id, metadata: { name: d.name } });
  ok(res, { id: space.id, name: space.name, short: space.short, kind: space.kind, school: space.school, joinCode: space.joinCode }, 201);
});

const patchSpaceSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  short: z.string().min(2).max(6).optional(),
  kind: z.enum(['department', 'association', 'faculty', 'club']).optional(),
  school: z.string().min(2).optional(),
  faculty: z.string().optional(),
});

adminRouter.patch('/spaces/:spaceId', requireAdminPermission('userManagement'), validate(patchSpaceSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.spaceId as string;
  const d = req.body as z.infer<typeof patchSpaceSchema>;
  if (Object.keys(d).length === 0) {
    errors.validation(res, [{ field: 'body', issue: 'at least one field is required' }]);
    return;
  }
  const exists = await db.space.findUnique({ where: { id } });
  if (!exists) {
    errors.notFound(res, 'Space not found');
    return;
  }
  const space = await db.space.update({ where: { id }, data: d });
  // The bank account carries the space's name.
  if (d.name !== undefined && d.name !== exists.name) renameSpaceAccountInBackground(id);
  await writeAdminAudit(req, 'space.update', { target: id, metadata: { fields: Object.keys(d) } });
  ok(res, { id: space.id, name: space.name, short: space.short, kind: space.kind, school: space.school, faculty: space.faculty });
});

const assignRepSchema = z.object({ userId: z.string().min(1), role: z.enum(['lead', 'co']) });

// A lead rep can withdraw the space's balance, so this needs payout authority too.
adminRouter.post('/spaces/:spaceId/assign-rep', requireAdminPermission('userManagement'), requireAdminPermission('payouts'), validate(assignRepSchema), async (req: Request, res: Response): Promise<void> => {
  const spaceId = req.params.spaceId as string;
  const { userId, role } = req.body as z.infer<typeof assignRepSchema>;

  const [space, user] = await Promise.all([db.space.findUnique({ where: { id: spaceId } }), db.user.findUnique({ where: { id: userId } })]);
  if (!space) {
    errors.notFound(res, 'Space not found');
    return;
  }
  if (!user) {
    errors.notFound(res, 'User not found');
    return;
  }
  if (userId === ((req as AuthenticatedRequest).user.sub as string)) {
    errors.forbidden(res, 'Admins cannot assign themselves as a rep');
    return;
  }
  if (user.isSuspended || user.isDeactivated) {
    errors.conflict(res, 'USER_INACTIVE', 'Suspended or deactivated users cannot be assigned as reps');
    return;
  }

  const referralCode = user.referralCode ?? (await generateReferralCode(user.name));
  const demotedLeadIds = await db.$transaction(
    async (tx) => {
      // A space has exactly one lead: assigning a new one demotes the old.
      let demoted: string[] = [];
      if (role === 'lead') {
        const others = await tx.spaceRep.findMany({ where: { spaceId, role: 'lead', userId: { not: userId } }, select: { userId: true } });
        demoted = others.map((o) => o.userId);
        if (demoted.length) {
          await tx.spaceRep.updateMany({ where: { spaceId, role: 'lead', userId: { in: demoted } }, data: { role: 'co', isSignatory: false } });
        }
        // A new lead sets their own withdrawal code; the old one dies with the handover.
        const current = await tx.spaceRep.findUnique({ where: { userId_spaceId: { userId, spaceId } }, select: { role: true } });
        if (current?.role !== 'lead') await tx.space.update({ where: { id: spaceId }, data: CLEARED_PIN });
      }
      await tx.spaceRep.upsert({
        where: { userId_spaceId: { userId, spaceId } },
        update: { role, ...(role === 'lead' ? { isSignatory: false } : {}) },
        create: { userId, spaceId, role },
      });
      await tx.spaceMembership.upsert({ where: { userId_spaceId: { userId, spaceId } }, update: {}, create: { userId, spaceId, kind: 'member' } });
      // Attaching a rep promotes the account.
      await tx.user.update({ where: { id: userId }, data: { role: user.role === 'admin' ? 'admin' : 'rep', isRep: true, repApplicationStatus: 'approved', referralCode } });
      return demoted;
    },
    { timeout: 20_000 },
  );
  if (demotedLeadIds.length) {
    // A withdrawal still waiting for signatures would pay out of the old lead's account.
    const waiting = await db.payout.findMany({ where: { spaceId, status: 'awaiting_approval' }, select: { id: true } });
    for (const p of waiting) await cancelPayout(p.id, 'the lead rep changed');
  }
  await writeAdminAudit(req, 'space.assign_rep', {
    target: spaceId,
    severity: role === 'lead' ? 'critical' : 'warning',
    metadata: { userId, role, demotedLeadIds },
  });
  ok(res, { userId, spaceId, role }, 201);
});

adminRouter.post('/spaces/:spaceId/archive', requireAdminPermission('userManagement'), validate(reasonSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.spaceId as string;
  const { reason } = req.body as z.infer<typeof reasonSchema>;
  const updated = await db.space.updateMany({ where: { id }, data: { isArchived: true, archivedAt: new Date(), archivedReason: reason } });
  if (updated.count === 0) {
    errors.notFound(res, 'Space not found');
    return;
  }
  await writeAdminAudit(req, 'space.archive', { target: id, severity: 'warning', metadata: { reason } });
  res.status(204).end();
});

// ===========================================================================
// §14.5 Transactions oversight
// ===========================================================================
function adminTxnType(type: string): string {
  return { topup: 'deposit', due: 'dues_payment', withdrawal: 'payout' }[type] ?? type;
}

// Admin-facing type names, alongside the raw TxnType values.
const ADMIN_TXN_TYPES: Record<string, TxnType> = { deposit: 'topup', dues_payment: 'due', payout: 'withdrawal', refund: 'refund' };

const transactionsQuerySchema = z.object({
  type: optionalQuery(z.string().transform((t, ctx) => {
    const mapped = ADMIN_TXN_TYPES[t] ?? (Object.values(TxnType).includes(t as TxnType) ? (t as TxnType) : undefined);
    if (!mapped) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'unknown transaction type' });
    return mapped as TxnType;
  })),
  status: optionalQuery(z.nativeEnum(TxnStatus)),
  from: optionalQuery(z.coerce.date()),
  to: optionalQuery(z.coerce.date()),
});

adminRouter.get('/transactions', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const query = parseQuery(req, res, transactionsQuerySchema);
  if (!query) return;
  const where: Prisma.TransactionWhereInput = {};
  if (query.type) where.type = query.type;
  if (query.status) where.status = query.status;
  if (typeof req.query.spaceId === 'string') where.spaceId = req.query.spaceId;
  if (typeof req.query.userId === 'string') where.userId = req.query.userId;
  if (query.from || query.to) where.createdAt = { gte: query.from, lte: query.to };
  if (q) where.OR = [{ reference: { contains: q, mode: 'insensitive' } }, { user: { name: { contains: q, mode: 'insensitive' } } }, { user: { email: { contains: q, mode: 'insensitive' } } }];

  const [total, rows] = await Promise.all([
    db.transaction.count({ where }),
    db.transaction.findMany({
      where,
      include: { user: { select: { name: true, email: true } }, refunds: { select: { amount: true } } },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
  ]);

  const spaceIds = [...new Set(rows.map((r) => r.spaceId).filter(Boolean) as string[])];
  const spaces = await db.space.findMany({ where: { id: { in: spaceIds } }, select: { id: true, name: true } });
  const spaceName = new Map(spaces.map((s) => [s.id, s.name]));

  ok(
    res,
    rows.map((t) => {
      const refundedTotal = t.refunds.reduce((s, r) => s + r.amount, 0);
      const fullyRefunded = t.type !== 'refund' && refundedTotal > 0 && refundedTotal >= Math.abs(t.amount);
      return {
        ...serializeTransaction(t),
        type: adminTxnType(t.type),
        status: fullyRefunded ? 'refunded' : t.status,
        refundOfTxnId: t.refundOfTxnId,
        userName: t.user.name,
        userEmail: t.user.email,
        spaceName: t.spaceId ? spaceName.get(t.spaceId) ?? null : null,
      };
    }),
    200,
    buildMeta(page, perPage, total),
  );
});

const refundSchema = z.object({ amount: z.number().int().positive().optional(), reason: z.string().min(1).max(500) });

adminRouter.post('/transactions/:txnId/refund', requireAdminPermission('overrides'), validate(refundSchema), async (req: Request, res: Response): Promise<void> => {
  const { amount, reason } = req.body as z.infer<typeof refundSchema>;
  const original = await db.transaction.findUnique({ where: { id: req.params.txnId as string } });
  if (!original) {
    errors.notFound(res, 'Transaction not found');
    return;
  }
  if (original.type === 'refund') {
    errors.conflict(res, 'NOT_REFUNDABLE', 'Refund transactions cannot themselves be refunded');
    return;
  }
  if (original.status !== 'completed') {
    errors.conflict(res, 'NOT_REFUNDABLE', 'Only completed transactions can be refunded');
    return;
  }

  const alreadyRefunded = await db.transaction.aggregate({
    where: { refundOfTxnId: original.id },
    _sum: { amount: true },
  });
  const refundable = Math.abs(original.amount) - (alreadyRefunded._sum.amount ?? 0);
  if (refundable <= 0) {
    errors.conflict(res, 'ALREADY_REFUNDED', 'This transaction has already been fully refunded');
    return;
  }

  const refundAmount = amount ?? refundable;
  if (refundAmount > refundable) {
    errors.validation(res, [{ field: 'amount', issue: 'exceeds the remaining refundable amount' }]);
    return;
  }

  // Refunds are out of the MVP scope: an admin settles them with the payer
  // off-platform. The validation above stays so the endpoint's contract holds.
  fail(res, 501, 'REFUND_NOT_SUPPORTED', 'Refunds are not yet supported — process manually with the payer for now');
});

// ---------------------------------------------------------------------------
// Manual credit — fixes a payment that genuinely happened (e.g. a webhook
// that never landed) but never got recorded, so it doesn't show as paid.
// Unlike refund, this has no prior Transaction to act on: it creates one, plus
// the DuePayment and LedgerEntry a normal successful payment would have
// produced, tagged as a manual override for auditability (§ ledger, admin
// manual-credit tool).
// ---------------------------------------------------------------------------
const manualCreditSchema = z.object({
  userId: z.string().min(1),
  reference: z.string().min(1).max(60).optional(),
  reason: z.string().min(1).max(500),
});

adminRouter.post(
  '/dues/:dueId/credit',
  requireAdminPermission('overrides'),
  validate(manualCreditSchema),
  async (req: Request, res: Response): Promise<void> => {
    const { userId, reference: suppliedReference, reason } = req.body as z.infer<typeof manualCreditSchema>;
    const due = await db.due.findUnique({
      where: { id: req.params.dueId as string },
      include: { space: { select: { id: true, name: true, collectionFeeBps: true } } },
    });
    if (!due) {
      errors.notFound(res, 'Due not found');
      return;
    }

    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user) {
      errors.notFound(res, 'User not found');
      return;
    }

    // Only a member of the due's space can owe (and so be credited for) it.
    const membership = await db.spaceMembership.findUnique({
      where: { userId_spaceId: { userId, spaceId: due.spaceId } },
    });
    if (!membership) {
      fail(res, 422, 'NOT_A_MEMBER', "This user isn't a member of the due's space");
      return;
    }

    const existing = await db.duePayment.findUnique({
      where: { userId_dueId: { userId, dueId: due.id } },
    });
    if (existing) {
      errors.conflict(res, 'DUE_ALREADY_PAID', 'This due has already been settled for this user');
      return;
    }

    // Credited the same way a real collection would be. Student-borne: the
    // student paid face + fee, the space gets the full face. Space-borne: the
    // student paid only the face, the space absorbs the fee (credited face − fee).
    // This puts money on the space's ledger that the provider may not hold for
    // it, so it is only for a payment that demonstrably happened (audited as critical).
    const studentBears = due.feePayer === 'student';
    const feeBps = feeBpsForSpace(due.space);
    const charge = computeChargeFor(due.amount, studentBears, feeBps);
    const fullFee = checkoutFee(due.amount, feeBps);
    const netToSpace = due.amount - (studentBears ? 0 : fullFee);
    const reference = suppliedReference ?? generateReference('MAN');
    const actorId = (req as AuthenticatedRequest).user.sub as string;

    let transaction;
    try {
      transaction = await db.$transaction(async (tx) => {
        const txn = await tx.transaction.create({
          data: {
            userId,
            type: 'due',
            title: due.title,
            detail: due.space.name,
            amount: -charge.total,
            method: 'Manual (admin)',
            status: 'completed',
            reference,
            spaceId: due.spaceId,
          },
        });
        const duePayment = await tx.duePayment.create({
          data: {
            userId,
            dueId: due.id,
            txnId: txn.id,
            reference,
            amountPaid: charge.total,
            processingFee: 0,
            duevyFee: fullFee,
            netToSpace,
          },
        });
        await lockSpace(tx, due.spaceId);
        await appendLedgerEntry(tx, {
          spaceId: due.spaceId,
          dueId: due.id,
          txnId: txn.id,
          duePaymentId: duePayment.id,
          type: 'manual_credit',
          direction: 'credit',
          amountKobo: netToSpace,
          grossKobo: charge.total,
          feeKobo: fullFee,
          netKobo: netToSpace,
          reference,
          description: reason,
          actorId,
        });
        return txn;
      });
    } catch (err) {
      // A duplicate reference, or a concurrent credit for the same user and due.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = String((err.meta as { target?: unknown } | undefined)?.target ?? '');
        if (target.includes('reference')) errors.conflict(res, 'DUPLICATE_REFERENCE', 'A transaction with this reference already exists');
        else errors.conflict(res, 'DUE_ALREADY_PAID', 'This due has already been settled for this user');
        return;
      }
      throw err;
    }

    await Promise.all([
      writeAdminAudit(req, 'due.manual_credit', {
        target: due.id,
        severity: 'critical',
        metadata: { userId, amount: charge.total, reason, reference },
      }),
      notify({
        userId,
        kind: 'payment_received',
        title: 'Payment recorded',
        detail: `${due.title} was marked as paid by an admin.`,
        href: '/dashboard/dues',
      }).catch(() => {}),
    ]);

    ok(res, serializeTransaction(transaction), 201);
  },
);

// ===========================================================================
// §14.6 Disputes
// ===========================================================================
const disputesQuerySchema = z.object({
  status: optionalQuery(z.nativeEnum(DisputeStatus)),
  type: optionalQuery(z.nativeEnum(DisputeType)),
});

adminRouter.get('/disputes', requireAdminPermission('disputes'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const query = parseQuery(req, res, disputesQuerySchema);
  if (!query) return;
  const where: Prisma.DisputeWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.type) where.type = query.type;
  if (q) where.OR = [{ openedByName: { contains: q, mode: 'insensitive' } }, { openedByEmail: { contains: q, mode: 'insensitive' } }, { txnReference: { contains: q, mode: 'insensitive' } }];

  const [total, disputes] = await Promise.all([
    db.dispute.count({ where }),
    db.dispute.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);
  ok(res, disputes.map(serializeDispute), 200, buildMeta(page, perPage, total));
});

adminRouter.post('/disputes/:id/claim', requireAdminPermission('disputes'), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id as string;
  const dispute = await db.dispute.findUnique({ where: { id } });
  if (!dispute) {
    errors.notFound(res, 'Dispute not found');
    return;
  }
  if (dispute.status === 'resolved') {
    errors.conflict(res, 'DISPUTE_RESOLVED', 'This dispute is already resolved');
    return;
  }
  const updated = await db.dispute.update({ where: { id }, data: { status: 'under_review', claimedById: (req as AuthenticatedRequest).user.sub as string } });
  await writeAdminAudit(req, 'dispute.claim', { target: id });
  ok(res, serializeDispute(updated));
});

const resolveDisputeSchema = z.object({ resolution: z.enum(['upheld', 'rejected']), note: z.string().min(1).max(1000), refundTxnId: z.string().optional() });

adminRouter.post('/disputes/:id/resolve', requireAdminPermission('disputes'), validate(resolveDisputeSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id as string;
  const { resolution, note, refundTxnId } = req.body as z.infer<typeof resolveDisputeSchema>;
  const dispute = await db.dispute.findUnique({ where: { id } });
  if (!dispute) {
    errors.notFound(res, 'Dispute not found');
    return;
  }
  if (refundTxnId && !(await db.transaction.findUnique({ where: { id: refundTxnId }, select: { id: true } }))) {
    fail(res, 422, 'REFUND_TXN_NOT_FOUND', 'The refund transaction does not exist');
    return;
  }
  // Conditional update so two admins can't both resolve the same dispute.
  const resolved = await db.dispute.updateMany({
    where: { id, status: { not: 'resolved' } },
    data: { status: 'resolved', resolution: `${resolution}: ${note}`, refundTxnId, resolvedAt: new Date() },
  });
  if (resolved.count === 0) {
    errors.conflict(res, 'DISPUTE_RESOLVED', 'This dispute is already resolved');
    return;
  }
  const updated = await db.dispute.findUniqueOrThrow({ where: { id } });
  await Promise.all([
    writeAdminAudit(req, 'dispute.resolve', { target: id, severity: 'warning', metadata: { resolution, note } }),
    notify({ userId: dispute.openedById, kind: 'system', title: 'Dispute resolved', detail: `Your dispute was ${resolution}. ${note}`, href: '/dashboard' }).catch(() => {}),
  ]);
  ok(res, serializeDispute(updated));
});

// ===========================================================================
// Product feedback (POST /feedback) — the admin inbox
// ===========================================================================
adminRouter.get('/feedback', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const where: Prisma.FeedbackWhereInput = {};
  if (req.query.status === 'new' || req.query.status === 'resolved') where.status = req.query.status;
  if (req.query.category === 'bug' || req.query.category === 'idea' || req.query.category === 'other') where.category = req.query.category;
  if (q) {
    where.OR = [
      { message: { contains: q, mode: 'insensitive' } },
      { userName: { contains: q, mode: 'insensitive' } },
      { userEmail: { contains: q, mode: 'insensitive' } },
    ];
  }

  const [total, rows, unresolved] = await Promise.all([
    db.feedback.count({ where }),
    db.feedback.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
    db.feedback.count({ where: { status: 'new' } }),
  ]);
  ok(res, rows.map(serializeFeedback), 200, { ...buildMeta(page, perPage, total), unresolved });
});

const resolveFeedbackSchema = z.object({ note: z.string().trim().max(1000).optional() });

adminRouter.post('/feedback/:id/resolve', requireAdminPermission('userManagement'), validate(resolveFeedbackSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id as string;
  const { note } = req.body as z.infer<typeof resolveFeedbackSchema>;
  const existing = await db.feedback.findUnique({ where: { id } });
  if (!existing) {
    errors.notFound(res, 'Feedback not found');
    return;
  }
  const updated = await db.feedback.update({
    where: { id },
    data: { status: 'resolved', adminNote: note || null, resolvedAt: new Date(), resolvedById: (req as AuthenticatedRequest).user.sub as string },
  });
  await writeAdminAudit(req, 'feedback.resolve', { target: id, metadata: note ? { note } : undefined });
  ok(res, serializeFeedback(updated));
});

adminRouter.post('/feedback/:id/reopen', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id as string;
  const existing = await db.feedback.findUnique({ where: { id } });
  if (!existing) {
    errors.notFound(res, 'Feedback not found');
    return;
  }
  const updated = await db.feedback.update({ where: { id }, data: { status: 'new', resolvedAt: null, resolvedById: null } });
  await writeAdminAudit(req, 'feedback.reopen', { target: id });
  ok(res, serializeFeedback(updated));
});

// ===========================================================================
// §14.7 Polls oversight
// ===========================================================================
adminRouter.get('/polls', async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const query = parseQuery(req, res, z.object({ status: optionalQuery(z.nativeEnum(PollStatus)) }));
  if (!query) return;
  const where: Prisma.PollWhereInput = {};
  if (query.status) where.status = query.status;
  if (q) where.title = { contains: q, mode: 'insensitive' };

  const [total, polls] = await Promise.all([
    db.poll.count({ where }),
    db.poll.findMany({ where, include: { space: { select: { name: true } } }, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);
  ok(
    res,
    polls.map((p) => ({ id: p.id, title: p.title, status: p.status, space: p.space.name, paid: p.paid, totalVotes: p.totalVotes, revenue: p.revenue, deadline: p.deadline.toISOString(), createdAt: p.createdAt.toISOString() })),
    200,
    buildMeta(page, perPage, total),
  );
});

adminRouter.post('/polls/:pollId/close', requireAdminPermission('overrides'), validate(reasonSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.pollId as string;
  const { reason } = req.body as z.infer<typeof reasonSchema>;
  const poll = await db.poll.findUnique({ where: { id } });
  if (!poll) {
    errors.notFound(res, 'Poll not found');
    return;
  }
  await db.poll.update({ where: { id }, data: { status: 'closed', closedAt: new Date() } });
  await writeAdminAudit(req, 'poll.force_close', { target: id, severity: 'warning', metadata: { reason } });
  res.status(204).end();
});

// ===========================================================================
// §14.8 Referral integrity
// ===========================================================================
adminRouter.get('/referrals/summaries', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);

  const grouped = await db.referral.groupBy({ by: ['referrerId'], _count: { _all: true }, _sum: { reward: true } });
  const total = grouped.length;
  const pageSlice = grouped.slice(skip, skip + take);

  const referrerIds = pageSlice.map((g) => g.referrerId);
  const [referrers, joinedGroups] = await Promise.all([
    db.user.findMany({ where: { id: { in: referrerIds } }, select: { id: true, name: true, email: true } }),
    db.referral.groupBy({ by: ['referrerId'], where: { referrerId: { in: referrerIds }, status: { in: ['joined', 'paid'] } }, _count: { _all: true } }),
  ]);
  const byId = new Map(referrers.map((u) => [u.id, u]));
  const joinedBy = new Map(joinedGroups.map((g) => [g.referrerId, g._count._all]));

  const rows = pageSlice.map((g) => {
    const joined = joinedBy.get(g.referrerId) ?? 0;
    const invited = g._count._all;
    // Simple heuristic: a low join-through rate on many invites looks riskier.
    const ratio = invited > 0 ? joined / invited : 0;
    const riskTier = invited >= 10 && ratio < 0.2 ? 'high' : invited >= 5 && ratio < 0.4 ? 'medium' : 'low';
    const u = byId.get(g.referrerId);
    return {
      userId: g.referrerId,
      userName: u?.name ?? 'Unknown',
      email: u?.email ?? '',
      invited,
      joined,
      earned: g._sum.reward ?? 0,
      riskTier,
    };
  });
  ok(res, rows, 200, buildMeta(page, perPage, total));
});

adminRouter.get('/referrals/flags', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const where: Prisma.ReferralFlagWhereInput = {};
  if (status && ['pending', 'paid', 'voided', 'clawed_back'].includes(status)) where.status = status as never;

  const [total, flags] = await Promise.all([
    db.referralFlag.count({ where }),
    db.referralFlag.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);

  ok(
    res,
    flags.map((f) => ({
      id: f.id,
      referrer: f.referrerName,
      referred: f.referredName,
      label: f.label,
      description: f.description,
      amount: f.amount,
      status: f.status,
      date: f.createdAt.toISOString(),
    })),
    200,
    buildMeta(page, perPage, total),
  );
});

const resolveFlagSchema = z.object({ action: z.enum(['approve', 'void', 'claw_back']), note: z.string().max(500).optional() });

adminRouter.post('/referrals/flags/:flagId/resolve', requireAdminPermission('overrides'), validate(resolveFlagSchema), async (req: Request, res: Response): Promise<void> => {
  const id = req.params.flagId as string;
  const { action, note } = req.body as z.infer<typeof resolveFlagSchema>;
  const statusMap = { approve: 'paid', void: 'voided', claw_back: 'clawed_back' } as const;

  const flag = await db.referralFlag.findUnique({ where: { id } });
  if (!flag) {
    errors.notFound(res, 'Flag not found');
    return;
  }
  const updated = await db.referralFlag.update({ where: { id }, data: { status: statusMap[action], note, resolvedAt: new Date() } });
  await writeAdminAudit(req, 'referral_flag.resolve', { target: id, severity: 'warning', metadata: { action, note: note ?? null } });
  ok(res, { id: updated.id, status: updated.status });
});

// ===========================================================================
// §14.9 Audit logs & roles
// ===========================================================================
const auditLogsQuerySchema = z.object({ from: optionalQuery(z.coerce.date()), to: optionalQuery(z.coerce.date()) });

adminRouter.get('/audit-logs', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const query = parseQuery(req, res, auditLogsQuerySchema);
  if (!query) return;
  const where: Prisma.AdminAuditLogWhereInput = {};
  if (typeof req.query.severity === 'string') where.severity = req.query.severity;
  if (typeof req.query.actorId === 'string') where.actorId = req.query.actorId;
  if (query.from || query.to) where.createdAt = { gte: query.from, lte: query.to };

  const [total, logs] = await Promise.all([
    db.adminAuditLog.count({ where }),
    db.adminAuditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);
  ok(res, logs.map(serializeAdminAuditLog), 200, buildMeta(page, perPage, total));
});

const ROLE_KEYS = ['super_admin', 'compliance_officer', 'support_lead'] as const;

adminRouter.get('/roles', requireAdminPermission('userManagement'), async (_req: Request, res: Response): Promise<void> => {
  const rows = await Promise.all(
    ROLE_KEYS.map(async (role) => {
      const [userCount, sample] = await Promise.all([
        db.user.count({ where: { adminSubRole: role } }),
        db.adminPermission.findFirst({ where: { user: { adminSubRole: role } } }),
      ]);
      // Flat shape: the dashboard reads `row.userManagement` etc. directly, and
      // the PUT below takes the same flat body.
      return {
        role,
        userCount,
        userManagement: sample?.userManagement ?? false,
        payouts: sample?.payouts ?? false,
        disputes: sample?.disputes ?? false,
        overrides: sample?.overrides ?? false,
      };
    }),
  );
  ok(res, rows);
});

const rolePermsSchema = z.object({
  userManagement: z.boolean(),
  payouts: z.boolean(),
  disputes: z.boolean(),
  overrides: z.boolean(),
});

adminRouter.put('/roles/:role', requireSuperAdmin(), validate(rolePermsSchema), async (req: Request, res: Response): Promise<void> => {
  const role = req.params.role as string;
  if (!ROLE_KEYS.includes(role as never)) {
    errors.notFound(res, 'Unknown role');
    return;
  }
  const perms = req.body as z.infer<typeof rolePermsSchema>;
  const admins = await db.user.findMany({ where: { adminSubRole: role as never }, select: { id: true } });
  await db.$transaction(
    admins.map((a) => db.adminPermission.upsert({ where: { userId: a.id }, update: perms, create: { userId: a.id, ...perms } })),
  );
  await writeAdminAudit(req, 'roles.update', { target: role, severity: 'critical', metadata: perms });
  ok(res, { role, userCount: admins.length, ...perms });
});

// ---------------------------------------------------------------------------
// Admins — the people who hold an admin role, added by email.
// ---------------------------------------------------------------------------

/** The admin roster the settings page lists. */
adminRouter.get('/admins', requireAdminPermission('userManagement'), async (_req: Request, res: Response): Promise<void> => {
  const admins = await db.user.findMany({
    where: { role: 'admin', adminSubRole: { not: null } },
    select: { id: true, name: true, email: true, avatarUrl: true, adminSubRole: true, createdAt: true, isSuspended: true, isDeactivated: true },
    orderBy: { createdAt: 'asc' },
  });
  ok(
    res,
    admins.map((a) => ({
      id: a.id,
      name: a.name,
      email: a.email,
      avatarUrl: a.avatarUrl,
      subRole: a.adminSubRole,
      suspended: a.isSuspended || a.isDeactivated,
      createdAt: a.createdAt.toISOString(),
    })),
  );
});

const addAdminSchema = z.object({
  email: z.string().trim().email().max(254).transform((e) => e.toLowerCase()),
  subRole: z.enum(ROLE_KEYS),
});

// Grant an existing account an admin role by their email. Super-admin only, so
// it sits behind the same guard as changing a role's permissions. A new admin
// inherits their tier's current permissions; the Roles tab adjusts them after.
adminRouter.post('/admins', requireSuperAdmin(), validate(addAdminSchema), async (req: Request, res: Response): Promise<void> => {
  const { email, subRole } = req.body as z.infer<typeof addAdminSchema>;

  const user = await db.user.findUnique({
    where: { email },
    select: { id: true, name: true, email: true, role: true, isGuest: true, isSuspended: true, isDeactivated: true },
  });
  if (!user) {
    fail(res, 404, 'USER_NOT_FOUND', 'No Duevy account uses this email. Ask them to sign up first, then add them.');
    return;
  }
  if (user.isGuest) {
    fail(res, 409, 'NOT_A_FULL_ACCOUNT', 'This email has only paid as a guest. They need to finish creating their account first.');
    return;
  }
  if (user.isSuspended || user.isDeactivated) {
    fail(res, 409, 'ACCOUNT_INACTIVE', 'This account is suspended or deactivated.');
    return;
  }

  // Seed the new admin's permissions from their tier's current settings, so
  // they match the other admins on that role straight away. Read before the
  // write; a brand-new tier has no sample and starts with nothing.
  const sample = await db.adminPermission.findFirst({ where: { user: { adminSubRole: subRole } } });
  const seed = {
    userManagement: sample?.userManagement ?? false,
    payouts: sample?.payouts ?? false,
    disputes: sample?.disputes ?? false,
    overrides: sample?.overrides ?? false,
  };

  await db.$transaction([
    db.user.update({ where: { id: user.id }, data: { role: 'admin', adminSubRole: subRole } }),
    // Leave an existing admin's permissions as they are; only seed a new row.
    db.adminPermission.upsert({ where: { userId: user.id }, update: {}, create: { userId: user.id, ...seed } }),
  ]);

  await writeAdminAudit(req, 'admins.add', { target: email, severity: 'critical', metadata: { subRole, wasAdmin: user.role === 'admin' } });
  ok(res, { id: user.id, name: user.name, email: user.email, subRole }, user.role === 'admin' ? 200 : 201);
});

// ===========================================================================
// §14.9 Reports — built by services/reports.service.ts from the 9jaPay-era
// records (checkouts, space ledgers, payouts, sweeps, direct deposits).
// ===========================================================================
/** One CSV cell. Text that a spreadsheet would run as a formula is prefixed with ' first. */
function csvCell(c: string | number | null): string {
  if (c === null) return '';
  let v = String(c);
  if (typeof c === 'string' && /^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function reportCsv(table: ReportTable): string {
  const line = (cells: (string | number | null)[]) =>
    cells.map((c, i) => csvCell(typeof c === 'number' ? formatCell(c, table.columns[i]?.kind) : c)).join(',');
  return [
    // A UTF-8 BOM so Excel reads ₦ and accented names correctly.
    '﻿' + csvCell(`Duevy - ${table.title}`),
    ...table.subtitle.map((s) => csvCell(s)),
    '',
    line(table.columns.map((c) => c.label)),
    ...table.rows.map(line),
    ...(table.totals ? [line(table.totals)] : []),
  ].join('\r\n');
}

function serializeReport(r: Report & { space?: { name: string } | null }) {
  return {
    id: r.id,
    name: `${SCOPE_TITLES[r.scope]} (${lagosDate(r.fromDate)} – ${lagosDate(r.toDate)})`,
    scope: r.scope,
    format: r.format,
    // Report expiry is checked at download; reflect it here too.
    status: r.status === 'ready' && r.expiresAt && r.expiresAt < new Date() ? 'expired' : r.status,
    /** Lagos calendar dates, inclusive. */
    from: lagosDate(r.fromDate),
    to: lagosDate(r.toDate),
    spaceId: r.spaceId,
    spaceName: r.space?.name ?? null,
    generatedAt: r.generatedAt?.toISOString() ?? null,
    expiresAt: r.expiresAt?.toISOString() ?? null,
    fileSize: r.fileSize,
    downloadUrl: r.downloadUrl,
    createdAt: r.createdAt.toISOString(),
  };
}

const MAX_REPORT_DAYS = 366;
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date as YYYY-MM-DD');

const createReportSchema = z
  .object({
    scope: z.enum(['financial_summary', 'space_collection', 'rep_performance', 'full_ledger']),
    format: z.enum(['csv', 'pdf']),
    // Lagos calendar days, both inclusive. A full ISO timestamp is cut to its date.
    from: z.preprocess((v) => (typeof v === 'string' ? v.slice(0, 10) : v), ymd),
    to: z.preprocess((v) => (typeof v === 'string' ? v.slice(0, 10) : v), ymd),
    spaceId: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().optional()),
  })
  .refine((d) => d.to >= d.from, { message: 'must be on or after from', path: ['to'] })
  .refine((d) => (lagosDayStart(d.to).getTime() - lagosDayStart(d.from).getTime()) / 86_400_000 < MAX_REPORT_DAYS, {
    message: `range cannot exceed ${MAX_REPORT_DAYS} days`,
    path: ['to'],
  });

adminRouter.post('/reports', requireAdminPermission('userManagement'), validate(createReportSchema), async (req: Request, res: Response): Promise<void> => {
  const d = req.body as z.infer<typeof createReportSchema>;
  if (d.spaceId && !(await db.space.count({ where: { id: d.spaceId } }))) {
    errors.validation(res, [{ field: 'spaceId', issue: 'no space with this id' }]);
    return;
  }
  const now = new Date();

  // Generated on demand at download time, so it's ready at once.
  const created = await db.report.create({
    data: {
      requestedById: (req as AuthenticatedRequest).user.sub as string,
      scope: d.scope,
      format: d.format,
      status: 'ready',
      fromDate: lagosDayStart(d.from),
      toDate: lagosDayEnd(d.to),
      spaceId: d.spaceId,
      generatedAt: now,
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  const report = await db.report.update({
    where: { id: created.id },
    data: { downloadUrl: `${env.APP_BASE_URL}/v1/admin/reports/${created.id}/download` },
  });
  const space = d.spaceId ? await db.space.findUnique({ where: { id: d.spaceId }, select: { name: true } }) : null;

  await writeAdminAudit(req, 'report.generate', { target: report.id, metadata: { scope: d.scope, format: d.format, from: d.from, to: d.to, spaceId: d.spaceId ?? null } });
  res.status(201).json({ success: true, data: serializeReport({ ...report, space }) });
});

adminRouter.get('/reports', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const [total, reports] = await Promise.all([
    db.report.count(),
    db.report.findMany({ orderBy: { createdAt: 'desc' }, skip, take }),
  ]);
  const spaceIds = [...new Set(reports.map((r) => r.spaceId).filter((id): id is string => !!id))];
  const spaces = spaceIds.length ? await db.space.findMany({ where: { id: { in: spaceIds } }, select: { id: true, name: true } }) : [];
  const names = new Map(spaces.map((s) => [s.id, s]));
  ok(res, reports.map((r) => serializeReport({ ...r, space: r.spaceId ? names.get(r.spaceId) ?? null : null })), 200, buildMeta(page, perPage, total));
});

adminRouter.get('/reports/:id/download', requireAdminPermission('userManagement'), async (req: Request, res: Response): Promise<void> => {
  const report = await db.report.findUnique({ where: { id: req.params.id as string } });
  if (!report) {
    errors.notFound(res, 'Report not found');
    return;
  }
  if (report.expiresAt && report.expiresAt < new Date()) {
    await db.report.update({ where: { id: report.id }, data: { status: 'expired' } }).catch(() => {});
    errors.conflict(res, 'REPORT_EXPIRED', 'This report has expired. Generate it again.');
    return;
  }

  const table = await buildReport(report);
  const filename = `duevy-${report.scope.replace(/_/g, '-')}-${lagosDate(report.fromDate)}-to-${lagosDate(report.toDate)}`;

  if (report.format === 'pdf') {
    const pdf = await renderReportPdf(table);
    await db.report.update({ where: { id: report.id }, data: { fileSize: pdf.byteLength } }).catch(() => {});
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
    res.status(200).send(pdf);
    return;
  }

  const body = reportCsv(table);
  await db.report.update({ where: { id: report.id }, data: { fileSize: Buffer.byteLength(body) } }).catch(() => {});
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
  res.status(200).send(body);
});

// The payment rail is chosen by configuration (PAYMENT_PROVIDER), not at runtime;
// only the checkout mode is switchable (PUT /admin/settings/payments).
