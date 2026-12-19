const { randomUUID } = require("node:crypto");

const BANDS = Object.freeze({
  graverobber: { name: "Grave Robber", domain: "graverobberpunk.com", email: "graverobber.punk@gmail.com", variable: "GRAFFITI_GRAVEROBBER_EMAIL" },
  weirdsciencefw: { name: "Weird Science", domain: "weirdsciencefw.com", email: "weirdsciencefw@gmail.com", variable: "GRAFFITI_WEIRDSCIENCE_EMAIL" },
  driver8remband: { name: "Driver 8", domain: "driver8remband.com", email: "driver8remband@gmail.com", variable: "GRAFFITI_DRIVER8_EMAIL" }
});

function bandFor(slug, env = process.env) {
  const band = BANDS[slug];
  if (!band) return null;
  const recipient = env[band.variable] || band.email;
  if (!/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(recipient)) {
    throw new Error(`Invalid graffiti notification destination for ${slug}`);
  }
  return { ...band, recipient };
}

const escapeHtml = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
// PostgreSQL JSONB may reorder keys between attempts. Keep the provider's exact
// request bytes stable as well as retaining the same persisted payload.
const stableJson = value => JSON.stringify(value, (key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);

function notificationFor(slug, post, env) {
  const band = bandFor(slug, env);
  if (!band) return null;
  const types = [post.message && "a message", post.fan_image_url && "a photo", post.fan_art_url && "painted artwork"].filter(Boolean).join(", ") || "a fan submission";
  const name = String(post.fan_name || "Anonymous").trim().slice(0, 120);
  const admin = `https://${band.domain}/admin.html`;
  return {
    to: [band.recipient],
    reply_to: band.recipient,
    subject: `${band.name}: new graffiti submission awaiting review`,
    text: `${band.name} graffiti wall\n\n${name} submitted ${types}.\n\nReview the submission in Graffiti approvals:\n${admin}\n\nIt remains private until you approve it.\nSubmission: ${post.id}`,
    html: `<h1>${band.name}: graffiti awaiting review</h1><p>${escapeHtml(name)} submitted ${types}.</p><p><a href="${admin}">Open ${band.name} website admin</a> and choose <strong>Graffiti approvals</strong>.</p><p>The submission remains private until you approve it.</p><p>Submission: ${escapeHtml(post.id)}</p>`
  };
}

function createGraffitiNotifications({ db, env = process.env, request = fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), logger = console }) {
  let busy = false;
  let timer;
  const configured = () => Boolean(env.RESEND_API_KEY && env.GRAFFITI_EMAIL_FROM);

  async function initialize() {
    for (const slug of Object.keys(BANDS)) bandFor(slug, env);
    await db.query(`CREATE TABLE IF NOT EXISTS graffiti_notification_outbox (
      message_id UUID PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      site_slug TEXT NOT NULL,
      recipient TEXT NOT NULL,
      payload_json JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','retry','sent','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      lease_id UUID,
      lease_until TIMESTAMPTZ,
      provider_id TEXT,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.query("CREATE INDEX IF NOT EXISTS graffiti_notification_due ON graffiti_notification_outbox(status,next_attempt_at)");
  }

  async function enqueue(tx, slug, post) {
    const payload = notificationFor(slug, post, env);
    if (!payload) return;
    await tx.query(`INSERT INTO graffiti_notification_outbox (message_id,site_slug,recipient,payload_json)
      VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT(message_id) DO NOTHING`,
    [post.id, slug, payload.to[0], JSON.stringify(payload)]);
  }

  async function sendPending() {
    if (busy || !configured()) return;
    busy = true;
    try {
      const lease = randomUUID();
      const { rows } = await db.query(`WITH due AS (
        SELECT message_id FROM graffiti_notification_outbox
        WHERE ((status IN ('pending','retry') AND next_attempt_at <= NOW())
          OR (status='sending' AND lease_until < NOW()))
        ORDER BY created_at LIMIT 5 FOR UPDATE SKIP LOCKED
      ) UPDATE graffiti_notification_outbox n
        SET status='sending',attempts=n.attempts+1,lease_id=$1,lease_until=NOW()+INTERVAL '2 minutes'
        FROM due WHERE n.message_id=due.message_id RETURNING n.*`, [lease]);

      for (const row of rows) {
        try {
          let payload = typeof row.payload_json === "string" ? JSON.parse(row.payload_json) : row.payload_json;
          // Persist the exact sender/payload before the first request so retries
          // use the same provider idempotency key and identical request body.
          if (!payload.from) {
            payload = { ...payload, from: env.GRAFFITI_EMAIL_FROM };
            await db.query("UPDATE graffiti_notification_outbox SET payload_json=$1::jsonb WHERE message_id=$2 AND lease_id=$3", [JSON.stringify(payload), row.message_id, lease]);
          }
          const response = await request("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}`, "Idempotency-Key": `graffiti-review/${row.message_id}` },
            body: stableJson(payload),
            signal: AbortSignal.timeout(15000)
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || !result.id) throw new Error(`Email provider returned HTTP ${response.status}`);
          await db.query(`UPDATE graffiti_notification_outbox SET status='sent',provider_id=$1,sent_at=NOW(),last_error=NULL,lease_id=NULL,lease_until=NULL
            WHERE message_id=$2 AND lease_id=$3`, [result.id, row.message_id, lease]);
        } catch (error) {
          const delay = Math.min(3600, 30 * 2 ** Math.min(Number(row.attempts) - 1, 7));
          await db.query(`UPDATE graffiti_notification_outbox SET status=$1,last_error=$2,
            next_attempt_at=NOW()+($3 * INTERVAL '1 second'),lease_id=NULL,lease_until=NULL
            WHERE message_id=$4 AND lease_id=$5`,
          [Number(row.attempts) >= 10 ? "failed" : "retry", String(error.message || "Email delivery failed").slice(0, 250), delay, row.message_id, lease]);
        }
        // Keep batches below the provider's normal request rate.
        await pause(750);
      }
    } finally {
      busy = false;
    }
  }

  const kick = () => { void sendPending().catch(() => logger.error("Graffiti notification queue could not be processed; it will retry.")); };
  function start() {
    if (timer) return;
    kick();
    timer = setInterval(kick, 30000);
    timer.unref();
    if (!configured()) logger.warn("Graffiti email is not configured; notifications will stay queued until delivery is configured.");
  }

  async function status(slug) {
    const band = bandFor(slug, env);
    if (!band) return null;
    const summary = await db.query("SELECT status,COUNT(*)::integer AS count FROM graffiti_notification_outbox WHERE site_slug=$1 GROUP BY status", [slug]);
    const recent = await db.query(`SELECT message_id,recipient,status,attempts,provider_id,last_error,created_at,sent_at
      FROM graffiti_notification_outbox WHERE site_slug=$1 ORDER BY created_at DESC LIMIT 10`, [slug]);
    return { site: band.name, recipient: band.recipient, configured: configured(), states: summary.rows, recent: recent.rows };
  }

  return { initialize, enqueue, kick, sendPending, status, start, stop: () => { clearInterval(timer); timer = undefined; } };
}

async function saveGraffitiSubmission({ db, notifications, slug, body }) {
  return db.transaction(async tx => {
    const site = await tx.query("SELECT id FROM sites WHERE slug = $1", [slug]);
    if (!site.rows[0]) return null;
    const { fan_name, fan_email, message, fan_image_url, fan_art_url } = body;
    const saved = await tx.query(`INSERT INTO messages (site_id,fan_name,fan_email,message,fan_image_url,fan_art_url,is_approved)
      VALUES ($1,$2,$3,$4,$5,$6,false) RETURNING *`,
    [site.rows[0].id, fan_name || "", fan_email || "", message || "", fan_image_url || "", fan_art_url || ""]);
    await notifications.enqueue(tx, slug, saved.rows[0]);
    return saved.rows[0];
  });
}

module.exports = { BANDS, bandFor, notificationFor, createGraffitiNotifications, saveGraffitiSubmission };
