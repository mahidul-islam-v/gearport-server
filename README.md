# GearPort Server

`gearport-server` is the Express API for GearPort, an equipment rental marketplace for Bangladesh. The [GearPort Client](https://github.com/mahidul-islam-v/gearport-client) handles sign-in with Better Auth. Express uses its JWTs and checks current roles and ownership against the shared MongoDB database.

The [Render API](https://gearport-server.onrender.com/health) is deployed for the [Vercel frontend](https://gearport-client.vercel.app). At deployment verification, `/health`, `/ready` and `/api/equipment` returned HTTP 200. The catalog was empty, and the API allowed requests from the Vercel origin. Hosted sign-in requires the client database and authentication settings. Photo uploads, Stripe test checkout and completion emails need ImgBB, Stripe and SMTP configuration in the API, respectively.

## Features

- Serve the approved equipment catalog with search, filters, sorting and pagination. Manage Owner listings, Admin moderation, Customer favorites and ImgBB photo uploads.
- Validate prices and inventory, start 30-minute inventory holds and reconcile BDT Stripe Checkout in test mode. A verified payment creates one booking and one payment record.
- Serve scoped rental history and dashboards. Complete eligible rentals after the Dhaka end date and queue an email for the renter and owner.

## Run locally

Use Node.js 24, npm 10 or later and a MongoDB replica set that supports transactions. Run the following from the API repository in PowerShell.

```powershell
npm ci
Copy-Item .env.example .env
```

Set `MONGODB_URI` and `MONGODB_DB` to the same replica set and database used by the client. Keep `AUTH_ORIGIN` identical to the client's `BETTER_AUTH_URL`. The local defaults are `http://127.0.0.1:3000` for the client and `http://127.0.0.1:4000` for the API.

```powershell
npm run dev
```

`GET /health` checks the HTTP process. `GET /ready` checks MongoDB and returns `503` when the database is unavailable.

- Set `IMGBB_API_KEY` to enable equipment photo uploads.
- Set `STRIPE_SECRET_KEY` to a test-mode server key and set `STRIPE_WEBHOOK_SECRET` to the matching signing secret to enable checkout. Route test events to `POST /api/webhooks/stripe`. Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`.
- Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY` and `SMTP_FROM` for completion emails. Set `SMTP_USER` and `SMTP_PASS` together if required. Use `starttls` or `tls` for a hosted relay.

After `npm run build`, an operator can promote a registered Customer to the first Admin with `npm run bootstrap-admin -- <customer-id>`. Sign up through the client and use the MongoDB ID of the Customer account you want to promote. This setup can succeed only once. Keep evaluator access private.

For local sample listings, use the same `gearport_demo` database in both apps and promote a separate account to Owner in the Admin dashboard. Run `npm run seed:demo -- --local-demo <owner-id>` against an unauthenticated loopback MongoDB replica set outside production.

## Local checks

Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run format:check` and `npm run build`. The tests use an isolated MongoDB replica set and may download the configured MongoDB binary on the first run. Use `npm start` to run the compiled API and check `/health` and `/ready` again.

## Deploy to Render

1. Create a Render Free web service from the API repository. Select Node.js 24 using the `NODE_VERSION` environment setting. Use `npm ci --include=dev && npm run build` as the build command and `npm start` as the start command.
2. Set `HOST=0.0.0.0` and let Render supply `PORT`. Set `MONGODB_URI` and `MONGODB_DB` for the shared MongoDB Atlas replica set. Set `AUTH_ORIGIN` to the stable Vercel HTTPS origin so CORS and JWT verification use the same frontend. Configure any provider credentials in Render's environment settings.
3. Use `/health` for the platform probe. Check `/ready` separately, then verify authorized API access, photo-upload CORS, Stripe test checkout in BDT and webhook delivery against the deployed services. Create the first Admin from a trusted environment with database access if the hosting plan has no shell.

A free instance can sleep while idle. Completion jobs and checkout reconciliation run inside the API process and resume after it wakes or restarts. Cold starts can also delay requests. Confirm the plan allows outbound connections to your SMTP relay's port and test delivery. Completion notices stay queued while SMTP is unconfigured.

## Packages

The API uses `express`, `mongodb`, `jose`, `stripe`, `node-cron`, `nodemailer` and `zod`. The integration tests use `tsx`, `mongodb-memory-server` and Better Auth with its MongoDB adapter.
