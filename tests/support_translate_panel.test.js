'use strict';

/**
 * Manual Vietnamese <-> English translation panel.
 *
 * Drives the REAL route module and the REAL SupportTranslator/DeepSeek adapter;
 * only `fetch` is faked, and it answers from the request body it was actually
 * sent. The auth gates are the same shape as server.js (session -> admin), and a
 * separate source assertion pins that server.js wires the real middleware.
 *
 * What these tests are for:
 *   - access: no session 401, customer 403, administrator 200
 *   - both directions, with the operator's own reply never rewritten
 *   - preservation of URLs, amounts, percentages and emoji, and an explicit
 *     warning when the model changed one
 *   - fail-closed on the customer-facing direction
 *   - no credential or message text in responses or logs
 *   - the page itself: both sections, both copy buttons, valid inline script
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
    registerSupportTranslateRoutes,
    resolvePanelTranslator,
    createRateLimiter,
    ROUTE,
    STATUS_ROUTE,
    MAX_INPUT_CHARS
} = require('../services/supportTranslateRoutes');
const { protectedTokenDiff } = require('../services/support/TranslationValueGuard');
const { createSupportTranslator } = require('../services/support/SupportTranslator');

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'public', 'translate.html');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const PAGE_SRC = fs.readFileSync(PAGE, 'utf8');

const FAKE_KEY = 'sk-test-not-a-real-key-0001';
const ADMIN = { id: 42, email: 'admin@example.com', isAdmin: true };
const CUSTOMER = { id: 43, email: 'customer@example.com', isAdmin: false };

// --------------------------------------------------------------- harness ---

function makeApp() {
    const routes = [];
    // Express flattens array arguments, so `[auth, admin]` is one guard list.
    const flatten = (mw) => mw.reduce((all, item) => all.concat(Array.isArray(item) ? flatten(item) : [item]), []);
    const app = {
        get(p, ...mw) { routes.push({ method: 'GET', path: p, mw: flatten(mw) }); },
        post(p, ...mw) { routes.push({ method: 'POST', path: p, mw: flatten(mw) }); }
    };
    return { app, routes };
}

function findRoute(routes, method, routePath) {
    const hit = routes.find((r) => r.method === method
        && (r.path === routePath || (Array.isArray(r.path) && r.path.indexOf(routePath) !== -1)));
    assert.ok(hit, 'route not registered: ' + method + ' ' + routePath);
    return hit;
}

function makeRes() {
    return {
        statusCode: 200,
        body: null,
        headers: {},
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
        set(name, value) { this.headers[String(name).toLowerCase()] = value; return this; },
        setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; return this; }
    };
}

/** Run a captured route through its middleware chain, like Express would. */
async function invoke(route, req) {
    const res = makeRes();
    async function step(index) {
        if (index >= route.mw.length) return;
        let advanced = false;
        const next = () => { advanced = true; };
        await route.mw[index](req, res, next);
        if (advanced) await step(index + 1);
    }
    await step(0);
    return res;
}

// The same contract as the real middleware: a session first, then the admin flag.
function fakeAuth(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    return next();
}
function fakeAdmin(req, res, next) {
    if (!req.user || !req.user.isAdmin) return res.status(403).json({ error: 'Admin required' });
    return next();
}

function makeTranslator(handler) {
    const calls = [];
    const logs = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, init, body });
        return handler(body, calls.length);
    };
    const translator = createSupportTranslator({
        env: {
            SUPPORT_TRANSLATION_ENABLED: 'true',
            SUPPORT_TRANSLATION_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: FAKE_KEY
        },
        fetchImpl,
        logger: { warn: (m) => logs.push(String(m)) }
    });
    return { translator, calls, logs };
}

function reply(content) {
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }) };
}

function setup(handler, options) {
    const opts = options || {};
    const { app, routes } = makeApp();
    const bucket = makeTranslator(handler);
    const panelLogs = [];
    registerSupportTranslateRoutes(app, Object.assign({
        authMiddleware: fakeAuth,
        adminMiddleware: fakeAdmin,
        sharedTranslator: bucket.translator,
        env: { SUPPORT_TRANSLATION_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: FAKE_KEY },
        logger: { log: (m) => panelLogs.push(String(m)), warn: (m) => panelLogs.push(String(m)) }
    }, opts.deps || {}));
    return { routes, calls: bucket.calls, logs: bucket.logs, panelLogs };
}

function post(routes, body, user) {
    return invoke(findRoute(routes, 'POST', ROUTE), { user, body });
}

// ------------------------------------------------------------------ gate ---

test('both routes sit behind the session and admin gates, in that order', () => {
    const { routes } = setup((body) => reply('ok'));
    for (const [method, routePath] of [['POST', ROUTE], ['GET', STATUS_ROUTE]]) {
        const route = findRoute(routes, method, routePath);
        assert.strictEqual(route.mw.length, 3, routePath + ' has guards + handler');
        assert.strictEqual(route.mw[0], fakeAuth, routePath + ' requires a session');
        assert.strictEqual(route.mw[1], fakeAdmin, routePath + ' requires an administrator');
    }
    assert.ok(SERVER_SRC.indexOf('registerSupportTranslateRoutes(app') !== -1,
        'server.js registers the panel routes');
    assert.ok(/registerSupportTranslateRoutes\(app,\s*\{[\s\S]{0,200}authMiddleware,[\s\S]{0,120}adminMiddleware/.test(SERVER_SRC),
        'server.js passes the real authMiddleware and adminMiddleware');
});

test('a request with no session is refused before anything is translated', async () => {
    const { routes, calls } = setup((body) => reply('Xin chào'));
    const res = await post(routes, { direction: 'vi-en', text: 'Xin chào' }, null);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(calls.length, 0, 'no provider call is made');
});

test('a signed-in customer is refused', async () => {
    const { routes, calls } = setup((body) => reply('Hello'));
    const res = await post(routes, { direction: 'vi-en', text: 'Xin chào' }, CUSTOMER);
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(calls.length, 0);
});

// ------------------------------------------------------------ directions ---

test('Vietnamese -> English returns the English translation', async () => {
    const { routes, calls } = setup(() => reply('Hello, I would like to make a deposit.'));
    const res = await post(routes, {
        direction: 'vi-en',
        text: 'Xin chào, tôi muốn nạp tiền.'
    }, ADMIN);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.translation, 'Hello, I would like to make a deposit.');
    assert.strictEqual(res.body.warning, null);
    assert.strictEqual(calls.length, 1);
    // The prompt names both languages and the message itself.
    const sent = JSON.stringify(calls[0].body);
    assert.ok(sent.indexOf('Vietnamese') !== -1 && sent.indexOf('English') !== -1, 'both languages named');
    assert.ok(sent.indexOf('Xin chào, tôi muốn nạp tiền.') !== -1, 'the message reaches the model');
});

test('English -> Vietnamese returns the Vietnamese reply and does not rewrite it', async () => {
    const source = 'Thanks John, your deposit of $50 is confirmed. I will check it today.';
    const { routes, calls } = setup(() => reply('Cảm ơn John, khoản nạp 50 USD của bạn đã được xác nhận. Tôi sẽ kiểm tra hôm nay.'));
    const res = await post(routes, { direction: 'en-vi', text: source }, ADMIN);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.translation,
        'Cảm ơn John, khoản nạp 50 USD của bạn đã được xác nhận. Tôi sẽ kiểm tra hôm nay.');
    assert.strictEqual(calls[0].body.messages[1].content.indexOf(source) !== -1, true,
        'the operator wording is sent verbatim');
});

test('unsupported direction, empty text and oversized text are rejected without a provider call', async () => {
    const { routes, calls } = setup(() => reply('x'));
    const bad = await post(routes, { direction: 'en-es', text: 'hello' }, ADMIN);
    assert.strictEqual(bad.statusCode, 400);
    assert.strictEqual(bad.body.error, 'invalid-direction');

    const empty = await post(routes, { direction: 'vi-en', text: '   ' }, ADMIN);
    assert.strictEqual(empty.statusCode, 400);
    assert.strictEqual(empty.body.error, 'empty-text');

    const missing = await post(routes, { direction: 'vi-en' }, ADMIN);
    assert.strictEqual(missing.statusCode, 400);

    const long = await post(routes, { direction: 'vi-en', text: 'a'.repeat(MAX_INPUT_CHARS + 1) }, ADMIN);
    assert.strictEqual(long.statusCode, 413);
    assert.strictEqual(long.body.error, 'too-long');

    assert.strictEqual(calls.length, 0);
});

// ----------------------------------------------------------- preservation ---

test('URLs, amounts, percentages, names and emoji survive and produce no warning', async () => {
    const source = 'Mình gửi 1,200 USDT (75%) tới TRC20 nhé: https://arbitrix.pro/deposit 😀👍';
    const english = 'Please send 1,200 USDT (75%) to TRC20: https://arbitrix.pro/deposit 😀👍';
    const { routes } = setup(() => reply(english));
    const res = await post(routes, { direction: 'vi-en', text: source }, ADMIN);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.translation, english);
    assert.strictEqual(res.body.warning, null, 'nothing was altered');
});

test('a changed amount in the reading direction is surfaced as a warning, not hidden', async () => {
    const source = 'Tôi đã gửi 1,200 USDT vào hôm qua rồi.';
    const english = 'I already sent 1,000 USDT yesterday.';
    const { routes } = setup(() => reply(english));
    const res = await post(routes, { direction: 'vi-en', text: source }, ADMIN);
    assert.strictEqual(res.statusCode, 200, 'the operator still gets the text');
    assert.ok(res.body.warning, 'a warning is attached');
    assert.strictEqual(res.body.warning.code, 'values-changed');
    assert.ok(res.body.warning.values.some((v) => v.indexOf('1200') !== -1 || v.indexOf('1000') !== -1),
        'the changed figure is named: ' + JSON.stringify(res.body.warning));
});

test('a dropped emoji is reported in the warning', async () => {
    const { routes } = setup(() => reply('Hello, thank you for your message.'));
    const res = await post(routes, { direction: 'vi-en', text: 'Chào bạn, cảm ơn nhé 😀' }, ADMIN);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.warning);
    assert.deepStrictEqual(res.body.warning.emoji, ['\u{1F600}']);
});

test('English -> Vietnamese is refused when the translation changes an amount', async () => {
    const { routes } = setup(() => reply('Khoản tối thiểu là 500 đô la.'));
    const res = await post(routes, {
        direction: 'en-vi',
        text: 'The minimum deposit is $50.'
    }, ADMIN);
    assert.strictEqual(res.statusCode, 422, 'customer-facing text fails closed');
    assert.strictEqual(res.body.error, 'fidelity');
    assert.strictEqual(res.body.translation, undefined, 'no altered text is handed back');
});

test('English -> Vietnamese is refused when the model drops an emoji', async () => {
    const { routes } = setup(() => reply('Cảm ơn bạn rất nhiều.'));
    const res = await post(routes, { direction: 'en-vi', text: 'Thank you so much 😀' }, ADMIN);
    assert.strictEqual(res.statusCode, 422, 'a dropped emoji is withheld too');
    assert.deepStrictEqual(res.body.violations, ['missing-emoji:\u{1F600}']);
});

test('English -> Vietnamese is refused when the model leaves a long run in English', async () => {
    const { routes } = setup(() => reply('Your deposit is confirmed and it will arrive in the account soon.'));
    const res = await post(routes, {
        direction: 'en-vi',
        text: 'Your deposit is confirmed and it will arrive in the account soon.'
    }, ADMIN);
    assert.strictEqual(res.statusCode, 422);
    assert.ok(['partially-translated', 'echo'].indexOf(res.body.error) !== -1, res.body.error);
});

test('NO_ANSWER from the model is a service failure, never text to send', async () => {
    const { routes } = setup(() => reply('NO_ANSWER'));
    const res = await post(routes, { direction: 'en-vi', text: 'Your deposit is confirmed.' }, ADMIN);
    assert.strictEqual(res.statusCode, 502);
    assert.strictEqual(res.body.error, 'no-answer');
    assert.strictEqual(res.body.translation, undefined);
});

test('a provider error is a 502 with a fixed message and no provider detail', async () => {
    const { routes } = setup(() => ({ ok: false, status: 500, json: async () => ({ error: { message: 'boom ' + FAKE_KEY } }) }));
    const res = await post(routes, { direction: 'vi-en', text: 'Xin chào bạn' }, ADMIN);
    assert.strictEqual(res.statusCode, 502);
    assert.strictEqual(res.body.error, 'provider-error');
    assert.strictEqual(JSON.stringify(res.body).indexOf('boom'), -1, 'the provider message is not surfaced');
});

// --------------------------------------------------------------- secrets ---

test('the API key and the message text never appear in a response or a log line', async () => {
    const secretText = 'Số dư của tôi là 4,500 USDT và mật khẩu của tôi là Hunter2.';
    const { routes, logs, panelLogs } = setup(() => reply('My balance is 4,500 USDT.'));
    const ok = await post(routes, { direction: 'vi-en', text: secretText }, ADMIN);
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(JSON.stringify(ok.body).indexOf(FAKE_KEY), -1);
    assert.strictEqual(JSON.stringify(ok.body).indexOf('Hunter2'), -1);

    // Then force a provider failure with the same text to exercise the error path.
    const failing = setup(() => { throw new Error('upstream said: ' + secretText + ' ' + FAKE_KEY); });
    const failed = await post(failing.routes, { direction: 'vi-en', text: secretText }, ADMIN);
    assert.strictEqual(failed.statusCode, 502);
    assert.strictEqual(JSON.stringify(failed.body).indexOf('Hunter2'), -1);

    for (const line of logs.concat(panelLogs)) {
        assert.strictEqual(line.indexOf(FAKE_KEY), -1, 'no key in logs: ' + line);
        assert.strictEqual(line.indexOf('Hunter2'), -1, 'no message text in logs: ' + line);
        assert.strictEqual(line.indexOf('4,500'), -1, 'no message text in logs: ' + line);
    }
});

test('the status route reports availability and no configuration', async () => {
    const { routes } = setup(() => reply('x'));
    const res = await invoke(findRoute(routes, 'GET', STATUS_ROUTE), { user: ADMIN });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(Object.keys(res.body).sort(), ['available', 'maxChars', 'ok']);
    assert.strictEqual(res.body.available, true);
    assert.strictEqual(res.body.maxChars, MAX_INPUT_CHARS);
});

test('an unconfigured server answers 503 instead of silently failing', async () => {
    const { routes } = setup(() => reply('x'), {
        deps: {
            sharedTranslator: null,
            env: {}
        }
    });
    const res = await post(routes, { direction: 'vi-en', text: 'Xin chào' }, ADMIN);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.error, 'not-configured');
});

// ---------------------------------------------------------- rate limiting ---

test('the per-admin throttle answers 429 with Retry-After', async () => {
    const { routes, calls } = setup(() => reply('Hello'), {
        deps: { rateLimit: { max: 2, windowMs: 60000 } }
    });
    const first = await post(routes, { direction: 'vi-en', text: 'một' }, ADMIN);
    const second = await post(routes, { direction: 'vi-en', text: 'hai' }, ADMIN);
    const third = await post(routes, { direction: 'vi-en', text: 'ba' }, ADMIN);
    assert.strictEqual(first.statusCode, 200);
    assert.strictEqual(second.statusCode, 200);
    assert.strictEqual(third.statusCode, 429);
    assert.ok(Number(third.headers['retry-after']) >= 1);
    assert.strictEqual(calls.length, 2, 'the blocked request is never sent to the provider');
});

test('the limiter is per user and forgets old hits', () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 1 });
    assert.strictEqual(limiter('a').allowed, true);
    assert.strictEqual(limiter('a').allowed, false);
    assert.strictEqual(limiter('b').allowed, true);
    const start = Date.now();
    while (Date.now() - start < 5) { /* let the window expire */ }
    assert.strictEqual(limiter('a').allowed, true);
});

// ------------------------------------------------- translator resolution ---

test('resolvePanelTranslator prefers the shared translator, then DEEPSEEK_API_KEY, then nothing', () => {
    const { translator } = makeTranslator(() => reply('x'));
    assert.strictEqual(resolvePanelTranslator({ sharedTranslator: translator, env: {} }), translator,
        'the shared usable translator is reused');

    const fromKey = resolvePanelTranslator({ sharedTranslator: null, env: { DEEPSEEK_API_KEY: FAKE_KEY } });
    assert.ok(fromKey && fromKey.isAvailable(), 'a DeepSeek key on its own is enough');
    assert.strictEqual(fromKey.describe().provider, 'deepseek');

    assert.strictEqual(resolvePanelTranslator({ sharedTranslator: null, env: {} }), null,
        'no credential means no translator');
});

// ------------------------------------------------------------------- page ---

test('the page has both directions, a translate button and a copy button each', () => {
    for (const id of [
        'src-vi-en', 'go-vi-en', 'out-vi-en', 'copy-vi-en',
        'src-en-vi', 'go-en-vi', 'out-en-vi', 'copy-en-vi'
    ]) {
        assert.ok(PAGE_SRC.indexOf('id="' + id + '"') !== -1, 'missing #' + id);
    }
    assert.ok(PAGE_SRC.indexOf('Vietnamese → English') !== -1);
    assert.ok(PAGE_SRC.indexOf('English → Vietnamese') !== -1);
    assert.ok(PAGE_SRC.indexOf('/api/admin/support/translate') !== -1, 'calls the admin route');
    assert.ok(PAGE_SRC.indexOf('jwt_token') !== -1, 'uses the existing session token');
});

test('the page contains no credential and no inline secret', () => {
    assert.strictEqual(/sk-[A-Za-z0-9]{8,}/.test(PAGE_SRC), false, 'no API key shape in the page');
    assert.strictEqual(PAGE_SRC.indexOf('DEEPSEEK'), -1, 'the provider is not named in the page');
    assert.strictEqual(/Bearer\s+[A-Za-z0-9._-]{20,}/.test(PAGE_SRC), false, 'no hard-coded bearer token');
});

test('the page script parses and its output is written as text, not HTML', () => {
    const blocks = PAGE_SRC.match(/<script\b[^>]*>([\s\S]*?)<\/script>/gi) || [];
    assert.strictEqual(blocks.length, 1, 'one inline script block');
    assert.strictEqual((PAGE_SRC.match(/<script\b/gi) || []).length,
        (PAGE_SRC.match(/<\/script>/gi) || []).length, 'script tags are balanced');

    const code = blocks[0].replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '');
    assert.doesNotThrow(() => new vm.Script(code), 'the inline script must parse');
    assert.strictEqual(/\b(innerHTML|outerHTML|insertAdjacentHTML)\s*=\s*[^;]*\bdata\.translation/.test(code), false,
        'a translation is never inserted as HTML');
    assert.ok(/out\.textContent\s*=\s*text/.test(code), 'the translation is written with textContent');
});

test('the page disables the buttons when the server reports no translator', () => {
    assert.ok(/info\.available === false/.test(PAGE_SRC), 'availability is checked');
    assert.ok(PAGE_SRC.indexOf('data-label') !== -1 && PAGE_SRC.indexOf('Translating…') !== -1,
        'a loading label is shown while a request runs');
});

// ------------------------------------------------------------------ guard ---

test('protectedTokenDiff reports missing numbers, URLs and emoji only', () => {
    const diff = protectedTokenDiff('50 USDT https://a.example 😀', '50 USDT https://a.example 😀');
    assert.deepStrictEqual(diff, { changed: [], missingEmoji: [] });

    const dropped = protectedTokenDiff('50 USDT https://a.example 😀', '50 USDT 😀');
    assert.strictEqual(dropped.changed.length, 1);
    assert.ok(dropped.changed[0].indexOf('missing-url') === 0);

    const noEmoji = protectedTokenDiff('Thanks 😀', 'Cảm ơn');
    assert.deepStrictEqual(noEmoji.missingEmoji, ['\u{1F600}']);
});

// -------------------------------------------------------------------- CLI ---

const { spawnSync, execFile } = require('node:child_process');
const CLI = path.join(ROOT, 'scripts', 'translate-message.js');

function runCli(args, env) {
    return spawnSync(process.execPath, [CLI].concat(args), {
        encoding: 'utf8',
        timeout: 20000,
        // A clean environment: no inherited credential, no inherited provider.
        env: Object.assign({ PATH: process.env.PATH || '/usr/bin:/bin' }, env || {})
    });
}

test('the CLI prints usage on --help and exits 0', () => {
    const help = runCli(['--help'], {});
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /--direction vi-en\|en-vi/);
});

test('the CLI refuses a bad direction, missing input and a missing credential', () => {
    const badDirection = runCli(['--from', 'vi', '--to', 'es', 'Xin chào']);
    assert.strictEqual(badDirection.status, 1);
    assert.match(badDirection.stderr, /vi <-> en/);

    const noInput = runCli(['--direction', 'vi-en'], {});
    assert.strictEqual(noInput.status, 4);

    const noCredential = runCli(['--direction', 'vi-en', 'Xin chào'], {});
    assert.strictEqual(noCredential.status, 2);
    assert.match(noCredential.stderr, /DEEPSEEK_API_KEY/);
});

test('the CLI never echoes a configured key, even in a usage error', () => {
    const result = runCli(['--from', 'vi', '--to', 'en', '--file', '/nonexistent/file.txt'], {
        DEEPSEEK_API_KEY: FAKE_KEY
    });
    assert.strictEqual(result.status, 4);
    assert.strictEqual(result.stdout.indexOf(FAKE_KEY), -1);
    assert.strictEqual(result.stderr.indexOf(FAKE_KEY), -1);
});

function runCliAsync(args, env) {
    // Async on purpose: the fake provider lives in THIS process, and spawnSync
    // would block the event loop so the child's request could never be answered.
    return new Promise((resolve) => {
        execFile(process.execPath, [CLI].concat(args), {
            encoding: 'utf8',
            timeout: 20000,
            env: Object.assign({ PATH: process.env.PATH || '/usr/bin:/bin' }, env || {})
        }, (error, stdout, stderr) => {
            resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
        });
    });
}

test('the CLI translates both directions against an OpenAI-compatible endpoint', async () => {
    const http = require('node:http');
    const requests = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            requests.push(body);
            const userMessage = body.messages[1].content;
            const content = userMessage.indexOf('from Vietnamese into English') !== -1
                ? 'Hello, I would like to deposit.'
                : 'Xin chào, tôi muốn nạp tiền.';
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const env = {
        DEEPSEEK_API_KEY: 'sk-fake-cli-not-real',
        SUPPORT_TRANSLATION_PROVIDER: 'deepseek',
        SUPPORT_TRANSLATION_BASE_URL: 'http://127.0.0.1:' + port
    };
    try {
        const toEnglish = await runCliAsync(['--direction', 'vi-en', 'Xin chào, tôi muốn nạp tiền.'], env);
        assert.strictEqual(toEnglish.status, 0, toEnglish.stderr);
        assert.strictEqual(toEnglish.stdout.trim(), 'Hello, I would like to deposit.');

        const toVietnamese = await runCliAsync(['--direction', 'en-vi', 'Hello, I would like to deposit.'], env);
        assert.strictEqual(toVietnamese.status, 0, toVietnamese.stderr);
        assert.strictEqual(toVietnamese.stdout.trim(), 'Xin chào, tôi muốn nạp tiền.');

        assert.strictEqual(requests.length, 2, 'one provider request per call');
        const everything = toEnglish.stdout + toEnglish.stderr + toVietnamese.stdout + toVietnamese.stderr;
        assert.strictEqual(everything.indexOf('sk-fake-cli-not-real'), -1, 'the key is never printed');
    } finally {
        server.close();
    }
});
