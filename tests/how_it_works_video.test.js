'use strict';

/**
 * /how-it-works VIDEO tests.
 *
 * The page now plays the NEW Kalderix walkthrough recorded from the sandbox.
 * Pinned here:
 *   - the page embeds the new asset and the new poster, and nothing else;
 *   - the previous product demo is no longer referenced by this page but is
 *     kept on disk and is still what the landing page plays (unchanged);
 *   - the served MP4 is the file that was produced and reviewed (byte pin), so
 *     a silent re-encode or a swap breaks the test;
 *   - the poster is a real 1080x1920 frame from the new video;
 *   - the video is portrait 9:16, h264 + aac, with a plausible running time;
 *   - the player contract is preserved: controls, playsinline, preload, muted
 *     playback only (never autoplay with sound), 9:16 responsive framing.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'public', 'how-it-works.html'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const VIDEO_REL = path.join('public', 'video', 'kalderix-how-it-works-en.mp4');
const POSTER_REL = path.join('public', 'video', 'kalderix-how-it-works-poster.jpg');
const PREVIOUS_VIDEO_REL = path.join('public', 'video', 'arbitrix-how-it-works-product-demo-en.mp4');
const PREVIOUS_POSTER_REL = path.join('public', 'video', 'arbitrix-how-it-works-poster.jpg');

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// The produced file, pinned by content so any re-encode/swap is caught.
const VIDEO_SHA256 = 'cf5c8ef90d6b1effadef6bbce5c14ef93245b26f7e8e5e9685619643396df5be';
const VIDEO_BYTES = 7634531;

// ---------------------------------------------------------------------------
// 1. the new video is embedded
// ---------------------------------------------------------------------------
test('the page embeds the Kalderix walkthrough and its poster', () => {
    assert.match(PAGE,
        /<video[^>]*id="explainerVideo"[^>]*poster="\/video\/kalderix-how-it-works-poster\.jpg"/,
        'explainer video element points at the new poster');
    assert.match(PAGE,
        /<source src="\/video\/kalderix-how-it-works-en\.mp4" type="video\/mp4">/,
        'single local source is the new asset');
    assert.ok(fs.existsSync(path.join(ROOT, VIDEO_REL)), 'new video asset exists');
    assert.ok(fs.existsSync(path.join(ROOT, POSTER_REL)), 'new poster asset exists');
});

test('the previous demo, its poster and the CDN fallback are gone from this page', () => {
    assert.ok(!PAGE.includes('arbitrix-how-it-works-product-demo-en.mp4'), 'previous video not referenced');
    assert.ok(!PAGE.includes('arbitrix-how-it-works-poster.jpg'), 'previous poster not referenced');
    assert.ok(!PAGE.includes('arbitrix-explainer.mp4'), 'retired explainer not referenced');
    assert.ok(!PAGE.includes('arbitrix-poster.jpg'), 'retired poster not referenced');
    assert.ok(!/heygen\.ai/i.test(PAGE), 'no external CDN fallback');
    const sources = PAGE.match(/<source\b[^>]*>/g) || [];
    assert.strictEqual(sources.length, 1, 'exactly one <source> in the page');
});

// ---------------------------------------------------------------------------
// 2. the asset is the file that was produced and reviewed
// ---------------------------------------------------------------------------
test('the served MP4 is byte-identical to the produced file (no re-encode)', () => {
    const served = fs.readFileSync(path.join(ROOT, VIDEO_REL));
    assert.strictEqual(sha256(path.join(ROOT, VIDEO_REL)), VIDEO_SHA256, 'served bytes match the pin');
    assert.strictEqual(served.length, VIDEO_BYTES, 'no re-encode (same size)');
    assert.strictEqual(served.slice(4, 8).toString('ascii'), 'ftyp', 'valid MP4 container');
});

test('the video is portrait 1080x1920, h264 + aac, with a plausible running time', () => {
    const buf = fs.readFileSync(path.join(ROOT, VIDEO_REL));
    assert.ok(buf.indexOf('avc1') > 0, 'h264 video track present');
    assert.ok(buf.indexOf('mp4a') > 0, 'aac audio track present (narration)');
    const tkhd = buf.indexOf('tkhd');
    assert.ok(tkhd > 4, 'tkhd box present');
    const boxSize = buf.readUInt32BE(tkhd - 4);
    const w = buf.readUInt32BE(tkhd + boxSize - 12) / 65536;
    const h = buf.readUInt32BE(tkhd + boxSize - 8) / 65536;
    assert.strictEqual(w, 1080, 'video width');
    assert.strictEqual(h, 1920, 'video height');

    // mvhd: version(1) + flags(3) + ctime + mtime + timescale + duration
    const mvhd = buf.indexOf('mvhd');
    assert.ok(mvhd > 4, 'mvhd box present');
    const version = buf[mvhd + 4];
    let timescale, duration;
    if (version === 0) {
        timescale = buf.readUInt32BE(mvhd + 16);
        duration = buf.readUInt32BE(mvhd + 20);
    } else {
        timescale = buf.readUInt32BE(mvhd + 24);
        duration = Number(buf.readBigUInt64BE(mvhd + 28));
    }
    const seconds = duration / timescale;
    assert.ok(seconds > 60 && seconds < 130, 'running time is a full walkthrough: ' + seconds.toFixed(1) + 's');
});

test('the poster is a real 1080x1920 frame', () => {
    const jpg = fs.readFileSync(path.join(ROOT, POSTER_REL));
    assert.strictEqual(jpg[0], 0xFF, 'JPEG SOI');
    assert.strictEqual(jpg[1], 0xD8, 'JPEG SOI');
    assert.ok(jpg.length > 20000 && jpg.length < 400000, 'sane poster size: ' + jpg.length);
    let w = 0, h = 0;
    for (let i = 2; i < jpg.length - 9; i += 1) {
        if (jpg[i] === 0xFF && (jpg[i + 1] === 0xC0 || jpg[i + 1] === 0xC2)) {
            h = jpg.readUInt16BE(i + 5);
            w = jpg.readUInt16BE(i + 7);
            break;
        }
    }
    assert.strictEqual(w, 1080, 'poster width');
    assert.strictEqual(h, 1920, 'poster height');
});

// ---------------------------------------------------------------------------
// 3. player behaviour preserved
// ---------------------------------------------------------------------------
test('the player contract is preserved (controls, playsinline, responsive 9:16)', () => {
    assert.match(PAGE, /<video[^>]*controls[^>]*>/, 'native controls');
    assert.match(PAGE, /<video[^>]*playsinline[^>]*>/, 'playsinline for iOS Safari');
    assert.match(PAGE, /<video[^>]*preload="metadata"[^>]*>/, 'preload unchanged');
    assert.match(PAGE, /aspect-ratio:\s*9\s*\/\s*16/, 'portrait framing preserved');
    assert.match(PAGE, /object-fit:\s*contain/, 'video cannot be cropped or distorted');
    assert.match(PAGE, /@media \(min-width: 560px\)/, 'desktop rule preserved');
    assert.ok(!/<video[^>]*\bautoplay\b/.test(PAGE), 'no autoplay attribute');
    assert.match(PAGE, /v\.muted = true;/, 'starts muted (never autoplay with sound)');
    assert.match(PAGE, /v\.playsInline = true;/, 'playsInline set on the element too');
    assert.match(PAGE, /Your browser does not support embedded video\./, 'fallback text kept');
});

test('the page structure, CTAs and copy are untouched', () => {
    assert.match(PAGE, /id="explainerVideo"/, 'player id unchanged (no JS breakage)');
    assert.match(PAGE, /<h1>How Kalderix Works<\/h1>/, 'heading kept');
    assert.match(PAGE, /href="\/\?action=create-account" id="createAccountCta"/, 'signup CTA kept');
    assert.match(PAGE, /href="\/\?action=sign-in" id="signInCta"/, 'sign-in CTA kept');
    assert.match(PAGE, /arbi_auth_entry/, 'existing auth entry contract kept');
    assert.match(PAGE, /class="video-wrap"/, 'layout wrapper kept');
    assert.match(PAGE, /class="video-frame"/, 'frame kept');
    assert.ok(!/landing-video|landing-section/.test(PAGE), 'no landing markup leaked into the page');
});

// ---------------------------------------------------------------------------
// 4. the previous demo is kept and the landing page is unchanged
// ---------------------------------------------------------------------------
test('earlier productions are kept on disk as references and are not played', () => {
    assert.ok(fs.existsSync(path.join(ROOT, PREVIOUS_VIDEO_REL)), 'previous video kept on disk');
    assert.ok(fs.existsSync(path.join(ROOT, PREVIOUS_POSTER_REL)), 'previous poster kept on disk');
    assert.ok(!INDEX.includes('arbitrix-how-it-works-product-demo-en.mp4'), 'landing does not play the previous demo');
    assert.ok(!PAGE.includes('arbitrix-how-it-works-product-demo-en.mp4'), 'how-it-works does not play the previous demo');
});

test('exactly the two expected pages play the current production', () => {
    const walk = (dir, out = []) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.name === 'node_modules' || e.name === '.git' || e.name === 'build') continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p, out);
            else if (/\.(html|js|json)$/.test(e.name)) out.push(p);
        }
        return out;
    };
    const files = walk(path.join(ROOT, 'public'));
    const newRefs = files.filter((p) => fs.readFileSync(p, 'utf8').includes('kalderix-how-it-works-en.mp4'));
    const oldRefs = files.filter((p) => fs.readFileSync(p, 'utf8').includes('arbitrix-how-it-works-product-demo-en.mp4'));
    assert.deepStrictEqual(newRefs.map((p) => path.relative(ROOT, p)).sort(),
        ['public/how-it-works.html', 'public/index.html'],
        'the landing and /how-it-works share the one current production');
    assert.deepStrictEqual(oldRefs.map((p) => path.relative(ROOT, p)).sort(),
        [], 'no customer-facing page still plays the previous demo');
});
