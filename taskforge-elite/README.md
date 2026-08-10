# TaskForge Elite — Puter.js 2026 Production Blueprint

## 8-Phase Execution Roadmap
1. **Bootstrap**: Deploy `worker.js` to Puter Workers. Deploy `index.html` to Puter Hosting.
2. **Environment**: Inject `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` via Puter Dashboard (NEVER hardcode).
3. **Admin Bootstrap**: Make ONE manual POST request to `/api/admin/bootstrap` while logged in. This promotes you to Admin, grants 100 credits, and permanently self-deactivates the endpoint (returns 404 hereafter).
4. **Webhooks**: Point Stripe Webhooks to `https://<your-worker>.puter.work/stripe/webhook`.
5. **Core CRUD**: Test tier limits (50 todos for Free).
6. **AI-Native**: Test `user.puter.ai` User-Pays model.
7. **Attachments**: Test 1MB (Free) vs 10MB (Pro) limits via Puter FS.
8. **Admin Economy**: Run `/api/admin/stats` 100 times. On the 101st time, verify the HTTP 402 auto-redirect to Stripe Checkout.

## Architecture Notes
- **Zero Dependencies**: Stripe Webhooks verified via native Web Crypto API (`crypto.subtle`).
- **Isolated Storage**: Attachments stored in `me.puter.fs` under `taskforge/{uuid}/{todoId}/...`
- **Margin Optimization**: Admin credits cost you $0.01 in compute, but sell for $5.00. Pure profit.
