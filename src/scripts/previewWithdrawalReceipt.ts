/**
 * Preview: generate a sample withdrawal receipt PDF.
 * Run: npx tsx src/scripts/previewWithdrawalReceipt.ts
 * Then open the PDF at the printed path.
 */
import fs from 'fs';
import path from 'path';

// Bypass the env validation by stubbing process.env before any project import.
process.env.DATABASE_URL ??= 'postgresql://x:x@localhost/x';
process.env.JWT_ACCESS_SECRET ??= 'x'.repeat(32);
process.env.JWT_REFRESH_SECRET ??= 'x'.repeat(32);
process.env.SENDBYTE_API_KEY ??= 'stub';
process.env.PAYMENT_PROVIDER ??= 'fake';
process.env.FRONTEND_URL ??= 'https://duevy.app';

import { renderWithdrawalReceiptPdf } from '../lib/receipt';

async function main() {
  const pdf = await renderWithdrawalReceiptPdf({
    reference: 'WD-2026-X8K4M2P1',
    spaceName: 'Information Systems Dept',
    destination: 'ABDULLAHI OLAIWON',
    accountMasked: 'GTBank •••• 4021',
    requestedBy: 'Abdullahi Olaiwon',
    grossKobo: 510_750,
    feeKobo: 1_075,
    netKobo: 500_000,
    dueTitle: 'Departmental Dues 2026',
    note: null,
    settledAt: new Date('2026-11-30T14:30:00+01:00'),
  });

  const out = path.resolve(__dirname, '../../withdrawal-receipt-preview.pdf');
  fs.writeFileSync(out, pdf);
  console.log(`✅ Written to ${out} (${(pdf.length / 1024).toFixed(1)} KB) — open it!`);
}

main().catch(console.error);
