const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { bandFor, notificationFor, createGraffitiNotifications, saveGraffitiSubmission } = require("../services/graffiti-notifications");

function fixture({ configured = true, request } = {}) {
  const env = configured ? { RESEND_API_KEY: "test-key", GRAFFITI_EMAIL_FROM: "Band alerts <alerts@example.com>" } : {};
  const messages = [], jobs = [], requests = [];
  let queueFails = false;
  const db = {
    async transaction(work) {
      const beforeMessages = structuredClone(messages), beforeJobs = structuredClone(jobs);
      try { return await work(db); }
      catch (error) { messages.splice(0, messages.length, ...beforeMessages); jobs.splice(0, jobs.length, ...beforeJobs); throw error; }
    },
    async query(sql, args = []) {
      if (/^CREATE /.test(sql)) return { rows: [] };
      if (sql.startsWith("SELECT id FROM sites")) return { rows: bandFor(args[0], {}) ? [{ id: args[0] }] : [] };
      if (sql.startsWith("INSERT INTO messages")) {
        const row = { id: randomUUID(), site_id: args[0], fan_name: args[1], fan_email: args[2], message: args[3], fan_image_url: args[4], fan_art_url: args[5], is_approved: false };
        messages.push(row); return { rows: [row] };
      }
      if (sql.includes("INSERT INTO graffiti_notification_outbox")) {
        if (queueFails) throw new Error("Queue write failed");
        if (!jobs.some(j => j.message_id === args[0])) jobs.push({ message_id: args[0], site_slug: args[1], recipient: args[2], payload_json: JSON.parse(args[3]), status: "pending", attempts: 0, due: true });
        return { rows: [] };
      }
      if (sql.startsWith("WITH due AS")) {
        const selected = jobs.filter(j => j.due && ["pending", "retry"].includes(j.status)).slice(0, 5);
        for (const job of selected) { job.status = "sending"; job.lease_id = args[0]; job.attempts++; }
        return { rows: structuredClone(selected) };
      }
      if (sql.includes("SET payload_json=")) {
        const job = jobs.find(j => j.message_id === args[1] && j.lease_id === args[2]);
        if (job) job.payload_json = JSON.parse(args[0]); return { rows: [] };
      }
      if (sql.includes("SET status='sent'")) {
        const job = jobs.find(j => j.message_id === args[1] && j.lease_id === args[2]);
        if (job) Object.assign(job, { status: "sent", provider_id: args[0], lease_id: null, due: false });
        return { rows: [] };
      }
      if (sql.includes("SET status=$1")) {
        const job = jobs.find(j => j.message_id === args[3] && j.lease_id === args[4]);
        if (job) Object.assign(job, { status: args[0], last_error: args[1], delay: args[2], lease_id: null, due: false });
        return { rows: [] };
      }
      if (sql.startsWith("SELECT status,COUNT")) {
        const counts = {};
        for (const job of jobs.filter(j => j.site_slug === args[0])) counts[job.status] = (counts[job.status] || 0) + 1;
        return { rows: Object.entries(counts).map(([status, count]) => ({ status, count })) };
      }
      if (sql.startsWith("SELECT message_id,recipient")) return { rows: jobs.filter(j => j.site_slug === args[0]) };
      throw new Error("Unexpected test query: " + sql);
    }
  };
  const notifications = createGraffitiNotifications({ db, env, pause: async () => {}, request: async (url, options) => {
    requests.push({ url, ...options, payload: JSON.parse(options.body) });
    return request ? request(url, options) : { ok: true, status: 200, json: async () => ({ id: randomUUID() }) };
  } });
  const save = (slug, body = {}) => saveGraffitiSubmission({ db, notifications, slug, body });
  return { env, db, notifications, save, messages, jobs, requests, failQueue: () => { queueFails = true; } };
}

test("each band receives only its own pending-submission alert", async () => {
  const f = fixture();
  const expected = { graverobber: "graverobber.punk@gmail.com", weirdsciencefw: "weirdsciencefw@gmail.com", driver8remband: "driver8remband@gmail.com" };
  for (const slug of Object.keys(expected)) {
    await f.save(slug, { fan_name: "Fan", message: "Hello", notification_email: "untrusted@example.net" });
  }
  assert.equal(f.messages.length, 3);
  assert(f.messages.every(m => m.is_approved === false));
  await f.notifications.sendPending();
  assert.equal(f.requests.length, 3);
  for (const [index, slug] of Object.keys(expected).entries()) {
    const mail = f.requests[index].payload;
    assert.deepEqual(mail.to, [expected[slug]]);
    assert.equal(mail.reply_to, expected[slug]);
    assert(mail.text.includes("https://" + bandFor(slug, {}).domain + "/admin.html"));
    assert.equal(mail.from, f.env.GRAFFITI_EMAIL_FROM);
    assert.equal(f.jobs[index].status, "sent");
  }
});

test("paint-only and photo-only submissions both trigger review alerts", async () => {
  const f = fixture();
  await f.save("driver8remband", { fan_art_url: "https://art.example/private-paint.png" });
  await f.save("weirdsciencefw", { fan_image_url: "https://art.example/private-photo.jpg" });
  await f.notifications.sendPending();
  assert.match(f.requests[0].payload.text, /painted artwork/);
  assert.match(f.requests[1].payload.text, /a photo/);
  assert(f.requests.every(r => !r.body.includes("art.example")));
});

test("pending content and submitter email are not embedded in the notification", () => {
  const mail = notificationFor("graverobber", { id: "test-id", fan_name: '<img src=x onerror="bad">', fan_email: "private@example.net", message: "PRIVATE MESSAGE", fan_image_url: "PRIVATE PHOTO URL" }, {});
  assert(!mail.html.includes("<img"));
  assert(mail.html.includes("&lt;img"));
  assert(!JSON.stringify(mail).includes("private@example.net"));
  assert(!JSON.stringify(mail).includes("PRIVATE MESSAGE"));
  assert(!JSON.stringify(mail).includes("PRIVATE PHOTO URL"));
});

test("saving a post rolls back if its notification cannot be queued", async () => {
  const f = fixture(); f.failQueue();
  await assert.rejects(f.save("driver8remband", { message: "Do not lose my alert" }), /Queue write failed/);
  assert.equal(f.messages.length, 0);
  assert.equal(f.jobs.length, 0);
});

test("temporary delivery failure retries the same message without changing its provider key or body", async () => {
  let attempts = 0;
  const f = fixture({ request: async () => ++attempts === 1 ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ id: "provider-success" }) } });
  await f.save("driver8remband", { message: "Hello" });
  await f.notifications.sendPending();
  assert.equal(f.jobs[0].status, "retry");
  assert.equal(f.messages[0].is_approved, false);
  assert.equal(f.jobs[0].delay, 30);
  // JSONB does not preserve insertion order, and sender configuration can
  // change while an already-created email is awaiting a retry.
  f.jobs[0].payload_json = Object.fromEntries(Object.entries(f.jobs[0].payload_json).reverse());
  f.env.GRAFFITI_EMAIL_FROM = "Changed sender <other@example.com>";
  f.jobs[0].due = true;
  await f.notifications.sendPending();
  assert.equal(f.jobs[0].status, "sent");
  assert.equal(f.jobs[0].provider_id, "provider-success");
  assert.equal(f.requests[0].headers["Idempotency-Key"], f.requests[1].headers["Idempotency-Key"]);
  assert.equal(f.requests[0].body, f.requests[1].body);
  await f.notifications.sendPending();
  assert.equal(f.requests.length, 2);
});

test("concurrent worker triggers send only one batch and sent jobs are not repeated", async () => {
  const f = fixture();
  await f.save("graverobber", { message: "Hello" });
  await Promise.all([f.notifications.sendPending(), f.notifications.sendPending(), f.notifications.sendPending()]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.jobs[0].attempts, 1);
});

test("notification jobs survive missing email configuration and send after it is configured", async () => {
  const f = fixture({ configured: false });
  await f.save("weirdsciencefw", { message: "Hello" });
  await f.notifications.sendPending();
  assert.equal(f.requests.length, 0);
  assert.equal(f.jobs[0].status, "pending");
  f.env.RESEND_API_KEY = "new-test-key";
  f.env.GRAFFITI_EMAIL_FROM = "Band alerts <alerts@example.com>";
  await f.notifications.sendPending();
  assert.equal(f.jobs[0].status, "sent");
});

test("queue status reports only the selected band's destination and notifications", async () => {
  const f = fixture();
  await f.save("graverobber", { message: "Hello" });
  await f.save("driver8remband", { message: "Hello" });
  const state = await f.notifications.status("driver8remband");
  assert.equal(state.recipient, "driver8remband@gmail.com");
  assert.equal(state.recent.length, 1);
  assert.equal(state.recent[0].site_slug, "driver8remband");
  assert(!JSON.stringify(state).includes(f.env.RESEND_API_KEY));
});

test("unknown sites create no submission or notification and trusted destination overrides are validated", async () => {
  const f = fixture();
  assert.equal(await f.save("not-a-band", { message: "Hello" }), null);
  assert.equal(f.messages.length, 0);
  assert.equal(f.jobs.length, 0);
  assert.throws(() => bandFor("driver8remband", { GRAFFITI_DRIVER8_EMAIL: "one@example.com,two@example.com" }), /Invalid/);
});
