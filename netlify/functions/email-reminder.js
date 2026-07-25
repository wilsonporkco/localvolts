// email-reminder.js — Monthly LocalVolts sell reminder
// Scheduled: 8am AEST on the 26th of each month (22:00 UTC on 25th)
// Requires env vars: SMTP2GO_API_KEY, SMTP2GO_SENDER, SUPABASE_URL, SUPABASE_KEY

const SMTP2GO_API = 'https://api.smtp2go.com/v3/email/send';

// ── Supabase helpers ──────────────────────────────────────────────────────────
const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_KEY;

async function sbGet(key) {
  const res = await fetch(`${SB_URL}/rest/v1/batt_settings?key=eq.${key}&select=value&limit=1`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, Accept: 'application/json' }
  });
  const rows = await res.json();
  if (!rows || !rows.length) return null;
  try { return JSON.parse(rows[0].value); } catch(e) { return rows[0].value; }
}

// ── Email HTML template ───────────────────────────────────────────────────────
function buildEmail(accountLabel) {
  const month = new Date().toLocaleString('en-AU', { month: 'long', year: 'numeric', timeZone: 'Australia/Brisbane' });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LocalVolts Monthly Reminder</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:32px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">

      <!-- Header -->
      <tr>
        <td style="background:#1e3a5f;padding:36px 40px 30px;text-align:center;">
          <p style="margin:0 0 10px;color:#93c5fd;font-size:11px;font-weight:600;letter-spacing:3px;text-transform:uppercase;">Monthly Solar Reminder</p>
          <h1 style="margin:0 0 16px;color:#ffffff;font-size:30px;font-weight:700;letter-spacing:-1px;">LocalVolts</h1>
          <p style="margin:0;color:#ffffff;font-size:22px;font-weight:400;line-height:1.35;">Your roof is making money.<br>Are you collecting it?</p>
          <div style="width:40px;height:2px;background:rgba(255,255,255,0.3);margin:16px auto 12px;"></div>
          <p style="margin:0;color:rgba(255,255,255,0.6);font-size:13px;">${month}</p>
        </td>
      </tr>

      <!-- Body -->
      <tr>
        <td style="padding:36px 40px;">
          <p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6;">
            Hi${accountLabel ? ' ' + accountLabel : ''},
          </p>
          <p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6;">
            It's the 26th — your monthly reminder to log in to <strong>LocalVolts</strong> and check whether you want to list your excess solar power for sale this month.
          </p>

          <!-- Checklist -->
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#eff6ff;border-radius:8px;padding:20px 24px;margin:24px 0;">
            <tr><td>
              <p style="margin:0 0 12px;font-weight:600;color:#1e40af;font-size:14px;">Quick checklist</p>
              <p style="margin:0 0 8px;color:#374151;font-size:14px;">✅ &nbsp;Check your current battery state of charge</p>
              <p style="margin:0 0 8px;color:#374151;font-size:14px;">✅ &nbsp;Review this month's solar generation</p>
              <p style="margin:0 0 8px;color:#374151;font-size:14px;">✅ &nbsp;Set your sell price for excess solar</p>
              <p style="margin:0;color:#374151;font-size:14px;">✅ &nbsp;Confirm your export limit with your retailer if needed</p>
            </td></tr>
          </table>

          <p style="margin:0 0 24px;color:#374151;font-size:15px;line-height:1.6;">
            Prices on LocalVolts can vary significantly — listing early in the month gives you the best chance of selling at a good rate.
          </p>

          <!-- CTA Button -->
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr><td align="center" style="padding:8px 0 28px;">
              <a href="https://localvolts.com" style="display:inline-block;background:#1e3a5f;color:#ffffff;text-decoration:none;font-size:15px;font-weight:500;padding:13px 40px;border-radius:8px;">
                Log in to LocalVolts →
              </a>
            </td></tr>
          </table>

          <hr style="border:none;border-top:1px solid #e5e7eb;margin:0 0 16px;">

          <p style="margin:0;color:#9ca3af;font-size:12px;line-height:1.5;">
            This reminder was sent by your LocalVolts dashboard. To unsubscribe, contact your Dashboard Administrator... Happy Savings ☀️
          </p>
        </td>
      </tr>

      <!-- Footer -->
      <tr>
        <td style="background:#f9fafb;padding:16px 40px;text-align:center;border-top:1px solid #e5e7eb;">
          <p style="margin:0;color:#9ca3af;font-size:12px;">LocalVolts Energy Dashboard · Sent on the 26th of each month</p>
        </td>
      </tr>

    </table>
  </td></tr>
</table>
</body>
</html>`;
}

// ── Handler ───────────────────────────────────────────────────────────────────
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type' };

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: CORS, body: '' };

  const apiKey  = process.env.SMTP2GO_API_KEY;
  const sender  = process.env.ALERT_FROM_EMAIL || process.env.SMTP2GO_SENDER;

  if (!apiKey || !sender) {
    console.error('[email-reminder] Missing SMTP2GO_API_KEY or ALERT_FROM_EMAIL env vars');
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: 'Email not configured' }) };
  }

  // Test mode: POST from the settings page with a specific email
  if (event.httpMethod === 'POST') {
    let body = {};
    try { body = JSON.parse(event.body || '{}'); } catch(e) {}
    if (body.testMode && body.email) {
      const acc = { email: body.email, label: body.label || '' };
      try {
        const res = await fetch(SMTP2GO_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            api_key: apiKey, to: [acc.email], sender,
            subject: '☀️ [TEST] LocalVolts monthly reminder',
            html_body: buildEmail(acc.label)
          })
        });
        const json = await res.json();
        const ok = json.data && json.data.succeeded === 1;
        return { statusCode: 200, headers: CORS, body: JSON.stringify({ sent: ok ? 1 : 0, ok, detail: json.data }) };
      } catch(e) {
        return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: e.message }) };
      }
    }
  }

  // Scheduled run: load all accounts from Supabase and send to enabled ones
  let accounts = [];
  try {
    accounts = (await sbGet('lv_accounts')) || [];
  } catch(e) {
    console.error('[email-reminder] Failed to load accounts from Supabase:', e.message);
    return { statusCode: 500, body: 'Could not load accounts' };
  }

  const eligible = accounts.filter(a => a.email && a.reminderEnabled);
  if (!eligible.length) {
    console.log('[email-reminder] No accounts with reminders enabled');
    return { statusCode: 200, body: 'No reminders to send' };
  }

  const results = [];
  for (const acc of eligible) {
    try {
      const res = await fetch(SMTP2GO_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key:   apiKey,
          to:        [`${acc.label ? acc.label + ' <' + acc.email + '>' : acc.email}`],
          sender:    sender,
          subject:   `☀️ Time to sell your solar — LocalVolts reminder`,
          html_body: buildEmail(acc.label || '')
        })
      });
      const json = await res.json();
      const ok = json.data && json.data.succeeded === 1;
      results.push({ label: acc.label, email: acc.email, ok, detail: json.data });
      console.log(`[email-reminder] ${ok ? '✓' : '✗'} ${acc.email}`, json.data);
    } catch(e) {
      results.push({ label: acc.label, email: acc.email, ok: false, detail: e.message });
      console.error(`[email-reminder] Failed to send to ${acc.email}:`, e.message);
    }
  }

  const sent = results.filter(r => r.ok).length;
  return {
    statusCode: 200,
    body: JSON.stringify({ sent, total: eligible.length, results })
  };
};
