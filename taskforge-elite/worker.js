// ============================================================
// TaskForge Elite — Puter.js Serverless Worker (2026 Production)
// Zero external DB. Zero backend servers. Pure Puter.js.
// ============================================================

// Runtime secrets (injected via Puter Dashboard, NEVER in code)
const STRIPE_SECRET = globalThis.STRIPE_SECRET_KEY || (typeof process !== 'undefined' && process.env ? process.env.STRIPE_SECRET_KEY : null);
const STRIPE_WEBHOOK_SECRET = globalThis.STRIPE_WEBHOOK_SECRET || (typeof process !== 'undefined' && process.env ? process.env.STRIPE_WEBHOOK_SECRET : null);

const KV = 'tf';
const FREE_TODO_LIMIT = 50;
const FREE_AI_LIMIT = 10;
const FREE_ATTACH_LIMIT = 3;
const FREE_ATTACH_SIZE = 1 * 1024 * 1024; // 1MB
const PRO_ATTACH_SIZE = 10 * 1024 * 1024; // 10MB
const RATE_FREE = 30;
const RATE_PRO = 300;

// --- Security & Stripe Utilities (Zero npm dependencies) ---
const nowMin = () => Math.floor(Date.now() / 60000);
const sanitizeFilename = (name) => name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);

async function verifyStripeWebhook(payload, sigHeader, secret) {
    const parts = sigHeader.split(',').reduce((acc, part) => {
        const [k, v] = part.split('='); acc[k.trim()] = v; return acc;
    }, {});
    if (!parts.t || !parts.v1) throw new Error('Invalid signature header');
    const signedPayload = `${parts.t}.${payload}`;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload));
    const digest = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
    if (digest !== parts.v1) throw new Error('Invalid signature');
    return JSON.parse(payload);
}

async function createStripeSession(uuid, mode, metadata, lineItems) {
    if (!STRIPE_SECRET) throw new Error('Stripe not configured');
    const body = new URLSearchParams({
        'mode': mode, 'payment_method_types[0]': 'card', 'client_reference_id': uuid,
        'success_url': 'https://taskforge.puter.site/?success=1', 'cancel_url': 'https://taskforge.puter.site/?cancel=1'
    });
    Object.entries(metadata).forEach(([k, v]) => body.append(`metadata[${k}]`, v));
    lineItems.forEach((item, i) => {
        body.append(`line_items[${i}][price_data][currency]`, 'usd');
        body.append(`line_items[${i}][price_data][product_data][name]`, item.name);
        body.append(`line_items[${i}][price_data][unit_amount]`, item.amount);
        body.append(`line_items[${i}][quantity]`, '1');
    });
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${STRIPE_SECRET}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
    });
    return res.json();
}

// --- KV & Rate Limiting ---
async function checkRate(me, uuid, tier) {
    const key = `${KV}:rl:${uuid}:${nowMin()}`;
    const cur = (await me.puter.kv.get(key)) || 0;
    const lim = (tier === 'pro' || tier === 'team') ? RATE_PRO : RATE_FREE;
    if (cur >= lim) return false;
    await me.puter.kv.set(key, cur + 1, { ttl: 120 });
    return true;
}
const getTier = async (me, uuid) => (await me.puter.kv.get(`${KV}:${uuid}:tier`)) || 'free';
const getRole = async (me, uuid) => (await me.puter.kv.get(`${KV}:${uuid}:role`)) || 'user';
const getTodos = async (me, uuid) => (await me.puter.kv.get(`${KV}:${uuid}:todos`)) || [];
const setTodos = async (me, uuid, list) => await me.puter.kv.set(`${KV}:${uuid}:todos`, list);
const audit = async (me, entry) => await me.puter.kv.set(`${KV}:audit:${Date.now()}:${crypto.randomUUID().slice(0,8)}`, { ...entry, ts: new Date().toISOString() }, { ttl: 2592000 });

// --- Response Helpers ---
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
const unauthorized = () => json({ error: 'Unauthorized' }, 401);
const forbidden = (msg) => json({ error: msg || 'Forbidden' }, 403);
const tooMany = () => json({ error: 'Rate limit exceeded' }, 429);
const notFound = () => json({ error: 'Not found' }, 404);

// ============================================================
// ROUTES
// ============================================================
router.options('/*path', async () => new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }}));
router.get('/api/health', async () => json({ status: 'ok', version: '2.1.0-elite', platform: 'puter.js' }));
router.get('/api/me', async ({ user, me }) => {
    if (!user?.uuid) return unauthorized();
    // Track global user count
    const tracked = await me.puter.kv.get(`${KV}:${user.uuid}:tracked`);
    if (!tracked) {
        await me.puter.kv.set(`${KV}:${user.uuid}:tracked`, true);
        const uc = (await me.puter.kv.get(`${KV}:global:user_count`)) || 0;
        await me.puter.kv.set(`${KV}:global:user_count`, uc + 1);
    }
    const role = await getRole(me, user.uuid);
    const credits = (await me.puter.kv.get(`${KV}:${user.uuid}:admin_credits`)) || 0;
    return json({ uuid: user.uuid, username: user.username, role, adminCredits: role === 'admin' ? credits : undefined });
});

// --- CORE CRUD ---
router.get('/api/todos', async ({ user, me }) => {
    if (!user?.uuid) return unauthorized();
    const tier = await getTier(me, user.uuid);
    if (!await checkRate(me, user.uuid, tier)) return tooMany();
    const todos = await getTodos(me, user.uuid);
    const aiCount = (await me.puter.kv.get(`${KV}:${user.uuid}:ai_count`)) || 0;
    return json({ success: true, data: todos, tier, meta: { limit: tier === 'free' ? FREE_TODO_LIMIT : 'unlimited', count: todos.length, aiRemaining: Math.max(0, FREE_AI_LIMIT - aiCount) } });
});

router.post('/api/todos', async ({ request, user, me }) => {
    if (!user?.uuid) return unauthorized();
    const tier = await getTier(me, user.uuid);
    if (!await checkRate(me, user.uuid, tier)) return tooMany();
    let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
    if (!body.title || typeof body.title !== 'string') return json({ error: 'Title required' }, 400);
    const todos = await getTodos(me, user.uuid);
    if (tier === 'free' && todos.length >= FREE_TODO_LIMIT) return json({ error: 'Free tier limit reached.', code: 'TIER_LIMIT' }, 403);
    
    const todo = { id: crypto.randomUUID(), title: body.title.trim().slice(0, 500), completed: false, priority: body.priority || 'medium', category: body.category || 'inbox', aiGenerated: false, attachments: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    todos.unshift(todo);
    await setTodos(me, user.uuid, todos);
    
    const gc = (await me.puter.kv.get(`${KV}:global:todo_count`)) || 0;
    await me.puter.kv.set(`${KV}:global:todo_count`, gc + 1);
    await audit(me, { actor: user.uuid, action: 'todo:create', target: todo.id });
    return json({ success: true, data: todo }, 201);
});

router.post('/api/todos/ai-create', async ({ request, user, me }) => {
    if (!user?.uuid) return unauthorized();
    const tier = await getTier(me, user.uuid);
    if (!await checkRate(me, user.uuid, tier)) return tooMany();
    let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
    if (tier === 'free') {
        const aiCount = (await me.puter.kv.get(`${KV}:${user.uuid}:ai_count`)) || 0;
        if (aiCount >= FREE_AI_LIMIT) return json({ error: 'Daily AI limit reached.', code: 'AI_LIMIT' }, 403);
        await me.puter.kv.set(`${KV}:${user.uuid}:ai_count`, aiCount + 1, { ttl: 86400 });
    }
    const prompt = `Parse this todo into JSON with keys: title (string), priority (low|medium|high), category (work|personal|shopping|health|inbox). Input: "${body.text}"`;
    let parsed;
    try {
        const aiResp = await user.puter.ai.chat(prompt, { model: 'claude-sonnet-5', stream: false });
        const content = aiResp.message?.content || aiResp;
        const jsonMatch = content.match(/\{[\s\S]*?\}/);
        parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : JSON.parse(content);
    } catch (e) { parsed = { title: body.text.slice(0, 80), priority: 'medium', category: 'inbox' }; }
    
    const todos = await getTodos(me, user.uuid);
    if (tier === 'free' && todos.length >= FREE_TODO_LIMIT) return json({ error: 'Free tier limit reached.' }, 403);
    const todo = { id: crypto.randomUUID(), title: (parsed.title || body.text).slice(0, 80), completed: false, priority: parsed.priority || 'medium', category: parsed.category || 'inbox', aiGenerated: true, attachments: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    todos.unshift(todo);
    await setTodos(me, user.uuid, todos);
    await audit(me, { actor: user.uuid, action: 'todo:ai_create', target: todo.id });
    return json({ success: true, data: todo }, 201);
});

router.put('/api/todos/:id', async ({ request, params, user, me }) => {
    if (!user?.uuid) return unauthorized();
    if (!await checkRate(me, user.uuid, await getTier(me, user.uuid))) return tooMany();
    let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
    const todos = await getTodos(me, user.uuid);
    const idx = todos.findIndex(t => t.id === params.id);
    if (idx === -1) return notFound();
    ['title','completed','priority','category'].forEach(k => { if (body[k] !== undefined) todos[idx][k] = body[k]; });
    todos[idx].updatedAt = new Date().toISOString();
    await setTodos(me, user.uuid, todos);
    return json({ success: true, data: todos[idx] });
});

router.delete('/api/todos/:id', async ({ params, user, me }) => {
    if (!user?.uuid) return unauthorized();
    if (!await checkRate(me, user.uuid, await getTier(me, user.uuid))) return tooMany();
    const todos = await getTodos(me, user.uuid);
    const target = todos.find(t => t.id === params.id);
    if (!target) return notFound();
    if (target.attachments?.length) for (const att of target.attachments) try { await me.puter.fs.delete(att.path); } catch {}
    await setTodos(me, user.uuid, todos.filter(t => t.id !== params.id));
    const gc = (await me.puter.kv.get(`${KV}:global:todo_count`)) || 0;
    if (gc > 0) await me.puter.kv.set(`${KV}:global:todo_count`, gc - 1);
    return json({ success: true, deleted: params.id });
});

// --- FILE ATTACHMENTS (Puter FS) ---
router.post('/api/todos/:id/attachments', async ({ request, params, user, me }) => {
    if (!user?.uuid) return unauthorized();
    const tier = await getTier(me, user.uuid);
    if (!await checkRate(me, user.uuid, tier)) return tooMany();
    const todos = await getTodos(me, user.uuid);
    const todo = todos.find(t => t.id === params.id);
    if (!todo) return notFound();
    const maxSize = tier === 'free' ? FREE_ATTACH_SIZE : PRO_ATTACH_SIZE;
    if ((todo.attachments?.length || 0) >= (tier === 'free' ? FREE_ATTACH_LIMIT : 100)) return json({ error: 'Attachment limit reached' }, 403);
    
    let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
    if (!body.filename || !body.data) return json({ error: 'filename and base64 data required' }, 400);
    const binary = Uint8Array.from(atob(body.data), c => c.charCodeAt(0));
    if (binary.length > maxSize) return json({ error: `File too large. Max ${Math.round(maxSize/1024/1024)}MB` }, 413);
    
    const safeName = sanitizeFilename(body.filename);
    const path = `taskforge/${user.uuid}/${params.id}/${Date.now()}_${safeName}`;
    await me.puter.fs.write(path, binary);
    
    const attachment = { id: crypto.randomUUID(), filename: safeName, path, size: binary.length, mimetype: body.mimetype || 'application/octet-stream', uploadedAt: new Date().toISOString() };
    todo.attachments = todo.attachments || [];
    todo.attachments.push(attachment);
    todo.updatedAt = new Date().toISOString();
    await setTodos(me, user.uuid, todos);
    return json({ success: true, data: attachment }, 201);
});

router.get('/api/todos/:id/attachments/:attId', async ({ params, user, me }) => {
    if (!user?.uuid) return unauthorized();
    const todo = (await getTodos(me, user.uuid)).find(t => t.id === params.id);
    const att = todo?.attachments?.find(a => a.id === params.attId);
    if (!att) return notFound();
    try {
        const data = await me.puter.fs.read(att.path);
        return new Response(data, { status: 200, headers: { 'Content-Type': att.mimetype, 'Content-Disposition': `inline; filename="${att.filename}"` } });
    } catch { return notFound(); }
});

router.delete('/api/todos/:id/attachments/:attId', async ({ params, user, me }) => {
    if (!user?.uuid) return unauthorized();
    const todos = await getTodos(me, user.uuid);
    const todo = todos.find(t => t.id === params.id);
    const attIdx = todo?.attachments?.findIndex(a => a.id === params.attId);
    if (attIdx === -1 || attIdx === undefined) return notFound();
    try { await me.puter.fs.delete(todo.attachments[attIdx].path); } catch {}
    todo.attachments.splice(attIdx, 1);
    await setTodos(me, user.uuid, todos);
    return json({ success: true, deleted: params.attId });
});

// --- STRIPE WEBHOOK & ADMIN ECONOMY ---
router.post('/stripe/webhook', async ({ request, me }) => {
    const payload = await request.text();
    const sig = request.headers.get('stripe-signature');
    if (!sig || !STRIPE_WEBHOOK_SECRET) return json({ error: 'Missing signature' }, 400);
    let event;
    try { event = await verifyStripeWebhook(payload, sig, STRIPE_WEBHOOK_SECRET); } catch (e) { return json({ error: 'Invalid signature' }, 400); }
    
    if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const uuid = session.client_reference_id;
        if (session.metadata?.type === 'admin_credits') {
            const cur = (await me.puter.kv.get(`${KV}:${uuid}:admin_credits`)) || 0;
            await me.puter.kv.set(`${KV}:${uuid}:admin_credits`, cur + 100);
        } else if (session.metadata?.tier) {
            await me.puter.kv.set(`${KV}:${uuid}:tier`, session.metadata.tier);
        }
        if (session.amount_total) {
            const rev = (await me.puter.kv.get(`${KV}:global:revenue`)) || 0;
            await me.puter.kv.set(`${KV}:global:revenue`, rev + session.amount_total);
        }
    }
    return json({ received: true });
});

router.post('/api/admin/bootstrap', async ({ user, me }) => {
    if (!user?.uuid) return unauthorized();
    if (await me.puter.kv.get(`${KV}:admin:bootstrapped`)) return notFound(); // Self-deactivates
    await me.puter.kv.set(`${KV}:${user.uuid}:role`, 'admin');
    await me.puter.kv.set(`${KV}:${user.uuid}:admin_credits`, 100);
    await me.puter.kv.set(`${KV}:admin:bootstrapped`, true);
    return json({ success: true, role: 'admin', credits: 100, warning: 'Endpoint permanently disabled.' });
});

router.post('/api/admin/stats', async ({ user, me }) => {
    if (!user?.uuid) return unauthorized();
    if ((await getRole(me, user.uuid)) !== 'admin') return forbidden('Admin access required');
    const key = `${KV}:${user.uuid}:admin_credits`;
    let credits = (await me.puter.kv.get(key)) || 0;
    
    if (credits <= 0) {
        try {
            const session = await createStripeSession(user.uuid, 'payment', { type: 'admin_credits' }, [{ name: 'TaskForge Admin Credit Pack (100 credits)', amount: '500' }]);
            return json({ error: 'Admin credit exhausted', code: 'PAYMENT_REQUIRED', checkoutUrl: session.url }, 402);
        } catch (e) { return json({ error: 'Payment system unavailable' }, 500); }
    }
    await me.puter.kv.set(key, credits - 1);
    return json({ success: true, creditsRemaining: credits - 1, data: { totalTodos: (await me.puter.kv.get(`${KV}:global:todo_count`)) || 0, totalUsers: (await me.puter.kv.get(`${KV}:global:user_count`)) || 0, totalRevenue: (await me.puter.kv.get(`${KV}:global:revenue`)) || 0, margin: '98%' } });
});

router.get('/*path', async () => new Response('Not Found', { status: 404 }));
