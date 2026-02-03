/**
 * Usage:
 *   node crawl-client-nav.js <start-url> <output-folder> [maxDepth]
 *
 * Exemple:
 *   node crawl-client-nav.js https://sawad.framer.website ./mirror 2
 *
 * Notes:
 * - Dépendances: puppeteer node-fetch@2 mkdirp
 * - Ce script :
 *   1) visite start-url,
 *   2) injecte des hooks pour capter pushState/replaceState/popstate,
 *   3) collecte <a href> + éléments cliquables (role="link", buttons),
 *   4) tente de cliquer sur ces éléments pour provoquer la navigation client-side,
 *   5) si l'URL change et reste même origine -> ajoute à la file,
 *   6) sauvegarde le HTML rendu et télécharge les assets comme précédemment.
 *
 * Attention : cliquer automatiquement peut déclencher modales ou actions non désirées.
 * Limite le maxClicksPerPage pour être prudent.
 */
const fs = require('fs');
const path = require('path');
const url = require('url');
const fetch = require('node-fetch');
const puppeteer = require('puppeteer');
const { mkdirp } = require('mkdirp');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function toAbsolute(u, base) {
  if (!u) return null;
  try { return new url.URL(u, base).toString(); } catch { return null; }
}

async function downloadFile(fileUrl, dest) {
  try {
    const res = await fetch(fileUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = await res.buffer();
    await mkdirp(path.dirname(dest));
    fs.writeFileSync(dest, buffer);
    return true;
  } catch (err) {
    console.warn(`Failed to download ${fileUrl}: ${err.message}`);
    return false;
  }
}

function normalizePathForFs(u) {
  const p = new url.URL(u);
  let filePath = path.join(p.hostname, p.pathname);
  if (filePath.endsWith(path.sep)) filePath = path.join(filePath, 'index');
  return filePath.split(path.sep).join(path.posix.sep);
}

(async () => {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.error('Usage: node crawl-client-nav.js <start-url> <output-folder> [maxDepth]');
    process.exit(1);
  }
  const startUrl = args[0].replace(/\/$/, '');
  const out = args[1];
  const maxDepth = parseInt(args[2] || '2', 10);

  await mkdirp(out);
  const assetsDir = path.join(out, 'assets');
  await mkdirp(assetsDir);

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(60000);

  const origin = new url.URL(startUrl).origin;

  const queue = [{ url: startUrl, depth: 0 }];
  const seen = new Set([startUrl]);
  const assetUrls = new Set();
  const maxClicksPerPage = 30; // limiter les clics automatiques par page pour éviter boucles

  while (queue.length) {
    const { url: curUrl, depth } = queue.shift();
    console.log(`Visiting ${curUrl} (depth ${depth})`);
    try {
      await page.goto(curUrl, { waitUntil: 'networkidle2' });
    } catch (err) {
      console.warn(`goto failed for ${curUrl}: ${err.message}. Trying reload...`);
      try { await page.reload({ waitUntil: 'networkidle2' }); } catch (e) { console.warn('reload failed'); }
    }

    // injecter hook pour capter pushState/replaceState/popstate et exposer set de urls
    await page.evaluate(() => {
      if (window.__capturedUrls) return;
      window.__capturedUrls = new Set([location.href]);
      const wrap = (orig) => function () {
        const res = orig.apply(this, arguments);
        try { window.__capturedUrls.add(location.href); } catch (e) {}
        return res;
      };
      history.pushState = wrap(history.pushState);
      history.replaceState = wrap(history.replaceState);
      window.addEventListener('popstate', () => { try { window.__capturedUrls.add(location.href); } catch (e) {} });
      // record clicks that change location (fallback)
      document.addEventListener('click', (e) => {
        setTimeout(() => { try { window.__capturedUrls.add(location.href); } catch (e) {} }, 50);
      }, true);
    });

    // scroll to bottom to trigger lazy loads
    try {
      await page.evaluate(async () => {
        await new Promise(resolve => {
          let total = 0;
          const distance = 400;
          const timer = setInterval(() => {
            window.scrollBy(0, distance);
            total += distance;
            if (total > document.body.scrollHeight) {
              clearInterval(timer);
              resolve();
            }
          }, 200);
        });
      });
    } catch (e) {}

    await sleep(800);

    // collect candidate URLs from <a href> and from window.__capturedUrls
    const anchors = await page.$$eval('a[href]', as => as.map(a => a.getAttribute('href')));
    const captured = await page.evaluate(() => {
      try {
        return Array.from(window.__capturedUrls || []);
      } catch { return []; }
    });

    // normalize and queue anchors
    for (const a of anchors) {
      const abs = toAbsolute(a, curUrl);
      if (!abs) continue;
      if (!abs.startsWith(origin)) continue;
      const normalized = abs.split('#')[0].replace(/\/$/, '') || origin;
      if (!seen.has(normalized) && depth + 1 <= maxDepth) {
        seen.add(normalized);
        queue.push({ url: normalized, depth: depth + 1 });
      }
    }

    // also queue captured urls (history changes)
    for (const c of captured) {
      const abs = toAbsolute(c, curUrl);
      if (!abs) continue;
      if (!abs.startsWith(origin)) continue;
      const normalized = abs.split('#')[0].replace(/\/$/, '') || origin;
      if (!seen.has(normalized) && depth + 1 <= maxDepth) {
        seen.add(normalized);
        queue.push({ url: normalized, depth: depth + 1 });
      }
    }

    // Now try clicking on clickable candidates to provoke client-side navigation
    // We collect CSS selectors for clickable elements that are visible and not target=_blank
    const clickables = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('a, [role="link"], button, [data-link], [data-route]'));
      const out = [];
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const target = el.getAttribute ? el.getAttribute('target') : null;
        if (target && target === '_blank') continue;
        // compute an accessible CSS path (limited)
        let path = '';
        try {
          path = el.tagName.toLowerCase();
          if (el.id) path += `#${el.id}`;
          else if (el.className) path += '.' + Array.from(el.classList).join('.');
        } catch {}
        // store outerHTML as hint too
        out.push({ xpath: null, css: null, outer: el.outerHTML.slice(0, 200) });
      }
      return out.slice(0, 200); // limit count
    });

    console.log(`Found ${clickables.length} clickable candidates (will attempt up to ${maxClicksPerPage})`);

    // Attempt clicking: we look for visible anchors first (with href), then other elements by index
    let clicks = 0;
    // collect all element handles for possible clicking
    const candidatesHandles = await page.$$('a[href], [role="link"], button, [data-link], [data-route]');

    for (let i = 0; i < candidatesHandles.length && clicks < maxClicksPerPage; i++) {
      const handle = candidatesHandles[i];
      try {
        // skip if not visible
        const visible = await handle.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!visible) continue;

        // get href if present
        const href = await handle.evaluate(el => el.getAttribute && el.getAttribute('href'));
        if (href && href.startsWith('http') && !href.startsWith(origin)) continue;

        // remember current URL, click, wait and check URL
        const before = page.url();
        await handle.click({ delay: 100 }).catch(() => {});
        // wait a bit for client navigation
        await sleep(800);
        // wait network idle a bit
        try { await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 2000 }); } catch (e) {}
        const after = page.url();

        if (after && after !== before) {
          const normalized = after.split('#')[0].replace(/\/$/, '') || origin;
          if (!seen.has(normalized) && normalized.startsWith(origin) && depth + 1 <= maxDepth) {
            seen.add(normalized);
            queue.push({ url: normalized, depth: depth + 1 });
            console.log(`Discovered route by click: ${normalized}`);
          }
          // try to go back to original page to continue other clicks
          try {
            await page.goBack({ waitUntil: 'networkidle2', timeout: 5000 });
          } catch (e) {
            // if goBack fails, navigate again to curUrl
            try { await page.goto(curUrl, { waitUntil: 'networkidle2' }); } catch {}
          }
        }
        clicks++;
      } catch (err) {
        // ignore click errors and continue
      }
    }

    // capture the final rendered HTML for current page
    const html = await page.content();

    // gather asset urls from html
    const urlRegex = /(href|src)=["']([^"']+)["']/g;
    let m;
    while ((m = urlRegex.exec(html))) {
      const link = m[2];
      const abs = toAbsolute(link, curUrl);
      if (!abs) continue;
      if (abs.startsWith('data:') || abs.startsWith('javascript:') || abs.startsWith('mailto:')) continue;
      assetUrls.add(abs);
    }

    // determine output path for this page
    const u = new url.URL(curUrl);
    let outPath = path.join(out, u.hostname, u.pathname);
    if (outPath.endsWith(path.sep)) outPath = path.join(outPath, 'index');
    if (!path.extname(outPath)) outPath += '.html';
    await mkdirp(path.dirname(outPath));

    // rewrite links to point to local assets
    let newHtml = html.replace(/(href|src)=["']([^"']+)["']/g, (full, attr, link) => {
      const abs = toAbsolute(link, curUrl);
      if (!abs) return full;
      if (abs.startsWith('data:') || abs.startsWith('javascript:') || abs.startsWith('mailto:')) return full;
      try {
        const p = new url.URL(abs);
        let relPath = path.posix.join('assets', p.hostname, p.pathname);
        if (relPath.endsWith('/')) relPath = path.posix.join(relPath, 'index');
        return `${attr}="${relPath}"`;
      } catch {
        return full;
      }
    });

    fs.writeFileSync(outPath, newHtml, 'utf8');
    console.log(`Saved ${outPath}`);
  }

  // download assets
  console.log(`Downloading ${assetUrls.size} assets...`);
  const downloads = [];
  for (const a of assetUrls) {
    try {
      const destRel = normalizePathForFs(a);
      const dest = path.join(assetsDir, destRel);
      downloads.push(downloadFile(a, dest).then(ok => ({ url: a, dest, ok })));
    } catch (err) {
      console.warn('skip asset', a);
    }
  }
  const results = await Promise.all(downloads);
  const successes = results.filter(r => r.ok).length;
  console.log(`${successes}/${results.length} assets downloaded.`);

  await browser.close();
  console.log('Crawl terminé. Ouvre le dossier', out);
})();