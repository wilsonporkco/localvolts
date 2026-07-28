// refresh-daily.js — Refreshes lv_daily table from lv_intervals
// Scheduled: 2am UTC daily (12pm AEST)

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_KEY;

exports.handler = async () => {
  try {
    const res = await fetch(`${SB_URL}/rest/v1/rpc/refresh_lv_daily`, {
      method: 'POST',
      headers: {
        apikey: SB_KEY,
        Authorization: `Bearer ${SB_KEY}`,
        'Content-Type': 'application/json'
      },
      body: '{}'
    });

    if (!res.ok) {
      const text = await res.text();
      console.error('[refresh-daily] RPC failed:', res.status, text);
      return { statusCode: 500, body: text };
    }

    console.log('[refresh-daily] lv_daily refreshed OK');
    return { statusCode: 200, body: 'OK' };
  } catch (e) {
    console.error('[refresh-daily] Error:', e.message);
    return { statusCode: 500, body: e.message };
  }
};
