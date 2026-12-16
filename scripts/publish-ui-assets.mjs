/*
 * Publishes the @readysetcloud/ui hosted assets to the assets bucket so any
 * surface can consume the brand with a <link>/<script> tag (same model as
 * Amplify's hosted UI assets):
 *
 *   https://<assets-host>/ui/<version>/styles/index.css
 *   https://<assets-host>/ui/<version>/auth.global.js   (window.rscAuth)
 *   https://<assets-host>/ui/<version>/nav.global.js    (window.rscNav)
 *   https://<assets-host>/ui/<version>/assets/favicon.svg
 *   https://<assets-host>/ui/latest/...                 (short cache)
 *
 * Versioned paths are immutable (1y cache); latest/ is a 5-minute pointer.
 * Public read comes from the PublicReadUiAssets bucket policy statement.
 *
 * Usage: node scripts/publish-ui-assets.mjs --bucket <name>
 *        node scripts/publish-ui-assets.mjs --out <dir>   (write locally, upload nothing)
 * Run `npm run build` in ui/ first (dist/browser must exist).
 */

import { mkdir, readFile, readdir, writeFile } from 'fs/promises';
import { dirname, extname, join } from 'path';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml'
};

const args = process.argv.slice(2);
const option = (name) => {
  const value = args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  return value?.startsWith('--') ? undefined : value;
};
const bucket = option('--bucket');
const outDir = option('--out');
if (!bucket === !outDir) {
  console.error('Usage: node scripts/publish-ui-assets.mjs --bucket <name> | --out <dir>');
  process.exit(1);
}

const { version } = JSON.parse(await readFile('ui/package.json', 'utf8'));

const uploads = [];
for (const [dir, prefix] of [
  ['ui/styles', 'styles'],
  ['ui/assets', 'assets'],
  ['ui/dist/browser', '']
]) {
  for (const file of await readdir(dir)) {
    const ext = extname(file);
    if (!CONTENT_TYPES[ext]) continue;
    uploads.push({ path: join(dir, file), key: prefix ? `${prefix}/${file}` : file, ext });
  }
}

if (!uploads.some((u) => u.key === 'auth.global.js')) {
  console.error('ui/dist/browser is missing — run `npm run build` in ui/ first.');
  process.exit(1);
}

/**
 * Inline the SVGs a stylesheet refers to. Browsers fetch mask images with CORS,
 * which the assets bucket doesn't answer, so a page on another origin would get
 * an empty brand mark even with the file uploaded next to the stylesheet.
 */
async function inlineSvgs(css) {
  const inlined = new Map();
  for (const [, name] of css.matchAll(/url\('\.\.\/assets\/([\w-]+\.svg)'\)/g)) {
    if (inlined.has(name)) continue;
    const svg = (await readFile(join('ui/assets', name), 'utf8')).trim();
    inlined.set(name, `url("data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, '%27')}")`);
  }
  let result = css;
  for (const [name, dataUrl] of inlined) result = result.replaceAll(`url('../assets/${name}')`, dataUrl);
  if (/url\(\s*['"]?\.\.\//.test(result)) {
    throw new Error('A stylesheet still refers to a file outside styles/; hosted pages could not load it.');
  }
  return result;
}

const bodies = new Map();
for (const { path, key, ext } of uploads) {
  bodies.set(key, ext === '.css' ? await inlineSvgs(await readFile(path, 'utf8')) : await readFile(path));
}

if (outDir) {
  for (const [key, body] of bodies) {
    const file = join(outDir, key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  console.log(`Wrote ${bodies.size} @readysetcloud/ui ${version} hosted assets to ${outDir}.`);
  process.exit(0);
}

const s3 = new S3Client();
for (const { key, ext } of uploads) {
  for (const [root, cacheControl] of [
    [`ui/${version}`, 'public, max-age=31536000, immutable'],
    ['ui/latest', 'public, max-age=300']
  ]) {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `${root}/${key}`,
        Body: bodies.get(key),
        ContentType: CONTENT_TYPES[ext],
        CacheControl: cacheControl
      })
    );
    console.log(`uploaded s3://${bucket}/${root}/${key}`);
  }
}

console.log(`\nPublished @readysetcloud/ui ${version} hosted assets to ${bucket}.`);
