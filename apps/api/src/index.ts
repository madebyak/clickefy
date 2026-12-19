import * as Sentry from '@sentry/cloudflare';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';

import { withDb } from './middleware/with-db';
import { purgeDeletedUserAssets } from './lib/purge-assets';
import { health } from './routes/health';
import { billingRoute } from './routes/billing';
import { catalog } from './routes/catalog';
import { libraryRoute } from './routes/library';
import { categoriesRoute } from './routes/categories';
import { jobsRoute } from './routes/jobs';
import { assetsRoute, foldersRoute, projectsRoute } from './routes/projects';
import { mediaLibraryRoute } from './routes/media-library';
import { modelsRoute } from './routes/models';
import { notificationsRoute } from './routes/notifications';
import { templatesRoute } from './routes/templates';
import { adminBannersRoute } from './routes/admin-banners';
import { adminBillingRoute } from './routes/admin-billing';
import { adminAnalyticsRoute } from './routes/admin-analytics';
import { audioRoute } from './routes/audio';
import { toolsRoute } from './routes/tools';
import { trustedAssetsRoute } from './routes/trusted-assets';
import { adminPromptsRoute } from './routes/admin-prompts';
import { adminCreditsRoute } from './routes/admin-credits';
import { adminMeRoute } from './routes/admin-me';
import { adminMonitoringRoute } from './routes/admin-monitoring';
import { adminTeamRoute } from './routes/admin-team';
import { adminTranslateRoute } from './routes/admin-translate';
import { adminPushRoute } from './routes/admin-push';
import { adminReportsRoute } from './routes/admin-reports';
import { adminStatsRoute } from './routes/admin-stats';
import { adminUsersRoute } from './routes/admin-users';
import { creditsRoute } from './routes/credits';
import { devicesRoute } from './routes/devices';
import { internalPushRoute } from './routes/internal-push';
import { reportsRoute } from './routes/reports';
import { storeRoute } from './routes/store';
import { usersRoute } from './routes/users';
import { outputsRoute } from './routes/outputs';
import {
  uploadsAdminRoute,
  uploadsInternalRoute,
  uploadsPublicRoute,
  uploadsUserRoute,
} from './routes/uploads';
import { clerkWebhookRoute } from './routes/webhooks/clerk';
import { stripeWebhookRoute } from './routes/webhooks/stripe';
import { enforceDunningDeadline, reconcileLapsedSubscriptions } from './lib/dunning';
import { revenuecatWebhookRoute } from './routes/webhooks/revenuecat';
import type { AppEnv, Bindings } from './types';

const app = new Hono<AppEnv>();

app.use('*', logger());
app.use(
  '*',
  secureHeaders({
    // This API serves browser clients on other origins (admin on
    // localhost:3000, mobile app, etc.) — `same-origin` (the default)
    // would block <img> and <video> embeds. CORS still gates the
    // actual request paths.
    crossOriginResourcePolicy: 'cross-origin',
  }),
);
app.use(
  '*',
  cors({
    origin: (origin) => origin ?? '*',
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Clickfy-Client'],
    maxAge: 86400,
  }),
);
app.use('/v1/*', withDb());

app.get('/', (c) =>
  c.json({
    name: 'clickfy-api',
    status: 'ok',
    version: 'v1',
    docs: 'https://github.com/clickfy/clickfy/blob/main/docs/ARCHITECTURE.md',
  }),
);

app.route('/v1/health', health);
app.route('/v1/billing', billingRoute);
app.route('/v1/catalog', catalog);
app.route('/v1/library', libraryRoute);
app.route('/v1/categories', categoriesRoute);
app.route('/v1/admin/me', adminMeRoute);
app.route('/v1/admin/team', adminTeamRoute);
app.route('/v1/admin/monitoring', adminMonitoringRoute);
app.route('/v1/admin/templates', templatesRoute);
app.route('/v1/admin/translate', adminTranslateRoute);
app.route('/v1/admin/users', adminUsersRoute);
app.route('/v1/admin/reports', adminReportsRoute);
app.route('/v1/admin/stats', adminStatsRoute);
app.route('/v1/admin/push', adminPushRoute);
app.route('/v1/admin/banners', adminBannersRoute);
app.route('/v1/admin/credits', adminCreditsRoute);
app.route('/v1/admin/billing', adminBillingRoute);
app.route('/v1/admin/analytics', adminAnalyticsRoute);
app.route('/v1/admin/prompts', adminPromptsRoute);
app.route('/v1/credits', creditsRoute);
app.route('/v1/store', storeRoute);
app.route('/v1/devices', devicesRoute);
app.route('/v1/internal/push', internalPushRoute);
app.route('/v1/jobs', jobsRoute);
app.route('/v1/projects', projectsRoute);
app.route('/v1/folders', foldersRoute);
app.route('/v1/assets', assetsRoute);
app.route('/v1/models', modelsRoute);
app.route('/v1/audio', audioRoute);
app.route('/v1/tools', toolsRoute);
app.route('/v1/trusted-assets', trustedAssetsRoute);
app.route('/v1/notifications', notificationsRoute);
app.route('/v1/media', mediaLibraryRoute);
app.route('/v1/reports', reportsRoute);
app.route('/v1/users', usersRoute);
// `/v1/uploads/user` MUST be registered before the public GET route
// below, because Hono matches in registration order and the public
// route's `/:key{.+}` would otherwise swallow the literal `/user` path.
app.route('/v1/uploads/user', uploadsUserRoute);
app.route('/v1/uploads/internal', uploadsInternalRoute);
app.route('/v1/uploads', uploadsPublicRoute);
app.route('/v1/admin/uploads', uploadsAdminRoute);
app.route('/v1/outputs', outputsRoute);
app.route('/v1/webhooks/clerk', clerkWebhookRoute);
app.route('/v1/webhooks/revenuecat', revenuecatWebhookRoute);
app.route('/v1/webhooks/stripe', stripeWebhookRoute);

app.notFound((c) =>
  c.json({ error: { code: 'not_found', message: `Route ${c.req.path} not found` } }, 404),
);

app.onError((err, c) => {
  // Surface to Sentry. `withSentry` would catch *uncaught* errors, but
  // Hono's `onError` rescues them first and returns a 500 JSON body, so
  // we forward explicitly. Tag the user when known so the issue page
  // can show who tripped it.
  const clerkUserId = c.get('clerkUserId');
  if (clerkUserId) {
    Sentry.setUser({ id: clerkUserId });
  }
  Sentry.captureException(err, {
    tags: {
      route: c.req.path,
      method: c.req.method,
    },
  });
  console.error('Unhandled error:', err);
  return c.json(
    { error: { code: 'internal_error', message: err.message ?? 'Something went wrong' } },
    500,
  );
});

/**
 * Wrap the Hono handler with Sentry's Cloudflare SDK so the Worker
 * lifecycle (fetch, scheduled, queue) gets automatic error capture and
 * tracing. `withSentry` runs *before* any of our middleware, so it sees
 * every request — including ones rejected by CORS or rate limiting.
 *
 * The DSN is sourced from the `SENTRY_DSN` Worker secret. When unset
 * (e.g. local dev with `pnpm dev`), the wrapper short-circuits to a
 * no-op so you don't pollute the dashboard with test traffic.
 *
 * `tracesSampleRate: 0.1` keeps traces cheap while still giving us a
 * representative sample of real production latency.
 */
const handler = {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  /**
   * Cron (see wrangler.toml [triggers]). Runs HOURLY, and does two jobs.
   *
   *  - Every hour: cancel subscriptions that have been failing payment
   *    for more than 24 hours. Hourly rather than daily because a daily
   *    sweep turns a 24-hour policy into anything up to 48, and every
   *    extra hour is us paying model providers for someone whose card
   *    has already declined.
   *
   *  - At 03:00 UTC only: purge the R2 assets of users whose 30-day
   *    post-deletion grace window has elapsed. Guarded to only ever match
   *    soft-deleted rows — see `purgeDeletedUserAssets`.
   *
   * Both run under `waitUntil` and neither can block the other: a Stripe
   * outage during the sweep must not skip that day's retention purge,
   * which has its own legal clock.
   */
  scheduled: (event, env, ctx) => {
    ctx.waitUntil(
      enforceDunningDeadline(env)
        .then((r) => {
          if (r.cancelled > 0 || r.errors > 0) {
            console.log('[dunning]', JSON.stringify(r));
          }
        })
        .catch((err) => console.error('[dunning] sweep failed', err)),
    );

    if (new Date(event.scheduledTime).getUTCHours() === 3) {
      ctx.waitUntil(purgeDeletedUserAssets(env));

      // Once a day, check that the subscriptions we believe are live still
      // exist in Stripe. This is the backstop for a permanently lost
      // `customer.subscription.deleted` — without it, one undelivered
      // webhook means a free plan forever. Daily rather than hourly
      // because it costs a Stripe call per candidate and a day's delay on
      // an already-ended subscription harms nobody.
      ctx.waitUntil(
        reconcileLapsedSubscriptions(env)
          .then((r) => {
            if (r.ended > 0 || r.errors > 0) console.log('[reconcile]', JSON.stringify(r));
          })
          .catch((err) => console.error('[reconcile] sweep failed', err)),
      );
    }
  },
} satisfies ExportedHandler<Bindings>;

export default Sentry.withSentry(
  (env: Bindings) => ({
    dsn: env.SENTRY_DSN,
    environment: env.ENVIRONMENT,
    // We tag users manually from withCurrentUser; IPs add little signal
    // for a JSON API and put us closer to PII regulations than we want
    // to be by default.
    sendDefaultPii: false,
    tracesSampleRate: env.ENVIRONMENT === 'production' ? 0.1 : 1.0,
  }),
  handler,
);
