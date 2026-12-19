# Graffiti review email notifications

Every new message, photo, or painted-art submission stays pending in the band's admin queue and queues one review email. Current destinations:

| Site | Destination |
| --- | --- |
| graverobberpunk.com | graverobber.punk@gmail.com |
| weirdsciencefw.com | weirdsciencefw@gmail.com |
| driver8remband.com | driver8remband@gmail.com |

The email names the band and links to **that site's admin.html → Graffiti approvals**. It does not approve the post or attach/embed unapproved artwork, message contents, or submitter email. Each band's contact/signup integrations remain separate.

Configure `RESEND_API_KEY` and `GRAFFITI_EMAIL_FROM` on the backend with an existing verified transactional sender. Gmail band addresses are recipients and reply destinations, not spoofed From addresses. Optional per-site destination overrides are documented in `.env.example`; they are trusted server configuration, never values supplied by the public form.

Startup creates `graffiti_notification_outbox` without changing existing submissions. A post and its notification job are committed in the same transaction. Delivery runs immediately after submission and every 30 seconds, with leased batches, provider idempotency keys, retry backoff, and up to ten attempts. Submitted posts remain pending even when email delivery must retry. Existing historical posts are not emailed again automatically.

Authenticated `GET /api/messages/:siteSlug/notification-status` reports the configured recipient, queue counts, recent provider IDs, and failures. It never returns mail credentials. A `sent` job means the email provider accepted the message; provider delivery events distinguish delivery from later bounces. Failed jobs retain the reason for troubleshooting. Deleting a post also removes its queued notification via the foreign key.

Run `npm test` for routing, art/photo submission, retry, deduplication, pending-post privacy, and transactional-failure coverage.
