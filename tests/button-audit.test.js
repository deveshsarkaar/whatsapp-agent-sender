// Static button audit: every nav/panel target must exist, every button must have
// a handler, and no dead references to removed elements may remain.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

test('every data-nav value has a matching page', () => {
  const navs = [...new Set([...html.matchAll(/data-nav="([^"]+)"/g)].map((m) => m[1]))];
  assert.ok(navs.length > 0);
  for (const nav of navs) {
    assert.ok(html.includes(`id="page-${nav}"`), `no page for data-nav="${nav}"`);
  }
});

test('every data-panel value has a matching panel', () => {
  const panels = [...new Set([...html.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]))]
    .filter((p) => p.endsWith('Panel')); // wizard steps use numeric data-panel values, not settings panels
  assert.ok(panels.length > 0);
  for (const p of panels) {
    assert.ok(html.includes(`id="${p}"`), `no panel element for data-panel="${p}"`);
  }
});

test('add account form has a full world country picker', () => {
  assert.ok(html.includes('id="countryPickerBtn"'), 'no country picker button');
  assert.ok(html.includes('id="countryPickerList"'), 'no country picker list');
  assert.ok(html.includes('id="countrySearch"'), 'no country search');
  assert.ok(html.includes('id="profileDialCode"'), 'no dial code input');
  assert.ok(html.indexOf('countryPickerBtn') < html.indexOf('countryPickerList'), 'country list must render below the picker button, like WhatsApp');
  assert.ok(js.includes('function fullProfilePhone'), 'no fullProfilePhone helper');
  const m = js.match(/const COUNTRIES = \[([\s\S]*?)\n\];/);
  assert.ok(m, 'no COUNTRIES list');
  const count = (m[1].match(/\['[A-Z]{2}',/g) || []).length;
  assert.ok(count >= 240, `only ${count} countries, need the full 249-country list`);
  for (const name of ['India', 'United States', 'Vatican City', 'Dominican Republic', 'Jamaica', 'American Samoa', 'Wake Island', 'Türkiye', 'Isle of Man']) {
    assert.ok(m[1].includes(`'${name}'`), `missing country ${name}`);
  }
  assert.ok(js.includes('scrollIntoView'), 'picker does not scroll the selected country into view');
});

test('plan page is reachable from the drawer', () => {
  assert.ok(html.includes('id="drawerPlanBtn"'), 'drawer has no Pro Plan button');
  assert.ok(js.includes("getElementById('drawerPlanBtn')"), 'drawerPlanBtn has no click binding');
  assert.ok(html.includes('id="drawerPlanCard"'), 'drawer has no Pro Plan Active card');
  assert.ok(js.includes("getElementById('drawerPlanCard')"), 'drawerPlanCard has no click binding');
  assert.ok(html.includes('id="page-plan"'), 'no page-plan');
  assert.ok(html.includes('id="page-upgrade"'), 'no page-upgrade');
});

test('download-app buttons open a real page, not just a toast', () => {
  assert.ok(html.includes('download-app-btn'), 'no download-app buttons in HTML');
  assert.ok(js.includes("showInfo('Download App'"), 'download-app handler does not open the Download App page');
});

test('no dead references to removed elements', () => {
  for (const id of ['dashSettings', 'quickAddContacts', 'quickUseTemplate', 'quickSchedule', 'quickReports', 'sidebarReports']) {
    assert.ok(!js.includes(id), `dead reference remains in app.js: ${id}`);
    assert.ok(!html.includes(`id="${id}"`), `orphan element in HTML: ${id}`);
  }
});

test('failed API calls surface a visible toast instead of dying silently', () => {
  assert.ok(js.includes("addEventListener('unhandledrejection'"), 'no unhandledrejection handler');
});

test('every button id in HTML has a handler or a generic selector binding', () => {
  const generic = ['[data-nav]', '[data-panel]', '[data-campaign-filter]', '[data-log-filter]',
    '[data-log-tab]', '[data-contact-tab]', '.plan-option', '.pay-method', '.download-app-btn', '[data-fmt]'];
  const buttons = [...html.matchAll(/<button([^>]*)>/g)];
  const missing = [];
  for (const [, attrs] of buttons) {
    const id = (attrs.match(/id="([^"]+)"/) || [])[1];
    if (!id) {
      const hit = generic.some((sel) => {
        if (sel.startsWith('[data-')) {
          const attr = sel.slice(1, -1);
          return attrs.includes(attr.split('=')[0] + '=');
        }
        const cls = (attrs.match(/class="([^"]+)"/) || [])[1] || '';
        return cls.split(' ').includes(sel.slice(1));
      });
      if (!hit) missing.push(`button without id or generic binding: ${attrs.slice(0, 80)}`);
      continue;
    }
    if (js.includes(`'${id}'`) || js.includes(`"${id}"`) || js.includes(`#${id}`)) continue;
    missing.push(id);
  }
  assert.deepEqual(missing, []);
});
