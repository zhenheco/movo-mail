/**
 * Movo Mail — Worker entrypoint.
 *
 * Exports:
 *   fetch  — Hono app: Access-guarded /api/* + SPA fallback to env.ASSETS
 *   email  — inbound Email Worker handler (delegates to handleInbound)
 */

import * as Sentry from "@sentry/cloudflare";
import { Hono } from "hono";
import type { Env } from "./types";
import type { AccessEnv } from "./middleware/access";
import { accessAuth } from "./middleware/access";
import { apiRoutes } from "./api/routes";
import { handleInbound } from "./email/inbound";
import { getMailboxByAddress } from "./db";
import { buildSentryOptions } from "./sentry";

const app = new Hono<AccessEnv>();

// Lightweight unauthenticated health check.
app.get("/healthz", (c) => c.json({ ok: true }));

// All /api/* routes require a valid Cloudflare Access JWT.
app.use("/api/*", accessAuth());
app.route("/api", apiRoutes());

// SPA fallback: serve static assets for everything else.
app.all("*", async (c) => {
  try {
    return await c.env.ASSETS.fetch(c.req.raw);
  } catch {
    return c.text("Asset unavailable", 502);
  }
});

app.onError((err, c) => {
  Sentry.captureException(err);
  return c.text("Internal Server Error", 500);
});

function fetch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Response | Promise<Response> {
  return app.fetch(request, env, ctx);
}

const sentryFetchWorker = Sentry.withSentry<Env>((env) => buildSentryOptions(env), {
  fetch,
});
const sentryFetch = sentryFetchWorker.fetch as unknown as typeof fetch;

const M365_ROUTE: Readonly<Record<string, string>> = {
  "hello@movo.com.my": "hello@movocommy.onmicrosoft.com",
  "customerservice@movo.com.my": "customerservice@movocommy.onmicrosoft.com",
  "finance@movo.com.my": "finance@movocommy.onmicrosoft.com",
  "refund@movo.com.my": "finance@movocommy.onmicrosoft.com",
  "merchantpayment@movo.com.my": "finance@movocommy.onmicrosoft.com",
  "movopartnerpayment@movo.com.my": "finance@movocommy.onmicrosoft.com",
};

const CF_COPY_RECIPIENTS = [
  "priss@movo.com.my",
  "suzanne@movo.com.my",
] as const;

const worker = {
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Response | Promise<Response> {
    return sentryFetch(request, env, ctx);
  },

  /**
   * Inbound Email Worker handler — the catch-all → worker SPLIT.
   *
   * CF Email Routing's catch-all is repointed at this handler, so every address
   * on the domain arrives here. We classify the recipient and either STORE or
   * FORWARD it:
   *   - recipient IS a managed mailbox (a row in D1 `mailboxes`) → store it via
   *     handleInbound (run on waitUntil so the runtime can ack promptly).
   *   - recipient is NOT managed → forward to env.FALLBACK_FORWARD, preserving
   *     the prior catch-all → acejou27 behavior. A non-managed message must
   *     NEVER be silently dropped.
   *
   * Note: higher-priority CF Email Routing rules (e.g. priss@ / kee@) forward
   * those addresses upstream, so they never reach this catch-all handler.
   *
   * Aliases resolve to their target mailbox, so M365 routing and CF copies key
   * off the TARGET address, not message.to.
   *
   * Resilience: a getMailboxByAddress() failure is treated as NON-managed (we
   * forward rather than risk dropping). A forward() rejection is caught and
   * logged — we deliberately do not rethrow here, since the message has already
   * been classified as non-storable and re-running email() would re-forward.
   */
  async email(
    message: ForwardableEmailMessage,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    // Default to NON-managed on classification failure: forwarding is safe
    // (never drops), whereas treating an unknown as managed would lose the mail.
    const mailbox = await getMailboxByAddress(env, message.to).catch(() => null);

    if (mailbox) {
      const m365Destination = M365_ROUTE[mailbox.address.trim().toLowerCase()];
      if (!m365Destination) {
        ctx.waitUntil(handleInbound(message, env));
        return;
      }

      // Archive first so a Microsoft delivery failure never loses the
      // Cloudflare copy. Priss and Suzanne receive independent CF inbox copies.
      await handleInbound(message, env, CF_COPY_RECIPIENTS);
      try {
        await message.forward(m365Destination);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.error(
          `[email] failed to forward managed mail for ${message.to} ` +
            `to ${m365Destination}: ${reason}`,
        );
      }
      return;
    }

    // Forward path — preserve catch-all behavior; never drop non-managed mail.
    if (!env.FALLBACK_FORWARD) {
      console.error(
        `[email] FALLBACK_FORWARD unset — refusing to drop non-managed mail for ${message.to}`,
      );
      message.setReject("temporary configuration error");
      return;
    }
    try {
      await message.forward(env.FALLBACK_FORWARD);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(
        `[email] failed to forward non-managed mail for ${message.to} ` +
          `to ${env.FALLBACK_FORWARD}: ${reason}`,
      );
    }
  },
} satisfies ExportedHandler<Env>;

export default worker;
