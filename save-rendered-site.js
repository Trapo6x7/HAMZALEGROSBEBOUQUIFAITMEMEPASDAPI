/**
 * Usage:
 *   node save-rendered-site.js https://example.com output-folder
 *
 * Ce script:
 * - charge la page avec Puppeteer (headless Chromium),
 * - attend "networkidle2" (réseau calme),
 * - sauvegarde le HTML rendu dans output-folder/index.html,
 * - extrait les URLs d'assets (href/src) et les télécharge dans output-folder/assets/,
 * - réécrit les chemins dans le HTML pour pointer sur assets/.
 *
 * Remarques:
 * - Nécessite Node.js (>=14) et npm.
 * - Installer puppeteer: npm install puppeteer node-fetch@2 mkdirp
 */
const fs = require('fs');
const path = require('path');
const url = require('url');
const fetch = require('node-fetch'); // node-fetch v2
const puppeteer = require('puppeteer');
const { mkdirp } = require('mkdirp');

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

function toAbsolute(u, base) {
  if (!u) return null;
  try {
    return new url.URL(u, base).toString();
  } catch {
    return null;
  }
}

(async () => {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.error('Usage: node save-rendered-site.js <URL> <output-folder>');
    process.exit(1);
  }
  const target = args[0];
  const out = args[1];

  await mkdirp(out);
  const assetsDir = path.join(out, 'assets');
  await mkdirp(assetsDir);

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(60000);

  console.log(`Loading ${target} ...`);
  await page.goto(target, { waitUntil: 'networkidle2' });

  // Optionnel: attendre un sélecteur particulier si nécessaire
  // await page.waitForSelector('#app', { timeout: 10000 });

  const html = await page.content();

  // Extraire les URLs d'assets depuis HTML rendu
  const assetUrls = new Set();
  const urlRegex = /(href|src)=["']([^"']+)["']/g;
  let m;
  while ((m = urlRegex.exec(html))) {
    const attr = m[1];
    const link = m[2];
    if (!link) continue;
    const abs = toAbsolute(link, target);
    if (!abs) continue;
    // filtrer les data: et javascript: et mailto:
    if (abs.startsWith('data:') || abs.startsWith('javascript:') || abs.startsWith('mailto:')) continue;
    // inclure fonts, images, css, js
    assetUrls.add(abs);
  }

  console.log(`Found ${assetUrls.size} assets to download (may include external).`);

  // Télécharger chaque asset dans assetsDir, en conservant un chemin relatif
  const downloads = [];
  for (const a of assetUrls) {
    try {
      const parsed = new url.URL(a);
      // crée un chemin relatif à partir de hostname + pathname
      let filePath = path.join(parsed.hostname, parsed.pathname);
      // si pathname se termine par '/', ajouter index
      if (filePath.endsWith(path.sep)) filePath = path.join(filePath, 'index');
      const dest = path.join(assetsDir, filePath);
      downloads.push(downloadFile(a, dest).then(ok => ({ url: a, dest, ok })));
    } catch (err) {
      console.warn('Skipping invalid URL', a);
    }
  }
  const results = await Promise.all(downloads);
  const successes = results.filter(r => r.ok).length;
  console.log(`${successes}/${results.length} assets downloaded.`);

  // Réécrire les chemins dans le HTML pour pointer vers ./assets/<hostname>/<path>
  let newHtml = html.replace(/(href|src)=["']([^"']+)["']/g, (full, attr, link) => {
    const abs = toAbsolute(link, target);
    if (!abs) return full;
    if (abs.startsWith('data:') || abs.startsWith('javascript:') || abs.startsWith('mailto:')) return full;
    try {
      const p = new url.URL(abs);
      let relPath = path.join('assets', p.hostname, p.pathname);
      if (relPath.endsWith(path.sep)) relPath = path.join(relPath, 'index');
      // normaliser pour HTML (slash)
      relPath = relPath.split(path.sep).join('/');
      return `${attr}="${relPath}"`;
    } catch {
      return full;
    }
  });

  // Sauvegarder le HTML
  const outHtmlPath = path.join(out, 'index.html');
  fs.writeFileSync(outHtmlPath, newHtml, 'utf8');
  console.log(`Saved rendered page to ${outHtmlPath}`);

  await browser.close();
  console.log('Done.');
})();