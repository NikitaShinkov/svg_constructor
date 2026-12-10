// Builds the whole application into one html file: dist/svg-constructor.html.
//
//   node tools/build-single.mjs
//
// The file needs nothing next to it - no server, no Node, no folder of icons:
// opening it in a browser is running the application. A module script that
// loads another file is refused from file://, which is the only reason the
// application otherwise wants a server, so everything is put inside:
//
//   * the modules in js/ become one inline script, each wrapped in a function
//     of its own, in the order their imports ask for;
//   * css/styles.css becomes a <style>;
//   * every icon becomes a data: URL - the ones in the markup in place, the
//     ones the script sets through iconUrl() (js/app.js) by way of
//     window.SVGC_ICONS;
//   * Inter is embedded from assets/fonts instead of fetched from Google.
//
// The modules have to keep to plain named imports and exports
// (`import { a, b } from './x.js'`, `export function|const|let|class name`),
// which is all they use; the build stops with an error on anything else
// rather than writing a file that would fail in the browser.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const base64 = (p) => fs.readFileSync(path.join(root, p)).toString('base64');

function fail(message) {
    console.error(`build-single: ${message}`);
    process.exit(1);
}

// ---- the modules -------------------------------------------------------------

const IMPORT = /import\s*\{([^}]*)\}\s*from\s*'\.\/([\w.-]+\.js)'\s*;?/g;
const EXPORT = /^export\s+(?:async\s+)?(?:function\s*\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm;

const varName = (file) => `__m_${file.replace(/\.js$/, '').replace(/\W/g, '_')}`;
const names = (list) => list.split(',').map((s) => s.trim()).filter(Boolean);

const modules = new Map();
function load(file) {
    if (modules.has(file)) return;
    const source = read(`js/${file}`);
    const imports = [...source.matchAll(IMPORT)].map((m) => ({ names: names(m[1]), from: m[2] }));
    for (const im of imports) {
        const odd = im.names.find((n) => !/^[A-Za-z_$][\w$]*$/.test(n));
        if (odd) fail(`${file}: "${odd}" - only plain named imports can be bundled`);
    }
    const body = source.replace(IMPORT, '');
    if (/^\s*import\b|\bimport\s*\(|\bimport\.meta\b/m.test(body)) fail(`${file}: an import the build does not understand`);
    const exports = [...body.matchAll(EXPORT)].map((m) => m[1]);
    if (/^export\b/m.test(body.replace(EXPORT, ''))) fail(`${file}: an export the build does not understand`);
    modules.set(file, { imports, exports, body: body.replace(/^export\s+/gm, ''), done: false });
    imports.forEach((im) => load(im.from));
}
load('app.js');

// Each module after everything it imports.
const ordered = [];
const visiting = new Set();
function visit(file) {
    const m = modules.get(file);
    if (m.done) return;
    if (visiting.has(file)) fail(`an import cycle through ${file}`);
    visiting.add(file);
    m.imports.forEach((im) => visit(im.from));
    visiting.delete(file);
    m.done = true;
    ordered.push(file);
}
visit('app.js');

const bundle = ordered.map((file) => {
    const m = modules.get(file);
    const head = m.imports
        .map((im) => {
            const from = modules.get(im.from);
            const missing = im.names.find((n) => !from.exports.includes(n));
            if (missing) fail(`${file} imports ${missing}, which ${im.from} does not export`);
            return `const { ${im.names.join(', ')} } = ${varName(im.from)};`;
        })
        .join('\n');
    const tail = m.exports.length ? `\nreturn { ${m.exports.join(', ')} };` : '';
    return `// ---- js/${file}\nconst ${varName(file)} = (() => {\n${head}\n${m.body}${tail}\n})();\n`;
}).join('\n');

// ---- the icons and the font --------------------------------------------------

const iconDir = 'assets/icons';
const icons = Object.fromEntries(fs.readdirSync(path.join(root, iconDir))
    .filter((f) => f.endsWith('.svg'))
    .map((f) => [f, `data:image/svg+xml;base64,${base64(`${iconDir}/${f}`)}`]));

// The two subsets Google serves for the one weight the application uses.
const fontFace = [
    ['inter-cyrillic.woff2', 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116'],
    ['inter-latin.woff2', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD'],
].map(([file, range]) => `@font-face {
    font-family: 'Inter';
    font-style: normal;
    font-weight: 400;
    font-display: swap;
    src: url(data:font/woff2;base64,${base64(`assets/fonts/${file}`)}) format('woff2');
    unicode-range: ${range};
}`).join('\n');

// ---- the page ----------------------------------------------------------------

let html = read('index.html');
// Every change is made once and checked, so that a change to index.html the
// build does not know about stops it rather than slipping through.
function swap(pattern, replacement, what) {
    const before = html;
    html = html.replace(pattern, () => replacement);
    if (html === before) fail(`index.html: ${what} not found`);
}

swap(/<link rel="preconnect" href="https:\/\/fonts\.googleapis\.com">\s*/, '', 'the Google Fonts preconnect');
swap(/<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin>\s*/, '', 'the Google Fonts preconnect');
swap(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^"]*">/, `<style>\n${fontFace}\n</style>`, 'the Google Fonts link');
const css = read('css/styles.css');
if (/url\(\s*['"]?(?!data:)/.test(css)) fail('css/styles.css refers to a file, which the build does not inline');
swap('<link rel="stylesheet" href="css/styles.css">', `<style>\n${css}\n</style>`, 'the stylesheet link');

html = html.replace(/assets\/icons\/([\w.-]+\.svg)/g, (whole, name) => {
    if (!icons[name]) fail(`index.html: ${whole} does not exist`);
    return icons[name];
});

const script = `window.SVGC_ICONS = ${JSON.stringify(icons)};\n\n${bundle}`;
if (/<\/?script/i.test(script)) fail('the script holds "<script" or "</script", which would end it early');
swap('<script type="module" src="js/app.js"></script>', `<script type="module">\n${script}</script>`, 'the module script');

for (const left of ['assets/', 'js/', 'fonts.googleapis', 'css/styles.css']) {
    if (html.includes(`"${left}`) || html.includes(`'${left}`) || html.includes(`(${left}`) || html.includes(`https://${left}`)) {
        fail(`the page still refers to ${left}`);
    }
}

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const out = path.join(root, 'dist', 'svg-constructor.html');
fs.writeFileSync(out, html);
console.log(`${path.relative(root, out)}: ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB, modules ${ordered.join(' -> ')}`);
