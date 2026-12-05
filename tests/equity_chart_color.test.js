'use strict';
/**
 * The Equity chart line is MONEY, so it uses the shared success green
 * (`--kx-success`, #2EBD85) rather than the brand azure.
 *
 * WHY: the smoke test after PR #253 measured a blue #5EA0FF line on a dashboard
 * whose P/L figures, positive values and running-state pill are already green -
 * the chart read as a decorative brand element instead of an equity curve. The
 * line, its fill gradient, the hover dot and the tooltip body must all follow
 * ONE variable, so they cannot drift apart again, and the rest of the chart
 * (grid, axis ticks, legend state, tooltip surface) is unchanged so it stays
 * readable on the existing dark theme.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

/** Extract a top-level `function name(...) { ... }` by brace matching. */
function extractFunction(source, name) {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start > 0, 'missing function: ' + name);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error('unbalanced function: ' + name);
}

const INIT_CHART = extractFunction(INDEX, 'initChart');
const CHART_COLOR = extractFunction(INDEX, 'chartColor');
const CHART_RGBA = extractFunction(INDEX, 'chartRgba');

/* ------------------------------------------------------------------ *
 * 1. The configuration itself
 * ------------------------------------------------------------------ */

test('1. the chart reads the success token, with the token value as fallback', () => {
    assert.match(INIT_CHART, /chartColor\('--kx-success', '#2EBD85'\)/,
        'the line colour comes from the shared success token');
    assert.strictEqual((INIT_CHART.match(/chartColor\('--kx-success'/g) || []).length, 1,
        'one definition, reused by every part of the chart');
    assert.ok(!/--brand/.test(INIT_CHART), 'the chart no longer reads the brand accent');
    assert.ok(!/#5EA0FF/i.test(INIT_CHART), 'no hardcoded azure in the chart');
});

test('2. line, fill gradient, hover dot and tooltip body share one variable', () => {
    assert.match(INIT_CHART, /const lineColor = chartColor\('--kx-success', '#2EBD85'\);/);
    assert.match(INIT_CHART, /borderColor: lineColor/);
    assert.match(INIT_CHART, /backgroundColor: gradient/);
    assert.match(INIT_CHART, /pointHoverBackgroundColor: lineColor/);
    assert.match(INIT_CHART, /bodyColor: lineColor/);
    assert.strictEqual((INIT_CHART.match(/chartRgba\(lineColor,/g) || []).length, 3,
        'the three gradient stops derive from the same colour');
});

test('3. nothing else about the chart changed: fill, width, grid, ticks, legend', () => {
    assert.match(INIT_CHART, /borderWidth: 2\.5/, 'line weight unchanged');
    assert.match(INIT_CHART, /fill: true/, 'the area fill is kept');
    assert.match(INIT_CHART, /tension: 0\.35/, 'curve shape unchanged');
    assert.match(INIT_CHART, /legend: \{ display: false \}/, 'no new legend was introduced');
    assert.match(INIT_CHART, /chartColor\('--kx-text', '#E8EEF7'\)/, 'tooltip title stays readable');
    assert.match(INIT_CHART, /chartColor\('--kx-surface-2', '#1C2634'\)/, 'tooltip surface unchanged');
    assert.match(INIT_CHART, /chartColor\('--text-muted', '#8C9AB8'\)/, 'axis ticks stay muted, not green');
    assert.match(INIT_CHART, /grid: \{ color: gridColor/, 'the grid is unchanged');
});

test('4. the green is the SAME token the rest of the dashboard uses', () => {
    assert.strictEqual((INDEX.match(/--kx-success:#2EBD85/g) || []).length, 1,
        'ONE definition of the success colour');
    const pill = INDEX.slice(INDEX.indexOf('.kx-state-pill[data-state="running"]'),
        INDEX.indexOf('.kx-state-pill[data-state="running"]') + 400);
    assert.match(pill, /var\(--kx-success/, 'the running pill uses the same token');
    assert.match(pill, /rgba\(46,189,133/, 'and the same channel values');
});

test('5. production and sandbox share ONE chart implementation (parity by construction)', () => {
    assert.ok(!/MARKETING_SANDBOX|APP\.environment/.test(INIT_CHART),
        'the chart has no environment branch, so both dashboards render the same colours');
    assert.strictEqual((INDEX.match(/datasets\[0\]\.borderColor\s*=/g) || []).length, 0,
        'no later code re-colours the line (a single source in initChart)');
});

test('6. brand-blue calls to action are untouched', () => {
    assert.match(INDEX, /--brand:#5EA0FF/, 'the brand accent still exists');
    const depositBtn = INDEX.slice(INDEX.indexOf('.kx-hero .stat-deposit-btn#availableDepositBtn'),
        INDEX.indexOf('.kx-hero .stat-deposit-btn#availableDepositBtn') + 240);
    assert.match(depositBtn, /background:var\(--brand\)/, 'the Deposit CTA keeps the brand accent');
});

/* ------------------------------------------------------------------ *
 * 2. Execute the real function
 * ------------------------------------------------------------------ */

function renderChart(styleMap) {
    const stops = [];
    const gradient = { addColorStop: (at, color) => stops.push([at, color]) };
    const canvas = { getContext: () => ({ createLinearGradient: () => gradient }) };
    const sandbox = {
        console: { warn: () => {}, log: () => {}, error: () => {} },
        APP: { chartData: { live: { labels: ['a', 'b'], values: [100, 110] } }, liveData: { balance: 110 } },
        document: { getElementById: (id) => (id === 'pnlChart' ? canvas : null), documentElement: {} },
        getComputedStyle: () => ({ getPropertyValue: (name) => styleMap[name] || '' }),
        Chart: function Chart(ctx, config) { sandbox.__config = config; },
        updateChartStats: () => {},
        formatCurrency: (v) => '$' + v,
        getEl: (id) => sandbox.document.getElementById(id)
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext([CHART_COLOR, CHART_RGBA, INIT_CHART, 'initChart();'].join('\n'), sandbox);
    return { config: sandbox.__config, stops: stops };
}

test('7. the constructed chart is green end to end (token resolved from CSS)', () => {
    const out = renderChart({ '--kx-success': '#2EBD85', '--kx-text': '#E8EEF7', '--kx-surface-2': '#1C2634', '--text-muted': '#8C9AB8' });
    const dataset = out.config.data.datasets[0];
    assert.strictEqual(dataset.borderColor, '#2EBD85', 'the line is the success green');
    assert.strictEqual(dataset.pointHoverBackgroundColor, '#2EBD85', 'the hover dot matches');
    assert.deepStrictEqual(out.stops, [
        [0, 'rgba(46, 189, 133, 0.35)'],
        [0.5, 'rgba(46, 189, 133, 0.1)'],
        [1, 'rgba(46, 189, 133, 0)']
    ], 'the fill gradient is the same green, fading out');
    assert.strictEqual(out.config.options.plugins.tooltip.bodyColor, '#2EBD85', 'the tooltip body matches');
    assert.strictEqual(out.config.options.plugins.tooltip.backgroundColor, '#1C2634', 'the tooltip surface is untouched');
    assert.strictEqual(out.config.options.plugins.legend.display, false, 'still no legend');
    assert.strictEqual(dataset.fill, true);
    assert.strictEqual(dataset.borderWidth, 2.5);
    assert.strictEqual(dataset.data.length, 2, 'the equity series still renders');
});

test('8. a missing CSS variable still falls back to the same green', () => {
    const out = renderChart({});
    assert.strictEqual(out.config.data.datasets[0].borderColor, '#2EBD85',
        'the hardcoded fallback is the token value, not an approximation');
    assert.strictEqual(out.stops[0][1], 'rgba(46, 189, 133, 0.35)');
});
