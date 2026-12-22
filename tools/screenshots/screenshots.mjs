// Screenshot every AXSYS screen with Playwright: no clicking needed.
// Run by take.sh. Usage: node screenshots.mjs [baseUrl] [outDir]  (env AXSYS_USER / AXSYS_PASS)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = (process.argv[2] || 'http://localhost:8095').replace(/\/$/, '');
const OUT = process.argv[3] || 'shots';
const USER = process.env.AXSYS_USER || 'admin';
const PASS = process.env.AXSYS_PASS || 'password';
const PAGES = [
  ['logs', 'reports'], ['personnel', 'persons'], ['access-groups', 'groups'],
  ['schedules', 'schedules'], ['devices', 'devices'], ['readers', 'readers'],
  ['system', 'system'], ['users', 'users'],
];
mkdirSync(OUT, { recursive: true });

const res = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: USER, password: PASS }),
});
if (!res.ok) throw new Error(`login failed: ${res.status} ${await res.text()}`);
const { token, user } = await res.json();

const browser = await chromium.launch();
const viewport = { width: 1440, height: 900 };

// The sign-in page, before logging in.
{
  const page = await browser.newPage({ viewport });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${OUT}/00-login.png` });
  await page.close();
}

const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
await ctx.addInitScript(([t, u]) => {
  localStorage.setItem('axsys_token', t);
  localStorage.setItem('axsys_user', u);
}, [token, JSON.stringify(user)]);
const page = await ctx.newPage();
let n = 1;
for (const [name, key] of PAGES) {
  await page.goto(`${BASE}/#${key}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500); // let lists and the live feed settle
  const file = `${OUT}/${String(n++).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: file });
  console.log('saved', file);
}
await browser.close();
