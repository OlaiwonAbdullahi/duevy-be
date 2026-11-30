/**
 * Backfill: encrypt plaintext account numbers left over from before the
 * 20261130000000_encrypt_refund_account_number migration.
 *
 * Run once after deploying:
 *   npx tsx src/scripts/encryptRefundAccounts.ts [--apply]
 *
 * Without --apply it only counts how many rows need work.
 */
import { db } from '../config/db';
import { encrypt, decrypt } from '../lib/encryption';

const apply = process.argv.includes('--apply');

async function main() {
  const refunds = await db.refund.findMany({ select: { id: true, accountNumberEnc: true } });

  let already = 0;
  let pending = 0;

  for (const r of refunds) {
    try {
      decrypt(r.accountNumberEnc);
      already++;
    } catch {
      pending++;
      if (apply) {
        await db.refund.update({
          where: { id: r.id },
          data: { accountNumberEnc: encrypt(r.accountNumberEnc) },
        });
      }
    }
  }

  console.log(`${already} already encrypted, ${pending} ${apply ? 'encrypted' : 'need encryption'}`);
  if (!apply && pending > 0) console.log('Run with --apply to encrypt them.');
}

main()
  .catch(console.error)
  .finally(() => db.$disconnect());
