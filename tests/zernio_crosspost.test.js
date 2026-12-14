'use strict';
/**
 * Zernio cross-posting for proof videos.
 *
 * The real helper script (scripts/zernio_crosspost.py) runs against a local
 * mock Zernio API implementing the documented presign -> PUT -> POST flow.
 * Telegram isolation is proven by executing the real shell upload tail with a
 * fake curl: a failed sendVideo must never reach the helper/API.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { readLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const HELPER = path.join(ROOT, 'scripts', 'zernio_crosspost.py');
const SHELL = path.join(ROOT, 'daily_tg_proof.sh');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'tg-proof.yml');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const SHELL_SRC = readLf(SHELL);
const WORKFLOW_SRC = readLf(WORKFLOW);
const ENV_EXAMPLE_SRC = readLf(ENV_EXAMPLE);
const HELPER_SRC = readLf(HELPER);

const PYTHON_OK = !spawnSync('python3', ['--version'], { encoding: 'utf8' }).error;
const BASH_OK = !spawnSync('bash', ['--version'], { encoding: 'utf8' }).error;

const API_KEY = 'test-zernio-api-secret-123';
const PRESIGN_SIG = 'presign-secret-signature-456';
const VIDEO_BYTES = Buffer.from('fake-mp4-video-bytes-for-zernio-upload');
const ACCOUNT_TIKTOK = '111111111111111111111111';
const ACCOUNT_FACEBOOK = '222222222222222222222222';
const ACCOUNT_YOUTUBE = '333333333333333333333333';
const FACEBOOK_TELEGRAM_CTA = 'Join our Telegram channel for trading updates and proof: https://t.me/KalderixUser';
const YOUTUBE_FIRST_COMMENT = 'Follow our trading journey and see more updates and proof on Telegram: https://t.me/KalderixUser\n\n\nRegister with Kalderix: https://kalderix.co/signup?ref=KDX-9EAR8Y';

function startMock(overrides = {}) {
  return new Promise((resolve) => {
    const state = { requests: [], origin: '', base: '' };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url, state.origin);
        state.requests.push({
          method: req.method,
          path: url.pathname,
          rawUrl: req.url,
          headers: req.headers,
          body,
        });

        if (req.method === 'GET' && url.pathname === '/api/v1/accounts/health') {
          if (overrides.health) return overrides.health(req, res, body, state);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            summary: { total: 3, healthy: 3, warning: 0, error: 0, needsReconnect: 0 },
            accounts: [
              { accountId: ACCOUNT_TIKTOK, platform: 'tiktok', status: 'healthy', canPost: true, needsReconnect: false },
              { accountId: ACCOUNT_FACEBOOK, platform: 'facebook', status: 'healthy', canPost: true, needsReconnect: false },
              { accountId: ACCOUNT_YOUTUBE, platform: 'youtube', status: 'healthy', canPost: true, needsReconnect: false },
            ],
          }));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/media/presign') {
          if (overrides.presign) return overrides.presign(req, res, body, state);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            uploadUrl: `${state.origin}/storage/upload?X-Amz-Signature=${PRESIGN_SIG}`,
            publicUrl: 'https://media.zernio.com/temp/proof-test.mp4',
            key: 'temp/proof-test.mp4',
            expiresIn: 3600,
          }));
          return;
        }

        if (req.method === 'PUT' && url.pathname === '/storage/upload') {
          if (overrides.upload) return overrides.upload(req, res, body, state);
          res.writeHead(200, { ETag: '"mock-etag"' });
          res.end();
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/posts') {
          if (overrides.post) return overrides.post(req, res, body, state);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            message: 'Post published successfully',
            post: {
              _id: 'post-123',
              status: 'published',
              platforms: [
                { platform: 'tiktok', status: 'published' },
                { platform: 'facebook', status: 'published' },
                { platform: 'youtube', status: 'published' },
              ],
            },
          }));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      state.origin = `http://127.0.0.1:${port}`;
      state.base = `${state.origin}/api/v1`;
      resolve({ server, state });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function spawnAsync(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, options);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr, logs: stdout + stderr }));
  });
}

function makeFixture(videoBytes = VIDEO_BYTES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zernio-crosspost-'));
  const video = path.join(dir, 'tg-proof-2026-12-14.mp4');
  const stats = path.join(dir, '.tg-stats-2026-12-14.json');
  fs.writeFileSync(video, videoBytes);
  fs.writeFileSync(stats, JSON.stringify({
    balance: 3000,
    pnl: 68,
    pnl_pct: 2.32,
    trades: 12,
    wins: 10,
    avg: 5.67,
    best: 14.2,
    starting: 2932,
  }));
  return { dir, video, stats };
}

function baseEnv(state, overrides = {}) {
  const env = Object.assign({}, process.env, {
    ZERNIO_API_KEY: API_KEY,
    ZERNIO_PLATFORMS: 'tiktok,facebook,youtube',
    ZERNIO_TIKTOK_ACCOUNT_ID: ACCOUNT_TIKTOK,
    ZERNIO_FACEBOOK_ACCOUNT_ID: ACCOUNT_FACEBOOK,
    ZERNIO_YOUTUBE_ACCOUNT_ID: ACCOUNT_YOUTUBE,
    ZERNIO_TIKTOK_CONSENT_CONFIRMED: 'true',
    ZERNIO_TIKTOK_PRIVACY_LEVEL: 'PUBLIC_TO_EVERYONE',
    ZERNIO_TIKTOK_ALLOW_COMMENT: 'true',
    ZERNIO_TIKTOK_ALLOW_DUET: 'true',
    ZERNIO_TIKTOK_ALLOW_STITCH: 'true',
    ZERNIO_YOUTUBE_VISIBILITY: 'public',
    ZERNIO_API_BASE: state.base,
    ZERNIO_RETRY_DELAY_SECONDS: '0',
    ZERNIO_MAX_ATTEMPTS: '1',
  });
  delete env.GITHUB_RUN_ID;
  delete env.GITHUB_RUN_ATTEMPT;
  for (const key of Object.keys(overrides)) {
    if (overrides[key] === undefined) delete env[key];
    else env[key] = overrides[key];
  }
  return env;
}

async function runHelper(state, fixture, options = {}) {
  const args = [
    HELPER,
    '--video', fixture.video,
    '--mode', options.mode || 'profits',
    '--angle', options.angle || 'overnight',
    '--date', options.date || '2026-12-14',
    '--stats', fixture.stats,
    '--withdraw-amount', options.withdrawAmount || '300',
  ];
  if (options.dryRun) args.push('--dry-run');
  const result = await spawnAsync('python3', args, {
    cwd: ROOT,
    env: baseEnv(state, options.env || {}),
  });
  return result;
}

async function withMock(overrides, fn) {
  const { server, state } = await startMock(overrides);
  try {
    return await fn(state);
  } finally {
    await closeServer(server);
  }
}

function parsePostBody(request) {
  return JSON.parse(request.body.toString('utf8'));
}

test('successful presign sends filename, contentType and byte size with Bearer auth', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      const presign = state.requests.find((r) => r.path === '/api/v1/media/presign');
      assert.ok(presign, 'presign request captured');
      assert.strictEqual(presign.method, 'POST');
      assert.strictEqual(presign.headers.authorization, `Bearer ${API_KEY}`);
      assert.strictEqual(presign.headers['content-type'], 'application/json');
      assert.deepStrictEqual(JSON.parse(presign.body.toString('utf8')), {
        filename: 'tg-proof-2026-12-14.mp4',
        contentType: 'video/mp4',
        size: VIDEO_BYTES.length,
      });
      assert.match(res.stdout, /Zernio: presigned media/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('successful PUT uploads exact MP4 bytes to uploadUrl without Authorization', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      const upload = state.requests.find((r) => r.path === '/storage/upload');
      assert.ok(upload, 'upload PUT captured');
      assert.strictEqual(upload.method, 'PUT');
      assert.strictEqual(upload.headers['content-type'], 'video/mp4');
      assert.strictEqual(upload.headers.authorization, undefined, 'no auth on storage upload');
      assert.ok(upload.rawUrl.includes(`X-Amz-Signature=${PRESIGN_SIG}`));
      assert.deepStrictEqual(upload.body, VIDEO_BYTES);
      assert.match(res.stdout, /Zernio: uploaded video/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('successful post creation uses documented body, platform captions and idempotency', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      const postReq = state.requests.find((r) => r.path === '/api/v1/posts');
      assert.ok(postReq, 'post request captured');
      assert.strictEqual(postReq.method, 'POST');
      assert.strictEqual(postReq.headers.authorization, `Bearer ${API_KEY}`);
      assert.match(postReq.headers['idempotency-key'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const body = parsePostBody(postReq);
      assert.strictEqual(body.publishNow, true);
      assert.deepStrictEqual(body.mediaItems, [
        { url: 'https://media.zernio.com/temp/proof-test.mp4', type: 'video' },
      ]);
      assert.ok(typeof body.content === 'string' && body.content.length > 0);
      assert.ok(!/<[^>]+>/.test(body.content), 'plain-text base caption has no HTML tags');
      assert.ok(!body.content.includes('&amp;'), 'plain-text base caption has no HTML entities');
      assert.match(body.content, /\$68\.00/);
      assert.match(body.content, /\+2\.32%/);
      assert.match(body.content, /12 automated executions/);
      assert.match(body.content, /\$50 promo credit/);
      assert.match(body.content, /\$50\+ USDT \(TRC20\)/);

      const platforms = body.platforms;
      assert.strictEqual(platforms.length, 3);
      const byPlatform = Object.fromEntries(platforms.map((p) => [p.platform, p]));
      assert.deepStrictEqual(Object.keys(byPlatform).sort(), ['facebook', 'tiktok', 'youtube']);
      assert.strictEqual(byPlatform.tiktok.accountId, ACCOUNT_TIKTOK);
      assert.strictEqual(byPlatform.facebook.accountId, ACCOUNT_FACEBOOK);
      assert.strictEqual(byPlatform.youtube.accountId, ACCOUNT_YOUTUBE);
      for (const target of platforms) {
        assert.ok(target.customContent, `${target.platform} has customContent`);
        assert.ok(!/<[^>]+>/.test(target.customContent), `${target.platform} caption is plain text`);
        assert.ok(!target.customContent.includes('&amp;'));
      }
      assert.strictEqual(byPlatform.facebook.customContent, body.content + '\n\n#Reels #arbitrage\n\n' + FACEBOOK_TELEGRAM_CTA);
      assert.deepStrictEqual(byPlatform.facebook.platformSpecificData, { contentType: 'reel' });
      assert.strictEqual(byPlatform.youtube.customContent, body.content + '\n\n#Shorts #arbitrage');
      assert.strictEqual(byPlatform.youtube.platformSpecificData.visibility, 'public');
      assert.strictEqual(byPlatform.youtube.platformSpecificData.madeForKids, false);
      assert.strictEqual(byPlatform.youtube.platformSpecificData.firstComment, YOUTUBE_FIRST_COMMENT);
      assert.ok(byPlatform.youtube.platformSpecificData.title.length <= 100);
      assert.match(byPlatform.youtube.platformSpecificData.title, /Kalderix proof/);
      assert.ok(byPlatform.youtube.customContent.length <= 5000);
      assert.strictEqual(byPlatform.tiktok.customContent, body.content + '\n\n#arbitrage #trading #kalderix');
      assert.ok(!body.content.includes('t.me/KalderixUser'), 'post-level base caption stays unchanged');
      assert.deepStrictEqual(body.tiktokSettings, {
        privacy_level: 'PUBLIC_TO_EVERYONE',
        allow_comment: true,
        allow_duet: true,
        allow_stitch: true,
        content_preview_confirmed: true,
        express_consent_given: true,
      });
      assert.match(res.stdout, /published post_id=post-123/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('recap mode skips Zernio with no HTTP requests', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, { mode: 'recap' });
      assert.strictEqual(res.code, 0, res.logs);
      assert.strictEqual(state.requests.length, 0);
      assert.match(res.stdout, /skipped \(recap/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('dry run skips Zernio with no HTTP requests', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, { dryRun: true });
      assert.strictEqual(res.code, 0, res.logs);
      assert.strictEqual(state.requests.length, 0);
      assert.match(res.stdout, /skipped \(dry run\)/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('missing API key skips Zernio gracefully with no HTTP requests', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, { env: { ZERNIO_API_KEY: undefined } });
      assert.strictEqual(res.code, 0, res.logs);
      assert.strictEqual(state.requests.length, 0);
      assert.match(res.stdout, /skipped \(ZERNIO_API_KEY is not set\)/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('missing account ID skips only that platform with a warning', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, {
        env: {
          ZERNIO_PLATFORMS: undefined,
          ZERNIO_FACEBOOK_ACCOUNT_ID: undefined,
        },
      });
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /skipping facebook \(missing ZERNIO_FACEBOOK_ACCOUNT_ID\)/);
      const postReq = state.requests.find((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(postReq);
      assert.deepStrictEqual(body.platforms.map((p) => p.platform).sort(), ['tiktok', 'youtube']);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('TikTok publishing is skipped unless creator consent is explicitly confirmed', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const values = [undefined, '', 'false', 'yes'];
      for (const value of values) {
        const res = await runHelper(state, fixture, {
          env: { ZERNIO_TIKTOK_CONSENT_CONFIRMED: value },
        });
        assert.strictEqual(res.code, 0, res.logs);
        assert.match(res.stdout, /skipping tiktok \(ZERNIO_TIKTOK_CONSENT_CONFIRMED must be true/);
      }
      const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
      assert.strictEqual(posts.length, values.length);
      for (const post of posts) {
        const body = parsePostBody(post);
        assert.strictEqual(body.platforms.some((p) => p.platform === 'tiktok'), false);
        assert.strictEqual(body.tiktokSettings, undefined, 'no TikTok consent flags sent');
      }
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('TikTok requires an explicit valid privacy level and configurable interactions', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      for (const value of [undefined, '', 'BOGUS']) {
        const res = await runHelper(state, fixture, {
          env: { ZERNIO_TIKTOK_PRIVACY_LEVEL: value },
        });
        assert.strictEqual(res.code, 0, res.logs);
        assert.match(res.stdout, /skipping tiktok \(ZERNIO_TIKTOK_PRIVACY_LEVEL must be one of/);
      }
      const skipped = state.requests.filter((r) => r.path === '/api/v1/posts');
      assert.strictEqual(skipped.length, 3);
      for (const post of skipped) {
        const body = parsePostBody(post);
        assert.strictEqual(body.platforms.some((p) => p.platform === 'tiktok'), false);
        assert.strictEqual(body.tiktokSettings, undefined);
      }

      const res = await runHelper(state, fixture, {
        env: {
          ZERNIO_TIKTOK_PRIVACY_LEVEL: 'SELF_ONLY',
          ZERNIO_TIKTOK_ALLOW_COMMENT: undefined,
          ZERNIO_TIKTOK_ALLOW_DUET: undefined,
          ZERNIO_TIKTOK_ALLOW_STITCH: undefined,
        },
      });
      assert.strictEqual(res.code, 0, res.logs);
      const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(posts[posts.length - 1]);
      assert.ok(body.platforms.some((p) => p.platform === 'tiktok'));
      assert.deepStrictEqual(body.tiktokSettings, {
        privacy_level: 'SELF_ONLY',
        allow_comment: false,
        allow_duet: false,
        allow_stitch: false,
        content_preview_confirmed: true,
        express_consent_given: true,
      });
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('YouTube visibility defaults to private and public/unlisted must be configured explicitly', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const expected = [
        [undefined, 'private'],
        ['', 'private'],
        ['unlisted', 'unlisted'],
        ['PUBLIC', 'public'],
      ];
      for (const [value, visibility] of expected) {
        const res = await runHelper(state, fixture, {
          env: { ZERNIO_YOUTUBE_VISIBILITY: value },
        });
        assert.strictEqual(res.code, 0, res.logs);
        const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
        const body = parsePostBody(posts[posts.length - 1]);
        const youtube = body.platforms.find((p) => p.platform === 'youtube');
        assert.ok(youtube, 'youtube target present');
        assert.strictEqual(youtube.platformSpecificData.visibility, visibility);
      }

      const invalid = await runHelper(state, fixture, {
        env: { ZERNIO_YOUTUBE_VISIBILITY: 'bogus' },
      });
      assert.strictEqual(invalid.code, 0, invalid.logs);
      assert.match(invalid.stdout, /skipping youtube \(ZERNIO_YOUTUBE_VISIBILITY must be one of private, unlisted, public\)/);
      const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(posts[posts.length - 1]);
      assert.strictEqual(body.platforms.some((p) => p.platform === 'youtube'), false);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('Facebook Reel content type stays reel and optional draft flag is explicit', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, {
        env: { ZERNIO_FACEBOOK_DRAFT: 'true' },
      });
      assert.strictEqual(res.code, 0, res.logs);
      const postReq = state.requests.find((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(postReq);
      const facebook = body.platforms.find((p) => p.platform === 'facebook');
      assert.deepStrictEqual(facebook.platformSpecificData, {
        contentType: 'reel',
        facebookSettings: { draft: true },
      });
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('account IDs must be valid 24-character hex and unique', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, {
        env: {
          ZERNIO_FACEBOOK_ACCOUNT_ID: 'not-a-valid-id',
          ZERNIO_YOUTUBE_ACCOUNT_ID: ACCOUNT_TIKTOK,
        },
      });
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /skipping facebook \(invalid ZERNIO_FACEBOOK_ACCOUNT_ID: expected 24-character hex Zernio account ID\)/);
      assert.match(res.stdout, /skipping youtube \(account ID already configured for another platform\)/);
      const postReq = state.requests.find((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(postReq);
      assert.deepStrictEqual(body.platforms.map((p) => p.platform), ['tiktok']);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('connected account health check skips missing and mismatched accounts', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const health = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      summary: { total: 2, healthy: 1, warning: 0, error: 0, needsReconnect: 0 },
      accounts: [
        { accountId: ACCOUNT_TIKTOK, platform: 'tiktok', status: 'healthy', canPost: true, needsReconnect: false },
        { accountId: ACCOUNT_FACEBOOK, platform: 'youtube', status: 'healthy', canPost: true, needsReconnect: false },
      ],
    }));
  };
  await withMock({ health }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /skipping facebook \(account ID belongs to youtube\)/);
      assert.match(res.stdout, /skipping youtube \(account ID is not connected in Zernio\)/);
      const postReq = state.requests.find((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(postReq);
      assert.deepStrictEqual(body.platforms.map((p) => p.platform), ['tiktok']);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('connected account health check skips reconnect/posting restriction and fails closed on outage', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const health = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      summary: { total: 2, healthy: 0, warning: 1, error: 1, needsReconnect: 1 },
      accounts: [
        { accountId: ACCOUNT_TIKTOK, platform: 'tiktok', status: 'error', canPost: false, needsReconnect: true, issues: ['Token expired'] },
        { accountId: ACCOUNT_FACEBOOK, platform: 'facebook', status: 'error', canPost: false, needsReconnect: false, issues: ['Page restricted'] },
      ],
    }));
  };
  await withMock({ health }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /skipping tiktok \(account needs reconnection\)/);
      assert.match(res.stdout, /skipping facebook \(account cannot post: Page restricted\)/);
      assert.match(res.stdout, /skipping youtube \(account ID is not connected in Zernio\)/);
      assert.strictEqual(state.requests.some((r) => r.path === '/api/v1/media/presign'), false);
      assert.strictEqual(state.requests.some((r) => r.path === '/api/v1/posts'), false);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  const outage = (req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'temporarily unavailable', code: 'temporarily_unavailable' }));
  };
  await withMock({ health: outage }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /account validation failed \(HTTP 503/);
      assert.strictEqual(state.requests.length, 1);
      assert.strictEqual(state.requests[0].path, '/api/v1/accounts/health');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('large MP4 uploads stream from disk and retries reopen the file', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  assert.ok(!HELPER_SRC.includes('.read_bytes()'), 'helper must not load the whole video into memory');
  assert.match(HELPER_SRC, /with video_path\.open\("rb"\) as handle:/);
  let uploadCalls = 0;
  const upload = (req, res) => {
    uploadCalls += 1;
    if (uploadCalls === 1) {
      res.writeHead(502);
      res.end('temporary upload error');
      return;
    }
    res.writeHead(200, { ETag: '"large-etag"' });
    res.end();
  };
  await withMock({ upload }, async (state) => {
    const largeVideo = Buffer.alloc(2 * 1024 * 1024 + 17, 0x5a);
    const fixture = makeFixture(largeVideo);
    try {
      const res = await runHelper(state, fixture, {
        env: { ZERNIO_MAX_ATTEMPTS: '2' },
      });
      assert.strictEqual(res.code, 0, res.logs);
      const uploads = state.requests.filter((r) => r.path === '/storage/upload');
      assert.strictEqual(uploads.length, 2);
      for (const request of uploads) {
        assert.strictEqual(request.body.length, largeVideo.length);
        assert.ok(request.body.equals(largeVideo));
      }
      assert.strictEqual(state.requests.filter((r) => r.path === '/api/v1/posts').length, 1);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('deferred 207 and duplicate-content 409 are handled non-fatally and redacted', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  let calls = 0;
  await withMock({
    post: (req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(207, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          message: 'Publish deferred',
          post: { _id: 'post-deferred', status: 'scheduled', platforms: [{ platform: 'tiktok', status: 'pending' }] },
          platformResults: [{ platform: 'tiktok', status: 'pending', error: null }],
        }));
        return;
      }
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: `duplicate content ${API_KEY}`,
        code: 'duplicate_content',
        platform: 'facebook',
        details: { existingPostId: 'post-original' },
      }));
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const first = await runHelper(state, fixture);
      assert.strictEqual(first.code, 0, first.logs);
      assert.match(first.stdout, /publish deferred post_id=post-deferred status=scheduled \(Zernio will retry automatically\)/);

      const second = await runHelper(state, fixture);
      assert.strictEqual(second.code, 0, second.logs);
      assert.match(second.stdout, /post not created \(HTTP 409 duplicate\/idempotency conflict: .*code=duplicate_content/);
      assert.match(second.stdout, /existingPostId=post-original/);
      assert.ok(!second.logs.includes(API_KEY), 'API key must be redacted from 409 errors');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('individual platform failures return 207 but stay non-fatal', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const partial = {
    message: 'Post published to 1 of 2 platforms',
    post: {
      _id: 'post-partial',
      status: 'partial',
      platforms: [
        { platform: 'tiktok', status: 'published' },
        { platform: 'facebook', status: 'failed', errorMessage: 'Meta rejected the reel' },
      ],
    },
    platformResults: [
      { platform: 'tiktok', status: 'published', error: null },
      { platform: 'facebook', status: 'failed', error: 'Meta rejected the reel' },
    ],
  };
  await withMock({
    post: (req, res) => {
      res.writeHead(207, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(partial));
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /partially published post_id=post-partial status=partial/);
      assert.match(res.stdout, /tiktok=published/);
      assert.match(res.stdout, /facebook=failed/);
      assert.match(res.stdout, /Meta rejected the reel/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('transient post failure retries with the same Idempotency-Key', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  let calls = 0;
  await withMock({
    post: (req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporary upstream error', code: 'bad_gateway' }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: 'Post published successfully',
        post: { _id: 'post-retry', status: 'published', platforms: [] },
      }));
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, {
        env: { ZERNIO_MAX_ATTEMPTS: '2' },
      });
      assert.strictEqual(res.code, 0, res.logs);
      const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
      assert.strictEqual(posts.length, 2);
      assert.strictEqual(posts[0].headers['idempotency-key'], posts[1].headers['idempotency-key']);
      assert.match(res.stdout, /retrying in 0s \(attempt 2\/2\)/);
      assert.match(res.stdout, /published post_id=post-retry/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('Zernio HTTP failures are non-fatal and API/presign secrets never appear in logs', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({
    post: (req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: `server error for ${API_KEY} Bearer leaked.bearer.token sk_live_secret123`,
        code: 'internal_error',
      }));
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.logs, /post creation failed \(HTTP 500/);
      assert.ok(!res.logs.includes(API_KEY), 'API key must never be logged');
      assert.ok(!res.logs.includes(PRESIGN_SIG), 'presigned upload signature must never be logged');
      assert.ok(!res.logs.includes('leaked.bearer.token'), 'Bearer token must be redacted');
      assert.ok(!res.logs.includes('sk_live_secret123'), 'sk_ token must be redacted');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('upload failure stops before post creation and logs no secrets', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({
    upload: (req, res) => {
      res.writeHead(403);
      res.end('access denied');
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.strictEqual(state.requests.some((r) => r.path === '/api/v1/posts'), false);
      assert.match(res.stdout, /upload failed \(HTTP 403\)/);
      assert.ok(!res.logs.includes(API_KEY));
      assert.ok(!res.logs.includes(PRESIGN_SIG));
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('idempotency key is stable per proof and changes for a different date', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      await runHelper(state, fixture);
      await runHelper(state, fixture);
      await runHelper(state, fixture, { date: '2026-12-15' });
      const keys = state.requests
        .filter((r) => r.path === '/api/v1/posts')
        .map((r) => r.headers['idempotency-key']);
      assert.strictEqual(keys.length, 3);
      assert.strictEqual(keys[0], keys[1], 'retry of the same proof reuses the key');
      assert.notStrictEqual(keys[0], keys[2], 'a different proof date gets a new key');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('same GITHUB_RUN_ID produces the same key, ignores GITHUB_RUN_ATTEMPT, and keeps payload promotions', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const first = await runHelper(state, fixture, {
        env: { GITHUB_RUN_ID: '9001', GITHUB_RUN_ATTEMPT: '1' },
      });
      assert.strictEqual(first.code, 0, first.logs);
      const second = await runHelper(state, fixture, {
        env: { GITHUB_RUN_ID: '9001', GITHUB_RUN_ATTEMPT: '2' },
      });
      assert.strictEqual(second.code, 0, second.logs);

      const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
      assert.strictEqual(posts.length, 2);
      const keys = posts.map((r) => r.headers['idempotency-key']);
      assert.strictEqual(keys[0], keys[1], 'same run ID keeps the same key across attempts');
      assert.match(keys[0], /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'key remains a UUID v5');

      const body = parsePostBody(posts[0]);
      const facebook = body.platforms.find((p) => p.platform === 'facebook');
      const youtube = body.platforms.find((p) => p.platform === 'youtube');
      assert.strictEqual(facebook.customContent, body.content + '\n\n#Reels #arbitrage\n\n' + FACEBOOK_TELEGRAM_CTA);
      assert.strictEqual(youtube.platformSpecificData.firstComment, YOUTUBE_FIRST_COMMENT);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('different GITHUB_RUN_IDs produce different keys on the same date, mode and angle', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const first = await runHelper(state, fixture, {
        env: { GITHUB_RUN_ID: '9001' },
      });
      assert.strictEqual(first.code, 0, first.logs);
      const second = await runHelper(state, fixture, {
        env: { GITHUB_RUN_ID: '9002' },
      });
      assert.strictEqual(second.code, 0, second.logs);

      const keys = state.requests
        .filter((r) => r.path === '/api/v1/posts')
        .map((r) => r.headers['idempotency-key']);
      assert.strictEqual(keys.length, 2);
      assert.notStrictEqual(keys[0], keys[1], 'a new workflow run gets a new key');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('without GITHUB_RUN_ID the same video file produces the same key', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const first = await runHelper(state, fixture, { env: { GITHUB_RUN_ID: undefined } });
      assert.strictEqual(first.code, 0, first.logs);
      const second = await runHelper(state, fixture, { env: { GITHUB_RUN_ID: undefined } });
      assert.strictEqual(second.code, 0, second.logs);
      const keys = state.requests
        .filter((r) => r.path === '/api/v1/posts')
        .map((r) => r.headers['idempotency-key']);
      assert.strictEqual(keys.length, 2);
      assert.strictEqual(keys[0], keys[1], 'same local video reuses the key');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('without GITHUB_RUN_ID different video content produces different keys', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const firstFixture = makeFixture(Buffer.from('different-video-content-a'));
    const secondFixture = makeFixture(Buffer.from('different-video-content-b'));
    try {
      const first = await runHelper(state, firstFixture, { env: { GITHUB_RUN_ID: undefined } });
      assert.strictEqual(first.code, 0, first.logs);
      const second = await runHelper(state, secondFixture, { env: { GITHUB_RUN_ID: undefined } });
      assert.strictEqual(second.code, 0, second.logs);
      const keys = state.requests
        .filter((r) => r.path === '/api/v1/posts')
        .map((r) => r.headers['idempotency-key']);
      assert.strictEqual(keys.length, 2);
      assert.notStrictEqual(keys[0], keys[1], 'different local video content gets a new key');
    } finally {
      fs.rmSync(firstFixture.dir, { recursive: true, force: true });
      fs.rmSync(secondFixture.dir, { recursive: true, force: true });
    }
  });
});

test('duplicate_content 409 protection remains non-duplicating and non-retrying', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  let postCalls = 0;
  await withMock({
    post: (req, res) => {
      postCalls += 1;
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: 'This exact content is already posted on this account within 24 hours',
        code: 'duplicate_content',
        platform: 'facebook',
        details: { existingPostId: 'post-existing-123' },
      }));
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, {
        env: { ZERNIO_MAX_ATTEMPTS: '3', GITHUB_RUN_ID: '9001' },
      });
      assert.strictEqual(res.code, 0, res.logs);
      assert.strictEqual(postCalls, 1, 'duplicate_content is not retried');
      assert.strictEqual(state.requests.filter((r) => r.path === '/api/v1/posts').length, 1);
      assert.match(res.stdout, /post not created \(HTTP 409 duplicate\/idempotency conflict: .*code=duplicate_content/);
      assert.match(res.stdout, /existingPostId=post-existing-123/);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('idempotent replay is logged distinctly from a newly created post', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({
    post: (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: 'Post already exists',
        post: {
          _id: 'post-replayed-123',
          status: 'published',
          platforms: [
            { platform: 'facebook', status: 'published' },
            { platform: 'youtube', status: 'published' },
          ],
        },
      }));
    },
  }, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, { env: { GITHUB_RUN_ID: '9001' } });
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /post already exists \(idempotent replay; no new post created\) post_id=post-replayed-123/);
      assert.ok(!/published post_id=post-replayed-123/.test(res.stdout), 'replay is not logged as a new publish');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('Telegram failure prevents Zernio publishing (real shell upload tail)', async (t) => {
  if (!BASH_OK || !PYTHON_OK) return t.skip('bash/python3 not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const tailStart = SHELL_SRC.indexOf('say "uploading to Telegram chat');
      assert.ok(tailStart > 0, 'Telegram video tail exists');
      const tail = SHELL_SRC.slice(tailStart);
      const fn = SHELL_SRC.match(/crosspost_zernio\(\) \{[\s\S]*?\n\}/);
      assert.ok(fn, 'crosspost_zernio function exists');
      const script = `
say() { printf '==> %s\\n' "$*"; }
warn() { printf '!! %s\\n' "$*" >&2; }
die() { printf 'ERR %s\\n' "$*" >&2; exit 1; }
curl() { printf '%s' "$FAKE_TG_RESPONSE"; }
${fn[0]}
ROOT=${JSON.stringify(ROOT)}
MODE=profits
ANGLE=overnight
DATE=2026-12-14
DRY_RUN=0
W=1080
H=1920
TG_CHAT_ID=test-chat
TG_BOT_TOKEN=test-token
OUT_VIDEO=${JSON.stringify(fixture.video)}
OUT_CAPTION=/dev/null
STATS_JSON=${JSON.stringify(fixture.stats)}
WITHDRAW_AMOUNT=300
REPLY_MARKUP=
${tail}
`;
      const res = await spawnAsync('bash', ['-c', script], {
        cwd: ROOT,
        env: baseEnv(state, {
          FAKE_TG_RESPONSE: JSON.stringify({ ok: false, description: 'Bad Request' }),
        }),
      });
      assert.notStrictEqual(res.code, 0, 'Telegram failure still fails the run');
      assert.match(res.stderr, /Telegram rejected the upload/);
      assert.strictEqual(state.requests.length, 0, 'Zernio must not be called when Telegram fails');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('Telegram success runs Zernio afterwards; recap/dry-run remain isolated', async (t) => {
  if (!BASH_OK || !PYTHON_OK) return t.skip('bash/python3 not available');
  const partialSource = SHELL_SRC.slice(SHELL_SRC.indexOf('say "uploading to Telegram chat'));
  const fn = SHELL_SRC.match(/crosspost_zernio\(\) \{[\s\S]*?\n\}/);
  assert.ok(fn);
  const tailStart = SHELL_SRC.indexOf('say "uploading to Telegram chat');
  assert.ok(tailStart > 0);

  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const tail = partialSource;
      const script = `
say() { printf '==> %s\\n' "$*"; }
warn() { printf '!! %s\\n' "$*" >&2; }
die() { printf 'ERR %s\\n' "$*" >&2; exit 1; }
curl() { printf '%s' "$FAKE_TG_RESPONSE"; }
${fn[0]}
ROOT=${JSON.stringify(ROOT)}
MODE=profits
ANGLE=overnight
DATE=2026-12-14
DRY_RUN=0
W=1080
H=1920
TG_CHAT_ID=test-chat
TG_BOT_TOKEN=test-token
OUT_VIDEO=${JSON.stringify(fixture.video)}
OUT_CAPTION=/dev/null
STATS_JSON=${JSON.stringify(fixture.stats)}
WITHDRAW_AMOUNT=300
REPLY_MARKUP=
${tail}
`;
      const res = await spawnAsync('bash', ['-c', script], {
        cwd: ROOT,
        env: baseEnv(state, {
          FAKE_TG_RESPONSE: JSON.stringify({ ok: true, result: { message_id: 99 } }),
        }),
      });
      assert.strictEqual(res.code, 0, res.logs);
      assert.match(res.stdout, /posted to Telegram \(message_id=99\)/);
      assert.strictEqual(state.requests.filter((r) => r.path === '/api/v1/posts').length, 1);
      assert.match(res.stdout, /Zernio: published post_id=post-123/);

      const before = state.requests.length;
      const skipScript = `
say() { printf '==> %s\\n' "$*"; }
warn() { printf '!! %s\\n' "$*" >&2; }
die() { exit 1; }
${fn[0]}
ROOT=${JSON.stringify(ROOT)}
MODE=recap
ANGLE=usdt_guide
DATE=2026-12-14
DRY_RUN=0
OUT_VIDEO=${JSON.stringify(fixture.video)}
STATS_JSON=${JSON.stringify(fixture.stats)}
WITHDRAW_AMOUNT=300
ZERNIO_API_KEY=${JSON.stringify(API_KEY)}
`;
      const skipRes = await spawnAsync('bash', ['-c', `${skipScript}\ncrosspost_zernio`], {
        cwd: ROOT,
        env: baseEnv(state),
      });
      assert.strictEqual(skipRes.code, 0, skipRes.logs);
      assert.strictEqual(state.requests.length, before, 'recap never calls Zernio');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('Facebook Reel Telegram CTA is appended in profits and withdraw modes without altering existing captions', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const profits = await runHelper(state, fixture, { date: '2026-12-14' });
      assert.strictEqual(profits.code, 0, profits.logs);
      const withdraw = await runHelper(state, fixture, { mode: 'withdraw', date: '2026-12-15' });
      assert.strictEqual(withdraw.code, 0, withdraw.logs);

      const posts = state.requests.filter((r) => r.path === '/api/v1/posts');
      assert.strictEqual(posts.length, 2);
      const profitBody = parsePostBody(posts[0]);
      const withdrawBody = parsePostBody(posts[1]);

      const profitFacebook = profitBody.platforms.find((p) => p.platform === 'facebook');
      assert.strictEqual(
        profitFacebook.customContent,
        profitBody.content + '\n\n#Reels #arbitrage\n\n' + FACEBOOK_TELEGRAM_CTA
      );
      assert.match(profitFacebook.customContent, /Today's P&L: \+\$68\.00/);
      assert.match(profitFacebook.customContent, /Test the exact same engine free with the \$50 promo credit/);
      assert.ok(profitFacebook.customContent.endsWith(FACEBOOK_TELEGRAM_CTA));
      assert.ok(!profitBody.content.includes('t.me/KalderixUser'));

      const withdrawFacebook = withdrawBody.platforms.find((p) => p.platform === 'facebook');
      assert.strictEqual(
        withdrawFacebook.customContent,
        withdrawBody.content + '\n\n#Reels #arbitrage\n\n' + FACEBOOK_TELEGRAM_CTA
      );
      assert.match(withdrawFacebook.customContent, /Kalderix \| withdrawal receipt/);
      assert.match(withdrawFacebook.customContent, /\$300\.00 USDT on TRC20/);

      const profitTikTok = profitBody.platforms.find((p) => p.platform === 'tiktok');
      assert.ok(!profitTikTok.customContent.includes(FACEBOOK_TELEGRAM_CTA));
      const profitYouTube = profitBody.platforms.find((p) => p.platform === 'youtube');
      assert.strictEqual(profitYouTube.platformSpecificData.firstComment, YOUTUBE_FIRST_COMMENT);
      assert.ok(!profitYouTube.customContent.includes('t.me/KalderixUser'));
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('YouTube gets the exact first comment after upload, visibility stays unchanged, and pin limitation is logged', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture, {
        env: { ZERNIO_YOUTUBE_VISIBILITY: 'private' },
      });
      assert.strictEqual(res.code, 0, res.logs);
      const postReq = state.requests.find((r) => r.path === '/api/v1/posts');
      const body = parsePostBody(postReq);
      const youtube = body.platforms.find((p) => p.platform === 'youtube');

      assert.strictEqual(youtube.platformSpecificData.firstComment, YOUTUBE_FIRST_COMMENT);
      assert.ok(YOUTUBE_FIRST_COMMENT.startsWith('Follow our trading journey and see more updates and proof on Telegram: https://t.me/KalderixUser'));
      assert.ok(YOUTUBE_FIRST_COMMENT.includes('Register with Kalderix: https://kalderix.co/signup?ref=KDX-9EAR8Y'));
      assert.strictEqual(youtube.platformSpecificData.visibility, 'private');
      assert.strictEqual(youtube.platformSpecificData.madeForKids, false);
      assert.strictEqual(youtube.customContent, body.content + '\n\n#Shorts #arbitrage');
      assert.ok(youtube.platformSpecificData.title.length <= 100);

      assert.match(res.stdout, /youtube first comment enabled after upload; pinning is not supported by the YouTube API/);
      assert.strictEqual(state.requests.some((r) => /\/pin$/.test(r.path)), false, 'no unsupported YouTube pin call');
      assert.strictEqual(state.requests.some((r) => r.path.includes('/inbox/comments')), false);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('promotion applies only to future post creation with no edit, republish, duplicate or existing-post requests', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  await withMock({}, async (state) => {
    const fixture = makeFixture();
    try {
      const res = await runHelper(state, fixture);
      assert.strictEqual(res.code, 0, res.logs);
      assert.deepStrictEqual(
        state.requests.map((r) => `${r.method} ${r.path}`),
        [
          'GET /api/v1/accounts/health',
          'POST /api/v1/media/presign',
          'PUT /storage/upload',
          'POST /api/v1/posts',
        ]
      );
      assert.strictEqual(state.requests.filter((r) => r.path === '/api/v1/posts').length, 1);
      for (const forbidden of [
        '/update-metadata',
        '/inbox/comments',
        '/edit',
        '/retry',
        '/unpublish',
        '/pin',
        '/posts/',
      ]) {
        assert.ok(!HELPER_SRC.includes(forbidden), `helper must not call ${forbidden}`);
      }
      assert.ok(!HELPER_SRC.includes('6b202d983cd02b2a2f65fcf2'), 'no existing post ID is referenced');
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});

test('workflow and env docs expose Zernio configuration without breaking Telegram', () => {
  assert.match(WORKFLOW_SRC, /^  ZERNIO_API_KEY: \$\{\{ secrets\.ZERNIO_API_KEY \}\}$/m);
  assert.match(WORKFLOW_SRC, /^  ZERNIO_PLATFORMS: \$\{\{ vars\.ZERNIO_PLATFORMS \|\| secrets\.ZERNIO_PLATFORMS \|\| 'tiktok,facebook,youtube' \}\}$/m);
  assert.match(WORKFLOW_SRC, /^  ZERNIO_TIKTOK_ACCOUNT_ID: /m);
  assert.match(WORKFLOW_SRC, /^  ZERNIO_FACEBOOK_ACCOUNT_ID: /m);
  assert.match(WORKFLOW_SRC, /^  ZERNIO_YOUTUBE_ACCOUNT_ID: /m);
  for (const name of [
    'ZERNIO_TIKTOK_CONSENT_CONFIRMED',
    'ZERNIO_TIKTOK_PRIVACY_LEVEL',
    'ZERNIO_TIKTOK_ALLOW_COMMENT',
    'ZERNIO_TIKTOK_ALLOW_DUET',
    'ZERNIO_TIKTOK_ALLOW_STITCH',
    'ZERNIO_YOUTUBE_VISIBILITY',
    'ZERNIO_FACEBOOK_DRAFT',
  ]) {
    assert.match(WORKFLOW_SRC, new RegExp(`^  ${name}: `, 'm'));
  }
  assert.match(WORKFLOW_SRC, /ZERNIO_API_KEY  secret from https:\/\/docs\.zernio\.com\/guides\/media-uploads/);
  assert.match(WORKFLOW_SRC, /ZERNIO_TIKTOK_CONSENT_CONFIRMED/);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_API_KEY=$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_PLATFORMS=tiktok,facebook,youtube$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_TIKTOK_ACCOUNT_ID=$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_FACEBOOK_ACCOUNT_ID=$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_YOUTUBE_ACCOUNT_ID=$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_TIKTOK_CONSENT_CONFIRMED=$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_TIKTOK_PRIVACY_LEVEL=$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_TIKTOK_ALLOW_COMMENT=false$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_TIKTOK_ALLOW_DUET=false$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_TIKTOK_ALLOW_STITCH=false$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_YOUTUBE_VISIBILITY=private$/m);
  assert.match(ENV_EXAMPLE_SRC, /^ZERNIO_FACEBOOK_DRAFT=false$/m);

  // The call must be inside the Telegram sendVideo ok branch, after the
  // response check, never before it or in the rejection branch.
  const sendVideo = SHELL_SRC.indexOf('/sendVideo');
  const caseStart = SHELL_SRC.indexOf('case "$RESP" in', sendVideo);
  const okBranch = SHELL_SRC.indexOf('*\'"ok":true\'*)', caseStart);
  const zernioCall = SHELL_SRC.indexOf('crosspost_zernio', okBranch);
  const rejectBranch = SHELL_SRC.indexOf('*) die "Telegram rejected the upload', caseStart);
  assert.ok(caseStart > 0 && okBranch > caseStart && zernioCall > okBranch && rejectBranch > zernioCall);
  assert.ok(!SHELL_SRC.slice(rejectBranch).includes('crosspost_zernio'));
  assert.match(SHELL_SRC, /\[ "\$MODE" = "profits" \] \|\| \[ "\$MODE" = "withdraw" \]/);
  assert.match(SHELL_SRC, /\[ "\$DRY_RUN" -eq 0 \]/);
});
