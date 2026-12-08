'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function desktopBlock() {
  const m = css.match(/@media \(min-width: 1024px\)\{([\s\S]*?)\n\}/);
  assert.ok(m, 'no desktop @media (min-width: 1024px) block in style.css');
  return m[1];
}

test('desktop layout: media query exists and stylesheet version is bumped', () => {
  desktopBlock();
  assert.ok(html.includes('style.css?v=20261208-license2'), 'stylesheet version not bumped for the desktop CSS');
});

test('desktop layout: drawer becomes a permanent left sidebar', () => {
  const b = desktopBlock();
  assert.match(b, /\.drawer\{[^}]*position:fixed[^}]*left:0[^}]*width:280px[^}]*transform:none/);
  assert.match(b, /\.drawer-overlay\{display:none\}/);
  assert.match(b, /\.drawer-close\{display:none\}/);
});

test('desktop layout: bottom nav and hamburger hidden, content widens', () => {
  const b = desktopBlock();
  assert.match(b, /\.bottom-nav\{display:none\}/);
  assert.match(b, /#menuBtn\{display:none\}/);
  assert.match(b, /\.phone-shell\{[^}]*max-width:none[^}]*padding-left:280px/);
  assert.match(b, /main\{[^}]*max-width:1120px/);
});

test('desktop layout: stat tiles go 4-across, add-account form stays narrow', () => {
  const b = desktopBlock();
  assert.match(b, /\.stat-grid\{grid-template-columns:repeat\(4,1fr\)\}/);
  assert.match(b, /\.acct-form\{max-width:640px\}/);
});
