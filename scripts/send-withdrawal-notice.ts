/**
 * One-off: notify lead reps and admins that withdrawals are temporarily down.
 * Uses Resend directly (production .env has RESEND_API_KEY).
 *
 *   npx tsx scripts/send-withdrawal-notice.ts            # dry run
 *   npx tsx scripts/send-withdrawal-notice.ts --send      # actually send
 */

const RESEND_API_KEY = process.env.RESEND_API_KEY!;
const FROM = 'Duevy <notifications@mail.duevy.app>';

const recipients = [
  { email: 'habeebjimoh29@gmail.com', name: 'Habeeb', role: 'CYB lead rep' },
  { email: 'popsamoluwapelumi@gmail.com', name: 'Pelumi', role: 'INS lead rep' },
  { email: 'olaiwonabdullahi@gmail.com', name: 'Abdullahi', role: 'Admin' },
  { email: 'yusuftessy2005@gmail.com', name: 'Tessy', role: 'Admin' },
];

const SUBJECT = 'Withdrawal Service Temporarily Unavailable';

const SITE = 'https://www.duevy.app';
const BRAND = '#0b6e4f';
const INK = '#1f2421';
const INK_SOFT = '#6b716e';
const LINE = '#e8e8e6';
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

function buildHtml(name: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Duevy</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">Withdrawal service is temporarily down — your funds are safe, all other services are working.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;">
    <tr>
      <td align="center" style="padding:32px 20px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
          <tr>
            <td style="padding:0 0 28px;">
              <a href="${SITE}" style="text-decoration:none;"><img src="${SITE}/logos/duevy-logo-green.png" width="104" height="30" alt="Duevy" style="display:block;width:104px;height:30px;border:0;font-family:${FONT};font-size:17px;font-weight:700;color:${BRAND};" /></a>
            </td>
          </tr>
          <tr>
            <td style="font-family:${FONT};color:${INK};">
              <h1 style="margin:0 0 16px;font-family:${FONT};font-size:20px;line-height:1.35;font-weight:600;color:${INK};">Withdrawal Service Temporarily Unavailable</h1>
              <p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.6;color:${INK};">Hi ${name},</p>
              <p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.6;color:${INK};">We're reaching out to let you know that the <strong>withdrawal service is currently unavailable</strong> due to an issue on our partner bank's end. Their engineering team is working tirelessly to resolve it, and we expect the service to be <strong>fully restored within 12 hours</strong>.</p>
              <p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.6;color:${INK};">Please note:</p>
              <p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.6;color:${INK};">&#10003; <strong>Your funds are safe</strong> — no money has been lost.<br>
              &#10003; <strong>All other services</strong> (dues collection, payments, dashboard) are working as expected.<br>
              &#10003; You can <strong>monitor live service status</strong> at <a href="https://duevy.app/status" style="color:${BRAND};font-weight:600;">duevy.app/status</a>.</p>
              <p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.6;color:${INK};">We sincerely apologize for the inconvenience and will notify you as soon as withdrawals are back up.</p>
              <a href="https://duevy.app/status" style="display:inline-block;background:${BRAND};color:#ffffff;border-radius:6px;padding:10px 18px;font-family:${FONT};font-size:14px;font-weight:600;text-decoration:none;margin:4px 0 24px;">Check Service Status</a>
              <p style="margin:0 0 14px;font-family:${FONT};font-size:13px;line-height:1.6;color:${INK_SOFT};">If you have any questions, reply to this email or reach out at support@duevy.app.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 0 0;border-top:1px solid ${LINE};font-family:${FONT};font-size:12px;line-height:1.6;color:${INK_SOFT};">
              Duevy · <a href="${SITE}" style="color:${INK_SOFT};">duevy.app</a> · <a href="mailto:support@duevy.app" style="color:${INK_SOFT};">support@duevy.app</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildText(name: string): string {
  return `Hi ${name},

We're reaching out to let you know that the withdrawal service is currently unavailable due to an issue on our partner bank's end. Their engineering team is working tirelessly to resolve it, and we expect the service to be fully restored within 12 hours.

Please note:
- Your funds are safe — no money has been lost.
- All other services (dues collection, payments, dashboard) are working as expected.
- You can monitor live service status at duevy.app/status.

We sincerely apologize for the inconvenience and will notify you as soon as withdrawals are back up.

If you have any questions, reply to this email or reach out at support@duevy.app.`;
}

async function sendViaResend(to: string, html: string, text: string): Promise<void> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: FROM, to: [to], subject: SUBJECT, html, text }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend ${res.status}: ${body}`);
  }
}

const DRY = !process.argv.includes('--send');

async function main() {
  if (DRY) {
    console.log('DRY RUN — pass --send to actually send.\n');
  }

  for (const r of recipients) {
    if (DRY) {
      console.log(`Would send to: ${r.email} (${r.name}, ${r.role})`);
    } else {
      console.log(`Sending to ${r.email} (${r.name}, ${r.role})...`);
      await sendViaResend(r.email, buildHtml(r.name), buildText(r.name));
      console.log(`  ✓ Sent`);
    }
  }

  if (DRY) {
    console.log('\nPreview of plain-text body:\n');
    console.log(buildText('Habeeb'));
  }

  console.log('\nDone.');
}

main().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});
