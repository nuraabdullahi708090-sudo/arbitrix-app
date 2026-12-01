#!/usr/bin/env node
'use strict';

/**
 * Command-line translation, Vietnamese <-> English.
 *
 * Thin wrapper around the SAME engine the web panel and the Telegram bot use
 * (services/support/SupportTranslator.js): no second prompt, no second provider
 * configuration, no separate credential.
 *
 * USAGE
 *   node scripts/translate-message.js --from vi --to en "Xin chào, tôi muốn nạp tiền"
 *   echo "Thanks, your withdrawal is approved." | node scripts/translate-message.js --from en --to vi
 *   node scripts/translate-message.js --direction vi-en --file message.txt
 *   node scripts/translate-message.js --from vi --to en --json "…"
 *
 * CREDENTIALS
 *   DEEPSEEK_API_KEY (or a translator already configured through
 *   SUPPORT_TRANSLATION_* / AI_SUPPORT_*). The key is read from the environment
 *   only and is never printed; every line of output is redacted before printing.
 *
 * EXIT CODES
 *   0 translation produced
 *   1 bad usage
 *   2 no usable translation provider configured
 *   3 the translator refused or failed (reason printed)
 *   4 no input text
 */

const fs = require('fs');
const path = require('path');

const {
    createSupportTranslator,
    resolveTranslationConfig
} = require(path.join(__dirname, '..', 'services', 'support', 'SupportTranslator'));
const { protectedTokenDiff, MAX_MESSAGE_CHARS } = require(path.join(__dirname, '..', 'services', 'support', 'TranslationValueGuard'));

const LANGS = ['vi', 'en'];
const VALUE_FLAGS = ['from', 'to', 'direction', 'file'];

/**
 * Accept both `--flag value` and `--flag=value`. Known value flags consume the
 * next argument; anything else starting with `--` is boolean; the remaining
 * arguments are the message text.
 */
function parseArgs(args) {
    const flags = {};
    const rest = [];
    for (let i = 0; i < args.length; i += 1) {
        const current = args[i];
        if (current.indexOf('--') === 0) {
            const body = current.slice(2);
            const eq = body.indexOf('=');
            if (eq !== -1) {
                flags[body.slice(0, eq)] = body.slice(eq + 1);
            } else if (VALUE_FLAGS.indexOf(body) !== -1 && args[i + 1] !== undefined) {
                flags[body] = args[i + 1];
                i += 1;
            } else {
                flags[body] = true;
            }
        } else {
            rest.push(current);
        }
    }
    return { flags, rest };
}

const PARSED = parseArgs(process.argv.slice(2));
const FLAGS = PARSED.flags;
const positional = PARSED.rest;
const argValue = (name, fallback) => (FLAGS[name] === undefined ? fallback : FLAGS[name]);
const hasFlag = (name) => FLAGS[name] === true;

const AS_JSON = hasFlag('json');
const FILE = argValue('file', null);

const KEY = String(process.env.DEEPSEEK_API_KEY || '').trim();

/** Never let a credential reach stdout, whatever a provider error says. */
function redact(text) {
    const value = String(text === null || text === undefined ? '' : text);
    return KEY ? value.split(KEY).join('[redacted]') : value;
}

function out(line) {
    process.stdout.write(redact(line) + '\n');
}

function fail(code, message) {
    process.stderr.write(redact(message) + '\n');
    process.exit(code);
}

function resolveDirection() {
    const named = argValue('direction', null);
    if (named) {
        const pair = named.split('-');
        if (pair.length !== 2 || LANGS.indexOf(pair[0]) === -1 || LANGS.indexOf(pair[1]) === -1 || pair[0] === pair[1]) {
            fail(1, 'Invalid --direction "' + named + '". Use vi-en or en-vi.');
        }
        return { from: pair[0], to: pair[1] };
    }
    const from = argValue('from', null);
    const to = argValue('to', null);
    if (!from || !to) fail(1, 'Usage: --from vi --to en "<text>" (or --direction vi-en).');
    if (LANGS.indexOf(from) === -1 || LANGS.indexOf(to) === -1 || from === to) {
        fail(1, 'This tool translates only vi <-> en.');
    }
    return { from, to };
}

function readStdin() {
    try {
        return fs.readFileSync(0, 'utf8');
    } catch (e) {
        return '';
    }
}

function readInput() {
    if (FILE) {
        try {
            return fs.readFileSync(FILE, 'utf8');
        } catch (e) {
            fail(4, 'Could not read --file ' + FILE);
        }
    }
    if (positional.length) return positional.join(' ');
    return readStdin();
}

function buildTranslator() {
    const base = resolveTranslationConfig(process.env);
    const usable = base.enabled === true && base.provider !== 'off' && Boolean(base.apiKey);
    const config = usable ? base : (KEY ? Object.assign({}, base, {
        enabled: true,
        provider: 'deepseek',
        providerSource: 'translate-message-cli',
        apiKey: KEY,
        model: base.model || 'deepseek-chat'
    }) : null);
    if (!config) {
        fail(2, 'No translation provider configured. Set DEEPSEEK_API_KEY (or SUPPORT_TRANSLATION_PROVIDER + its key).');
    }
    const translator = createSupportTranslator({
        config: Object.assign({}, config, { maxChars: MAX_MESSAGE_CHARS })
    });
    if (!translator.isAvailable()) {
        fail(2, 'The configured provider is not usable (missing credential or fetch).');
    }
    return translator;
}

async function main() {
    const pair = resolveDirection();
    const text = String(readInput() || '').trim();
    if (!text) fail(4, 'No input text. Pass it as an argument, with --file, or through stdin.');
    if (text.length > MAX_MESSAGE_CHARS) fail(1, 'Input is longer than ' + MAX_MESSAGE_CHARS + ' characters.');

    const translator = buildTranslator();
    const validate = pair.to === 'vi';
    const result = await translator.translate(text, pair.from, pair.to, { validate });

    if (!result || result.ok !== true) {
        const reason = (result && result.reason) || 'error';
        if (AS_JSON) out(JSON.stringify({ ok: false, direction: pair.from + '-' + pair.to, error: reason }));
        fail(3, 'Translation refused or failed: ' + reason
            + (result && result.violations && result.violations.length ? ' (' + result.violations.join(', ') + ')' : ''));
    }

    const diff = protectedTokenDiff(text, result.text);
    const warning = (diff.changed.length || diff.missingEmoji.length)
        ? { changedValues: diff.changed, missingEmoji: diff.missingEmoji }
        : null;

    if (AS_JSON) {
        out(JSON.stringify({
            ok: true,
            direction: pair.from + '-' + pair.to,
            translation: result.text,
            warning
        }));
        return;
    }
    out(result.text);
    if (warning) {
        process.stderr.write(redact('WARNING: check these values before using the translation: '
            + warning.changedValues.concat(warning.missingEmoji).join(', ')) + '\n');
    }
}

main().catch((error) => {
    fail(3, 'Translation failed: ' + ((error && error.name) || 'Error'));
});
