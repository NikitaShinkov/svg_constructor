// Checks the single-file build (tools/build-single.mjs): opens
// dist/svg-constructor.html straight from the disk, as someone it was sent to
// would, with the network switched off, and makes sure it is the application -
// it starts, reads a drawing, shows every icon and its font, and can save.
//
//   node tools/build-single.mjs
//   node test/single.mjs [chromePort]

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cdpPort = Number(process.argv[2]) || 9334;
const page = path.join(root, 'dist', 'svg-constructor.html');
if (!fs.existsSync(page)) { console.error('No dist/svg-constructor.html - run node tools/build-single.mjs first.'); process.exit(1); }

const CHROME = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));
if (!CHROME) { console.error('No Chrome or Edge found.'); process.exit(1); }

const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--window-size=1920,1000',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${path.join(root, '.chrome-e2e', 'single')}`,
    'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Session {
    constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
    static async open(url) {
        const ws = new WebSocket(url);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
        const s = new Session(ws);
        ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(ev.data);
            const p = s.pending.get(msg.id);
            if (!p) return;
            s.pending.delete(msg.id);
            msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
        });
        return s;
    }
    send(method, params) {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params: params || {} }));
        return new Promise((res, rej) => this.pending.set(id, { res, rej }));
    }
    async evaluate(expression) {
        const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception || {}).description);
        return r.result.value;
    }
}

async function waitUntil(session, expression, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await session.evaluate(expression)) return true;
        await sleep(100);
    }
    return false;
}

let failures = 0;
async function step(name, expression, expected) {
    const got = await session.evaluate(expression);
    const ok = JSON.stringify(got) === JSON.stringify(expected);
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok) console.log(`        got:      ${JSON.stringify(got)}\n        expected: ${JSON.stringify(expected)}`);
}

let session;
try {
    for (let i = 0; ; i++) {
        try { if ((await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok) break; } catch { /* not up yet */ }
        if (i > 60) throw new Error('Chrome DevTools endpoint did not come up.');
        await sleep(250);
    }
    const target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json();
    session = await Session.open(target.webSocketDebuggerUrl);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('DOM.enable');
    await session.send('Network.enable');
    // Whoever opens the file may well be offline: nothing it needs may come
    // from anywhere but the file itself.
    await session.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

    const errors = [];
    const outside = [];
    session.ws.addEventListener('message', (ev) => {
        const m = JSON.parse(ev.data);
        if (m.method === 'Runtime.exceptionThrown') {
            errors.push(m.params.exceptionDetails.text + ' ' + ((m.params.exceptionDetails.exception || {}).description || ''));
        }
        if (m.method === 'Network.requestWillBeSent' && !/^(data|file|blob):/.test(m.params.request.url)) {
            outside.push(m.params.request.url);
        }
    });

    await session.send('Page.navigate', { url: pathToFileURL(page).href });
    const ready = await waitUntil(session, `document.body.dataset.ready === 'true'`);
    await step('the page opened from the disk starts the application', `${ready}`, true);

    const doc = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file_input' });
    await session.send('DOM.setFileInputFiles', { nodeId, files: [path.join(root, 'test', 'fixtures', 'elements_ai_draft.svg')] });
    await waitUntil(session, `document.body.dataset.loaded === 'true'`);
    await sleep(300);
    await step('a drawing loads: subjects, elements and the preview', `({
        subjects: document.querySelectorAll('#sub_list .sub_block').length,
        elements: document.querySelectorAll('#el_list .sub_block').length,
        preview: !!document.querySelector('#preview_svg svg #layer_s0'),
    })`, { subjects: 2, elements: 5, preview: true });

    // The icons the script sets come from the table, not from a folder.
    await session.evaluate(`document.getElementById('sort_button').click()`);
    await session.evaluate(`document.getElementById('object_type_static').click()`);
    await sleep(200);
    await session.evaluate(`document.getElementById('align_side').click()`);
    await sleep(300);
    await step('every icon is drawn, the ones the script sets included', `(() => {
        const imgs = [...document.querySelectorAll('img')];
        const broken = imgs.filter(i => !(i.complete && i.naturalWidth > 0)).map(i => i.src.slice(0, 40));
        return {
            broken,
            sort: document.querySelector('#sort_button img').src.startsWith('data:image/svg+xml'),
            align: document.querySelector('#align_side img').src.startsWith('data:image/svg+xml'),
        };
    })()`, { broken: [], sort: true, align: true });

    await step('Inter is the font, in Latin and in Cyrillic', `document.fonts.ready.then(() => ({
        latin: document.fonts.check('12px Inter', 'Abc'),
        cyrillic: document.fonts.check('12px Inter', 'Субъекты'),
        loaded: [...document.fonts].filter(f => f.family.replace(/"/g, '') === 'Inter' && f.status === 'loaded').length,
    }))`, { latin: true, cyrillic: true, loaded: 2 });

    await step('the file can be saved next to its source', `typeof window.showSaveFilePicker === 'function' && window.isSecureContext`, true);
    await step('the favicon is carried in the file', `document.querySelector('link[rel=icon]').href.startsWith('data:image/svg+xml')`, true);

    await step('nothing is asked of the network', `${JSON.stringify(outside)}`, []);
    await step('no page errors', `${JSON.stringify(errors)}`, []);
} catch (err) {
    failures++;
    console.error(err);
} finally {
    chrome.kill();
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll single-file checks passed.');
process.exit(failures ? 1 : 0);
