const fs = require('node:fs');
const path = require('node:path');
const assets = {
  'ocr.min.js':'tesseract.js/dist/tesseract.min.js',
  'ocr-worker.js':'tesseract.js/dist/worker.min.js',
  'ocr-core.js':'tesseract.js-core/tesseract-core-lstm.wasm.js',
  'ocr-core.wasm':'tesseract.js-core/tesseract-core-lstm.wasm',
  'ocr-license.txt':'tesseract.js-core/LICENSE',
  'ocr-js-license.txt':'tesseract.js/LICENSE.md',
  'ocr-notices.txt':'tesseract.js/dist/tesseract.min.js.LICENSE.txt',
  'worker-notices.txt':'tesseract.js/dist/worker.min.js.LICENSE.txt',
  'eng.traineddata.gz':'@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  'tam.traineddata.gz':'@tesseract.js-data/tam/4.0.0_best_int/tam.traineddata.gz',
  'bricolage.woff2': '@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2',
  'instrument.woff2': '@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2',
  'mono.woff2': '@fontsource/dm-mono/files/dm-mono-latin-400-normal.woff2',
  'mono-medium.woff2': '@fontsource/dm-mono/files/dm-mono-latin-500-normal.woff2',
  'bricolage-license.txt': '@fontsource-variable/bricolage-grotesque/LICENSE',
  'instrument-license.txt': '@fontsource-variable/instrument-sans/LICENSE',
  'mono-license.txt': '@fontsource/dm-mono/LICENSE'
};
const publicFiles = [
  'fonts.css', ...Object.keys(assets),
  'index.html', 'admin.html', 'index.js', 'admin.js', 'offline.html', 'privacy.html', 'terms.html',
  'manifest.webmanifest', 'sw.js', 'images/icon-192.png', 'images/icon-512.png',
  'images/hero.jpg', 'images/orders.jpg', 'images/empty.jpg', 'images/upgrade.jpg'
];

function checkPublicContent(content, env = process.env) {
  const keys = ['DATABASE_URL','NETLIFY_DB_URL','MIGRATION_DATABASE_URL','JWT_SECRET','ADMIN_SETUP_TOKEN',
    'ENCRYPTION_KEY','GEMINI_API_KEY','EMAIL_API_KEY','MSG91_AUTH_KEY'];
  const knownSecret = keys.some(key => env[key]?.length >= 12 && content.includes(env[key]));
  if (knownSecret || /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|postgres(?:ql)?:\/\/[^\s/]+:[^\s/]+@|AIza[\w-]{35}|xkeysib-[a-f0-9]{32}/.test(content)) {
    throw Error('Possible secret in public assets. Build stopped.');
  }
}

function copyStaticSync(src, dest, isImmutable) {
  if (isImmutable && fs.existsSync(dest)) {
    const srcStat = fs.statSync(src);
    const destStat = fs.statSync(dest);
    if (srcStat.size === destStat.size && destStat.mtimeMs >= srcStat.mtimeMs) {
      return;
    }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.copyFileSync(src, dest);
      return;
    } catch (err) {
      if ((err.code === 'EBUSY' || err.code === 'EPERM') && attempt < 3) {
        const until = Date.now() + 40 * (attempt + 1);
        while (Date.now() < until) { /* brief sync backoff for parallel workers */ }
        continue;
      }
      throw err;
    }
  }
}

function build(root = path.resolve(__dirname, '..')) {
  const out = path.join(root, 'dist');
  // The build owns dist. Clear cached output, then regenerate only the allowlisted
  // public files below so stale Netlify cache artifacts cannot break or leak into deploys.
  if (fs.existsSync(out) && fs.lstatSync(out).isSymbolicLink()) throw Error('Invalid output directory');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(path.join(out, 'images'), { recursive: true });
  for (const file of publicFiles) {
    if (assets[file] || ['index.js','admin.js'].includes(file)) continue;
    checkPublicContent(fs.readFileSync(path.join(root,file),'utf8'));
  }
  for (const file of publicFiles) {
    if (['index.js','admin.js'].includes(file)) continue;
    if (!['index.html','admin.html'].includes(file)) {
      const source = assets[file] ? path.join('node_modules', assets[file]) : file;
      copyStaticSync(path.join(root,source), path.join(out,file), Boolean(assets[file]));
      continue;
    }
    const scriptName = file.replace('.html','.js');
    const html = fs.readFileSync(path.join(root,file),'utf8');
    const script = html.match(/<script>([\s\S]*?)<\/script>/);
    if (!script) throw Error('Missing application script');
    new (require('node:vm').Script)(script[1]);
    fs.writeFileSync(path.join(out,scriptName),script[1]);
    fs.writeFileSync(path.join(out,file),html.replace(script[0],'<script src="/'+scriptName+'" defer></script>'));
  }
  for (const name of fs.readdirSync(out, { recursive: true })) {
    const relative = name.split(path.sep).join('/');
    const entry = fs.lstatSync(path.join(out, name));
    if (relative === 'images' ? !entry.isDirectory() : !entry.isFile() || !publicFiles.includes(relative)) {
      throw Error('Unexpected generated build output: ' + relative);
    }
  }
  console.log('Published ' + publicFiles.length + ' static files to dist');
}
function checkTarget(env) {
  if (env.NETLIFY !== 'true') return;
  const branch = { staging: 'staging', production: 'main' }[env.SHOPDM_ENV];
  if (!branch || env.CONTEXT !== 'production' || env.BRANCH !== branch) {
    throw Error('Use separate staging and production sites with matching branch and SHOPDM_ENV. Previews disabled.');
  }
}
if (require.main === module) {
  checkTarget(process.env);
  build();
}

module.exports = { build, publicFiles, checkTarget, checkPublicContent };
