import { Router, type Request, type Response } from 'express';
import { verifyPassword, hashPassword } from '../lib/password';
import { z } from 'zod';
import { type RepRole } from '@prisma/client';
import { db } from '../config/db';
import { env } from '../config/env';
import { generateId } from '../lib/id';
import { sendCoRepInviteEmail } from '../lib/email';
import { generateToken, hashToken } from '../lib/tokens';
import { getKycPolicy } from '../services/kycPolicy.service';
import { canCollect } from '../services/kyc.service';
import { CLEARED_PIN, cancelPayout } from '../services/withdrawal.service';
import { validate } from '../middleware/validate';
import { type AuthenticatedRequest } from '../middleware/auth';
import { requireSpaceRep } from '../middleware/requireRole';
import { ok, fail, errors } from '../lib/response';
import { parseListQuery, buildMeta } from '../lib/pagination';
import { serializeSpace, serializeStudent, serializeAuditLog } from '../lib/serializers';
import { writeAudit } from '../lib/audit';
import { logger } from '../lib/logger';
import { notify } from '../lib/notifications';
import { generateJoinCode } from '../lib/joincode';
import { generateReferralCode } from '../lib/referral';
import { getSpaceBalance, getSpaceLedgerSummary } from '../services/ledger.service';
import { PAYOUT_ACTIVE } from '../lib/stateMachine';

// Mounted at /spaces/:spaceId — mergeParams exposes spaceId to these handlers.
export const circleRouter = Router({ mergeParams: true });

function uid(req: Request): string {
  return (req as AuthenticatedRequest).user.sub as string;
}
function spaceId(req: Request): string {
  return req.params.spaceId as string;
}
async function actor(req: Request): Promise<{ id: string; name: string; role: RepRole | null }> {
  const id = uid(req);
  const u = await db.user.findUnique({ where: { id }, select: { name: true } });
  const role = (req as AuthenticatedRequest).spaceRep?.role ?? null;
  return { id, name: u?.name ?? 'Rep', role };
}

// ---------------------------------------------------------------------------
// GET /members — paginated + searchable roster (§5.1)
// ---------------------------------------------------------------------------
circleRouter.get('/members', requireSpaceRep(), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take, q } = parseListQuery(req);
  const sid = spaceId(req);

  const where = {
    spaceId: sid,
    ...(q
      ? {
          user: {
            OR: [
              { name: { contains: q, mode: 'insensitive' as const } },
              { matricNo: { contains: q, mode: 'insensitive' as const } },
              { email: { contains: q, mode: 'insensitive' as const } },
            ],
          },
        }
      : {}),
  };

  const [total, memberships] = await Promise.all([
    db.spaceMembership.count({ where }),
    db.spaceMembership.findMany({
      where,
      include: { user: { select: { id: true, name: true, matricNo: true, level: true, email: true, phone: true } } },
      orderBy: { joinedAt: 'desc' },
      skip,
      take,
    }),
  ]);

  ok(
    res,
    memberships.map((m) => serializeStudent(m.user, m.joinedAt)),
    200,
    buildMeta(page, perPage, total),
  );
});

// ---------------------------------------------------------------------------
// DELETE /members/{userId} — remove a member (§5.2, lead)
// ---------------------------------------------------------------------------
circleRouter.delete('/members/:userId', requireSpaceRep(true), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const targetId = req.params.userId as string;

  const membership = await db.spaceMembership.findUnique({
    where: { userId_spaceId: { userId: targetId, spaceId: sid } },
  });
  if (!membership) {
    errors.notFound(res, 'That user is not a member of this space');
    return;
  }

  // Removing membership alone would leave a rep with powers over a space they're no longer in.
  const isRep = await db.spaceRep.findUnique({
    where: { userId_spaceId: { userId: targetId, spaceId: sid } },
    select: { id: true },
  });
  if (isRep) {
    errors.conflict(res, 'IS_REP', 'Remove rep role first');
    return;
  }

  await db.spaceMembership.delete({ where: { id: membership.id } });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// POST /join-code/regenerate — rotate the join code (§5.3)
// ---------------------------------------------------------------------------
circleRouter.post('/join-code/regenerate', requireSpaceRep(), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const space = await db.space.findUnique({ where: { id: sid }, select: { short: true } });
  if (!space) {
    errors.notFound(res, 'Space not found');
    return;
  }

  // Retry until we land on an unused code.
  let code = generateJoinCode(space.short);
  for (let i = 0; i < 5; i++) {
    const clash = await db.space.findUnique({ where: { joinCode: code } });
    if (!clash) break;
    code = generateJoinCode(space.short);
  }

  await db.space.update({ where: { id: sid }, data: { joinCode: code } });
  await writeAudit(sid, await actor(req),'code_regenerated', 'Regenerated the join code');

  ok(res, { code });
});

// ---------------------------------------------------------------------------
// GET /reps — list reps (§5.5), with who signs withdrawals and how many dues
// each is assigned.
// ---------------------------------------------------------------------------
circleRouter.get('/reps', requireSpaceRep(), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const [reps, assigned, kycPolicy] = await Promise.all([
    db.spaceRep.findMany({
      where: { spaceId: sid },
      include: { user: { select: { id: true, name: true, email: true, kycStatus: true, studentIdStatus: true, livenessStatus: true } } },
      orderBy: [{ role: 'asc' }, { addedAt: 'asc' }],
    }),
    db.due.groupBy({ by: ['assignedRepId'], where: { spaceId: sid, assignedRepId: { not: null } }, _count: { _all: true } }),
    getKycPolicy(),
  ]);
  const duesByRep = new Map(assigned.map((a) => [a.assignedRepId, a._count._all]));

  ok(
    res,
    reps.map((r) => ({
      id: r.user.id,
      name: r.user.name,
      email: r.user.email,
      role: r.role,
      isSignatory: r.role === 'lead' || r.isSignatory,
      // Passed every check the current KYC policy requires.
      kycVerified: canCollect(r.user, kycPolicy),
      assignedDues: duesByRep.get(r.userId) ?? 0,
      addedAt: r.addedAt.toISOString(),
    })),
  );
});

// ---------------------------------------------------------------------------
// POST /reps — the lead adds a co-rep by email. Dues are paid through pay
// links now, so spaces have no student members to pick from: email is the only
// way in. If no Duevy account uses the email (or it's a guest pay-link payer
// with no password), we create/activate a co-rep account and email a one-time
// password so they can sign in. An existing full account is added as-is, with
// its password untouched.
// A co-rep can manage dues and withdraw from the dues the lead assigns them
// (POST /dues/{dueId}/reassign); the lead can also nominate them as a
// withdrawal signatory (PUT /payout/signatories).
// ---------------------------------------------------------------------------
const addRepSchema = z
  .object({
    email: z.string().trim().email().max(254).transform((e) => e.toLowerCase()),
    // Optional display name for a freshly created account; falls back to the
    // email's local part. Ignored when the email already has an account.
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

/** A readable display name from an email local part, e.g. "bola.ade" → "Bola Ade". */
function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  const titled = local
    .replace(/[._-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
  return titled || 'New rep';
}

circleRouter.post('/reps', requireSpaceRep(true), validate(addRepSchema), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const { email, name } = req.body as z.infer<typeof addRepSchema>;

  const [space, existing] = await Promise.all([
    db.space.findUnique({ where: { id: sid }, select: { name: true } }),
    db.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true, name: true, email: true, role: true, referralCode: true, isGuest: true, passwordHash: true, isSuspended: true, isDeactivated: true },
    }),
  ]);

  if (existing && (existing.isSuspended || existing.isDeactivated)) {
    errors.conflict(res, 'USER_INACTIVE', 'Suspended or deactivated users cannot be added as reps');
    return;
  }
  if (existing) {
    const alreadyRep = await db.spaceRep.findUnique({ where: { userId_spaceId: { userId: existing.id, spaceId: sid } } });
    if (alreadyRep) {
      errors.conflict(res, 'ALREADY_REP', 'That user is already a rep of this space');
      return;
    }
  }

  // A brand-new email, or a guest/passwordless account, gets a set-password
  // link so they can choose their own. An existing full account keeps theirs.
  const needsPassword = !existing || existing.isGuest || !existing.passwordHash;
  const displayName = existing?.name ?? name ?? nameFromEmail(email);
  const me = await actor(req);

  const created = await db.$transaction(async (tx) => {
    let userId: string;
    if (!existing) {
      const user = await tx.user.create({
        data: {
          id: generateId('user'),
          name: displayName,
          email,
          emailVerified: true,
          role: 'rep',
          isRep: true,
          repApplicationStatus: 'approved',
          referralCode: await generateReferralCode(displayName),
        },
      });
      userId = user.id;
    } else {
      userId = existing.id;
      const referralCode = existing.referralCode ?? (await generateReferralCode(existing.name));
      // Attaching a rep promotes the account, as an admin assignment does.
      await tx.user.update({
        where: { id: userId },
        data: {
          role: existing.role === 'admin' ? 'admin' : 'rep',
          isRep: true,
          repApplicationStatus: 'approved',
          referralCode,
          ...(needsPassword ? { isGuest: false, emailVerified: true } : {}),
        },
      });
    }
    await tx.spaceMembership.upsert({ where: { userId_spaceId: { userId, spaceId: sid } }, update: {}, create: { userId, spaceId: sid } });
    const r = await tx.spaceRep.create({ data: { userId, spaceId: sid, role: 'co' } });
    await writeAudit(sid, me, 'rep_invited', `Added ${displayName} as a co-rep`, tx);
    return { userId, rep: r };
  });

  if (needsPassword) {
    const token = generateToken();
    await db.passwordReset.create({
      data: { userId: created.userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000) },
    });
    await sendCoRepInviteEmail(email, displayName, {
      spaceName: space?.name ?? 'your space',
      inviterName: me.name,
      setPasswordLink: `${env.FRONTEND_URL}/reset-password?token=${token}&activate=1`,
    }).catch((err) => logger.error({ err: (err as Error).message }, 'co-rep invite email failed'));
  }

  await notify({
    userId: created.userId,
    kind: 'system',
    title: 'You are now a co-rep',
    detail: `${me.name} added you as a co-rep. You can now help manage dues for this space.`,
    href: '/dashboard',
  });

  ok(
    res,
    { id: created.userId, name: displayName, email, role: created.rep.role, isSignatory: false, addedAt: created.rep.addedAt.toISOString(), accountCreated: !existing, activated: needsPassword },
    201,
  );
});

// ---------------------------------------------------------------------------
// DELETE /reps/{userId} — remove a co-rep (§5.7, lead)
// ---------------------------------------------------------------------------
circleRouter.delete('/reps/:userId', requireSpaceRep(true), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const targetId = req.params.userId as string;

  const rep = await db.spaceRep.findUnique({ where: { userId_spaceId: { userId: targetId, spaceId: sid } } });
  if (!rep) {
    errors.notFound(res, 'That user is not a rep of this space');
    return;
  }

  if (rep.role === 'lead') {
    const leadCount = await db.spaceRep.count({ where: { spaceId: sid, role: 'lead' } });
    if (leadCount <= 1) {
      errors.conflict(res, 'LAST_LEAD_REP', 'Transfer lead before removing the sole lead rep');
      return;
    }
  }

  const target = await db.user.findUnique({ where: { id: targetId }, select: { name: true } });
  await db.$transaction(async (tx) => {
    await tx.spaceRep.delete({ where: { id: rep.id } });
    // Their due assignments end with the role; the lead can reassign them.
    await tx.due.updateMany({ where: { spaceId: sid, assignedRepId: targetId }, data: { assignedRepId: null } });
    await writeAudit(sid, await actor(req),'rep_removed', `Removed ${target?.name ?? 'a rep'} as a rep`, tx);
  });

  res.status(204).end();
});

// ---------------------------------------------------------------------------
// GET /audit-log — paginated, newest first (§5.8)
// ---------------------------------------------------------------------------
circleRouter.get('/audit-log', requireSpaceRep(), async (req: Request, res: Response): Promise<void> => {
  const { page, perPage, skip, take } = parseListQuery(req);
  const sid = spaceId(req);

  const [total, logs] = await Promise.all([
    db.spaceAuditLog.count({ where: { spaceId: sid } }),
    db.spaceAuditLog.findMany({ where: { spaceId: sid }, orderBy: { createdAt: 'desc' }, skip, take }),
  ]);

  ok(res, logs.map(serializeAuditLog), 200, buildMeta(page, perPage, total));
});

// ---------------------------------------------------------------------------
// GET /overview — rep dashboard aggregate (§5.9)
// ---------------------------------------------------------------------------
circleRouter.get('/overview', requireSpaceRep(), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);

  // One round trip. The payment groupings filter by relation (the space's
  // active dues) instead of waiting for the due list to collect its ids.
  const activeDueOfSpace = { spaceId: sid, status: 'active' as const };
  const [space, activeDues, newMembers, ledger, grouped, memberPaid] = await Promise.all([
    db.space.findUnique({
      where: { id: sid },
      include: { _count: { select: { memberships: true } } },
    }),
    db.due.findMany({ where: activeDueOfSpace }),
    db.spaceMembership.findMany({
      where: { spaceId: sid },
      include: { user: { select: { id: true, name: true, matricNo: true, level: true, email: true, phone: true } } },
      orderBy: { joinedAt: 'desc' },
      take: 3,
    }),
    getSpaceLedgerSummary(sid),
    db.duePayment.groupBy({
      by: ['dueId'],
      where: { due: activeDueOfSpace },
      _count: { _all: true },
      _sum: { netToSpace: true },
    }),
    // Collected includes guests; the paid count is members only (it's set against memberCount).
    db.duePayment.groupBy({
      by: ['dueId'],
      where: { due: activeDueOfSpace, user: { isGuest: false } },
      _count: { _all: true },
    }),
  ]);
  if (!space) {
    errors.notFound(res, 'Space not found');
    return;
  }
  const memberCount = space._count.memberships;

  const memberPaidByDue = new Map(memberPaid.map((g) => [g.dueId, g._count._all]));
  const paidByDue = new Map<string, { count: number; guests: number; sum: number }>(
    grouped.map((g) => {
      const members = memberPaidByDue.get(g.dueId) ?? 0;
      return [g.dueId, { count: members, guests: g._count._all - members, sum: g._sum.netToSpace ?? 0 }];
    }),
  );

  let collected = 0;
  const activeDuesOut = activeDues.map((d) => {
    const agg = paidByDue.get(d.id) ?? { count: 0, guests: 0, sum: 0 };
    collected += agg.sum;
    return {
      id: d.id,
      title: d.title,
      amount: d.amount,
      dueDate: d.dueDate ? d.dueDate.toISOString().slice(0, 10) : null,
      type: d.category,
      category: d.category,
      status: d.status,
      paidCount: agg.count,
      // Paid through the pay link (guests) — every payment now, since dues went link-only.
      guestPaidCount: agg.guests,
      memberCount,
    };
  });

  ok(res, {
    space: serializeSpace(space, { memberCount }),
    joinCode: space.joinCode,
    stats: {
      collected,
      // Lifetime money received from students across every due (same as the
      // payout page's "Total collected"); `collected` covers active dues only.
      totalCollected: ledger.collected,
    },
    activeDues: activeDuesOut,
    newMembers: newMembers.map((m) => serializeStudent(m.user, m.joinedAt)),
  });
});

// ---------------------------------------------------------------------------
// POST /transfer-lead — hand over ownership (§5.10, lead)
// ---------------------------------------------------------------------------
const transferSchema = z.object({ userId: z.string().min(1), password: z.string() });

circleRouter.post('/transfer-lead', requireSpaceRep(true), validate(transferSchema), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const callerId = uid(req);
  const { userId: targetId, password } = req.body as z.infer<typeof transferSchema>;

  // Independent lookups — fetch together, then check in order.
  const [caller, targetRep, callerRep, target] = await Promise.all([
    db.user.findUnique({ where: { id: callerId }, select: { name: true, passwordHash: true } }),
    db.spaceRep.findUnique({ where: { userId_spaceId: { userId: targetId, spaceId: sid } } }),
    db.spaceRep.findUnique({ where: { userId_spaceId: { userId: callerId, spaceId: sid } } }),
    db.user.findUnique({ where: { id: targetId }, select: { name: true } }),
  ]);
  if (!caller?.passwordHash || !(await verifyPassword(password, caller.passwordHash))) {
    fail(res, 400, 'INVALID_CREDENTIALS', 'Password is incorrect', [{ field: 'password', issue: 'incorrect' }]);
    return;
  }

  if (targetId === callerId) {
    errors.conflict(res, 'ALREADY_LEAD', 'You are already the lead');
    return;
  }

  if (!targetRep) {
    fail(res, 422, 'NOT_A_REP', 'The new lead must already be a rep of this space');
    return;
  }
  if (targetRep.role === 'lead') {
    errors.conflict(res, 'ALREADY_LEAD', 'That user is already the lead');
    return;
  }

  await db.$transaction(async (tx) => {
    // The old lead takes the new lead's signatory seat (if they had one), so a
    // multisig space keeps its three signatories through the handover.
    await tx.spaceRep.update({ where: { id: targetRep.id }, data: { role: 'lead', isSignatory: false } });
    if (callerRep) await tx.spaceRep.update({ where: { id: callerRep.id }, data: { role: 'co', isSignatory: targetRep.isSignatory } });
    // The new lead sets their own withdrawal code; the old one stops working.
    await tx.space.update({ where: { id: sid }, data: CLEARED_PIN });
    await writeAudit(sid, { id: callerId, name: caller.name, role: 'lead' }, 'lead_transferred', `Transferred lead to ${target?.name ?? 'a rep'}`, tx);
  });
  // A withdrawal still waiting for signatures would pay out of the old lead's account.
  const waiting = await db.payout.findMany({ where: { spaceId: sid, status: 'awaiting_approval' }, select: { id: true } });
  for (const p of waiting) await cancelPayout(p.id, 'the lead rep changed');

  await Promise.all([
    notify({ userId: targetId, kind: 'system', title: 'You are now the lead rep', detail: `${caller.name} transferred lead to you.`, href: '/dashboard/manage' }),
    notify({ userId: callerId, kind: 'system', title: 'Lead transferred', detail: `You are now a co-rep of this space.`, href: '/dashboard/manage' }),
  ]);

  ok(res, { success: true });
});

// ---------------------------------------------------------------------------
// POST /archive — archive the department (§5.11, lead)
// ---------------------------------------------------------------------------
const archiveSchema = z.object({ password: z.string(), reason: z.string().max(500).optional() });

circleRouter.post('/archive', requireSpaceRep(true), validate(archiveSchema), async (req: Request, res: Response): Promise<void> => {
  const sid = spaceId(req);
  const callerId = uid(req);
  const { password, reason } = req.body as z.infer<typeof archiveSchema>;

  const caller = await db.user.findUnique({ where: { id: callerId } });
  if (!caller?.passwordHash || !(await verifyPassword(password, caller.passwordHash))) {
    fail(res, 400, 'INVALID_CREDENTIALS', 'Password is incorrect', [{ field: 'password', issue: 'incorrect' }]);
    return;
  }

  const space = await db.space.findUnique({ where: { id: sid } });
  if (!space) {
    errors.notFound(res, 'Space not found');
    return;
  }
  if (space.isArchived) {
    errors.conflict(res, 'ALREADY_ARCHIVED', 'This space is already archived');
    return;
  }

  const pendingPayout = await db.payout.count({ where: { spaceId: sid, status: { in: [...PAYOUT_ACTIVE] } } });
  if (pendingPayout > 0) {
    errors.conflict(res, 'PENDING_PAYOUT', 'Wait for pending/processing payouts to settle before archiving');
    return;
  }

  // Held balance comes from the space's ledger.
  const held = await getSpaceBalance(sid);
  if (held > 0) {
    errors.conflict(res, 'HELD_BALANCE', 'Pay out the collected balance before archiving');
    return;
  }

  await db.$transaction(async (tx) => {
    await tx.space.update({
      where: { id: sid },
      data: { isArchived: true, archivedAt: new Date(), archivedReason: reason ?? null },
    });
    await writeAudit(sid, { id: callerId, name: caller.name, role: 'lead' }, 'space_archived', 'Archived the space', tx);
  });

  res.status(204).end();
});
