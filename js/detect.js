// Reads an SVG exported from a vector editor and works out, for every subject,
// which element is the fill (silhouette) and which is the internal-line art.
//
// Verified against the fixtures in src_doc/files:
//   * Illustrator - subjects are <g> groups whose id encodes the index
//     (_x30_ = "0", _x31_5 = "15", s_x5F_10 = "s_10"); paint comes from an
//     internal <style> block, fill role has a real fill, lines have fill:none.
//   * Figma - no groups and no ids at all: a background <rect> followed by
//     alternating fill/stroke <path> pairs; the root carries fill="none",
//     so the line paths simply omit the fill attribute.

import {
    parsePath, normalizePath, applyMatrix, parseTransform, matMul,
    IDENTITY, isIdentity, pathBBox, shapeToPathData, writePath, num,
} from './geometry.js';
import { flattenTspans } from './template.js';

const SHAPE_TAGS = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const SKIP_TAGS = new Set([
    'defs', 'clippath', 'mask', 'filter', 'marker', 'symbol', 'pattern',
    'lineargradient', 'radialgradient', 'style', 'title', 'desc', 'metadata',
    'script', 'foreignobject', 'text', 'tspan', 'image',
]);

const FILL_WORDS = ['fill', 'заливка', 'залив', 'фон', 'background', 'силуэт', 'silhouette', 'плашка'];
const STROKE_WORDS = ['stroke_in', 'st_in', 'stroke', 'обводка', 'обвод', 'линии', 'линия', 'lines', 'внутр', 'inner'];
const WEAK_STROKE_WORDS = ['str', 'line', 'outline', 'контур'];

/**
 * Illustrator escapes any id character that is not XML-name-safe as _xHH_.
 * Ids that begin with a digit get the first character escaped, so a layer
 * literally named "15" is exported as id="_x31_5".
 */
export function decodeIllustratorId(id) {
    if (!id) return '';
    return id.replace(/_x([0-9A-Fa-f]{2,4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Pulls a subject index out of a layer name such as "0", "s1", "s_10", "subject 3". */
export function indexFromName(rawName) {
    const name = decodeIllustratorId(rawName).trim().toLowerCase();
    if (!name) return null;
    let m = name.match(/^s[_\-\s]?(\d{1,3})$/);
    if (m) return parseInt(m[1], 10);
    m = name.match(/^(\d{1,3})$/);
    if (m) return parseInt(m[1], 10);
    m = name.match(/^(?:layer[_\-\s]?)?s(?:ubject)?[_\-\s]?(\d{1,3})$/);
    if (m) return parseInt(m[1], 10);
    m = name.match(/^(?:субъект|суб)[_\-\s]?(\d{1,3})$/);
    if (m) return parseInt(m[1], 10);
    return null;
}

function normalizeName(s) {
    return decodeIllustratorId(s || '').toLowerCase().replace(/[\s\-.]+/g, '_');
}

function nameSignal(names) {
    const joined = names.map(normalizeName).join(' ');
    if (!joined.trim()) return null;
    for (const w of STROKE_WORDS) if (joined.includes(w)) return 1;
    for (const w of FILL_WORDS) if (joined.includes(w)) return -1;
    for (const w of WEAK_STROKE_WORDS) if (joined.includes(w)) return 0.4;
    return null;
}

/**
 * Mounts the parsed SVG inside a shadow root so that an Illustrator <style>
 * block (.st0 { fill: ... }) resolves through real CSS without its class names
 * leaking into the application's own stylesheet.
 */
function withComputedStyles(svgEl, fn, inherited) {
    const host = document.createElement('div');
    host.setAttribute('style',
        'position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;visibility:hidden;pointer-events:none;'
        + (inherited || ''));
    const root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    const clone = svgEl.cloneNode(true);
    root.appendChild(clone);
    document.body.appendChild(host);
    try {
        return fn(clone);
    } finally {
        host.remove();
    }
}

// Every element whose paint is wanted is tagged with this before the document
// is mounted, so its computed style can be looked up in the copy by number
// rather than by walking the copy in step with the original.
const MARK = 'data-svgc-i';

/**
 * Collects the shapes (which the subjects are made of, and whatever is left
 * becomes an element) and, separately, the text, which is never part of a
 * subject and always becomes an element.
 */
function collectDrawables(svgEl) {
    const out = [];
    const texts = [];
    let order = 0;
    let marks = 0;

    const walk = (node, ctm, ancestorNames, hidden) => {
        for (const el of Array.from(node.children)) {
            const tag = el.tagName.toLowerCase();
            if (SKIP_TAGS.has(tag) && tag !== 'text') continue;

            const local = parseTransform(el.getAttribute('transform'));
            const nextCtm = isIdentity(local) ? ctm : matMul(ctm, local);

            const styleAttr = el.getAttribute('style') || '';
            const isHidden = hidden
                || el.getAttribute('display') === 'none'
                || /display\s*:\s*none/.test(styleAttr)
                || el.getAttribute('visibility') === 'hidden'
                || parseFloat(el.getAttribute('opacity')) === 0;

            if (tag === 'text') {
                if (isHidden || !el.textContent.trim()) continue;
                el.setAttribute(MARK, String(marks));
                texts.push({ el, ctm: nextCtm, mark: String(marks++) });
                continue;
            }

            const names = [
                el.getAttribute('id'), el.getAttribute('inkscape:label'),
                el.getAttribute('data-name'), el.getAttribute('class'),
            ].filter(Boolean);

            if (tag === 'g' || tag === 'a' || tag === 'svg') {
                walk(el, nextCtm, ancestorNames.concat(names), isHidden);
                continue;
            }
            if (!SHAPE_TAGS.has(tag) || isHidden) continue;

            const d = shapeToPathData(el);
            if (!d) continue;
            let path = normalizePath(parsePath(d));
            const identity = isIdentity(nextCtm);
            if (!identity) path = applyMatrix(path, nextCtm);
            const bbox = pathBBox(path);
            if (!bbox || (bbox.w < 1e-6 && bbox.h < 1e-6)) continue;

            el.setAttribute(MARK, String(marks));
            out.push({
                el, tag, names, ancestorNames, bbox, path, identity,
                mark: String(marks++),
                docIndex: order++,
                // Keep the author's own d string when nothing had to be baked in,
                // so Illustrator output survives byte-for-byte into the result.
                d: identity && tag === 'path' ? d.trim() : writePath(path),
                parent: el.parentElement,
            });
        }
    };

    walk(svgEl, IDENTITY, [], false);
    return { drawables: out, texts };
}

// Inherited by the mounted copy from its host, so that anything the file does
// not set for itself reads back as one of these - which is how a colour the
// file asked for is told apart from the browser's own default.
const UNSET = { fill: 'rgb(1, 2, 3)', stroke: 'rgb(3, 2, 1)', strokeWidth: 0.0123, fontSize: 7.0123 };
const near = (a, b) => Math.abs(a - b) < 1e-3;

/**
 * Reads resolved paint for every marked element through getComputedStyle.
 * `fill`, `stroke` and `strokeWidth` are what a browser would draw with, the
 * defaults included; `given` says which of them the file itself set.
 *
 * @returns {Map<string, object>} by mark
 */
function resolvePaint(svgEl) {
    const paints = new Map();
    withComputedStyles(svgEl, (clone) => {
        for (const el of clone.querySelectorAll(`[${MARK}]`)) {
            const cs = getComputedStyle(el);
            const fill = (cs.fill || '').trim().toLowerCase();
            const stroke = (cs.stroke || '').trim().toLowerCase();
            const strokeWidth = parseFloat(cs.strokeWidth);
            const fontSize = parseFloat(cs.fontSize);
            const given = {
                fill: fill !== UNSET.fill,
                stroke: stroke !== UNSET.stroke,
                strokeWidth: Number.isFinite(strokeWidth) && !near(strokeWidth, UNSET.strokeWidth),
                fontSize: Number.isFinite(fontSize) && !near(fontSize, UNSET.fontSize),
            };
            paints.set(el.getAttribute(MARK), {
                // SVG's own defaults where the file says nothing: black fill,
                // no stroke, 1px.
                fill: given.fill ? fill : 'rgb(0, 0, 0)',
                stroke: given.stroke ? stroke : 'none',
                strokeWidth: given.strokeWidth ? strokeWidth : 1,
                fontSize: given.fontSize ? fontSize : 16,
                textAnchor: cs.textAnchor,
                dash: (cs.strokeDasharray || 'none').trim().toLowerCase(),
                given,
            });
        }
    }, `fill:${UNSET.fill};stroke:${UNSET.stroke};stroke-width:${UNSET.strokeWidth}px;font-size:${UNSET.fontSize}px`);
    return paints;
}

const isNone = (v) => !v || v === 'none' || v === 'transparent' || v === 'rgba(0, 0, 0, 0)';

/** Rejects Figma's full-bleed artboard <rect>, which is never part of the artwork. */
function isArtboardBackground(dr, rootBox) {
    if (dr.tag !== 'rect') return false;
    if (!rootBox || !rootBox.w || !rootBox.h) return false;
    if (!isNone(dr.paint && dr.paint.stroke)) return false;
    const covers = dr.bbox.w >= rootBox.w * 0.98 && dr.bbox.h >= rootBox.h * 0.98;
    return covers && dr.docIndex === 0;
}

function scoreRole(dr, siblings, subjectSize) {
    const signals = [];
    const add = (w, s, why) => { if (s !== null && s !== undefined) signals.push({ w, s, why }); };

    add(6.0, nameSignal(dr.names), 'name');
    add(3.0, nameSignal(dr.ancestorNames), 'ancestor name');

    const p = dr.paint;
    if (p) {
        const hasFill = !isNone(p.fill);
        const hasStroke = !isNone(p.stroke);
        if (hasFill && !hasStroke) add(4.0, -1, 'filled, no stroke');
        else if (!hasFill && hasStroke) add(4.0, 1, 'stroked, fill:none');
        else if (hasFill && hasStroke) add(4.0, -0.3, 'filled and stroked');
    }

    // Containment: the silhouette encloses the detail lines.
    const others = siblings.filter((o) => o !== dr);
    if (others.length) {
        const contains = (a, b) =>
            a.x <= b.x + 0.5 && a.y <= b.y + 0.5 &&
            a.x + a.w >= b.x + b.w - 0.5 && a.y + a.h >= b.y + b.h - 0.5;
        const area = (b) => b.w * b.h;
        if (others.every((o) => contains(dr.bbox, o.bbox)) && others.some((o) => area(o.bbox) < area(dr.bbox))) {
            add(5.0, -1, 'encloses the other shapes');
        } else if (others.some((o) => contains(o.bbox, dr.bbox) && area(dr.bbox) < area(o.bbox))) {
            add(5.0, 1, 'sits inside another shape');
        }
    }

    // Open subpaths and many of them mean line art.
    const nSub = dr.path.filter((s) => s.c === 'M').length;
    const nClose = dr.path.filter((s) => s.c === 'Z').length;
    const openFrac = nSub ? 1 - nClose / nSub : 0;
    add(3.0, clamp(0.6 * (2 * openFrac - 1) + 0.4 * Math.tanh((nSub - 1) / 3)), 'subpath shape');

    // Ink density separates a solid silhouette from outlined ribbons (Figma).
    if (p && !isNone(p.fill) && subjectSize > 0) {
        const density = Math.abs(polyArea(dr.path)) / Math.max(1e-6, dr.bbox.w * dr.bbox.h);
        add(2.5, density >= 0.35 ? -1 : density <= 0.15 ? 1 : 1 - 2 * ((density - 0.15) / 0.2), 'ink density');
    }

    if (siblings.length > 1) {
        const rank = siblings.indexOf(dr);
        add(1.5, (2 * rank) / (siblings.length - 1) - 1, 'paint order');
    }

    const wsum = signals.reduce((a, s) => a + s.w, 0);
    const R = wsum ? signals.reduce((a, s) => a + s.w * s.s, 0) / wsum : 0;
    return { R, signals };
}

const clamp = (v) => Math.max(-1, Math.min(1, v));

function polyArea(path) {
    let area = 0, cx = 0, cy = 0, sx = 0, sy = 0;
    for (const s of path) {
        if (s.c === 'M') { sx = cx = s.x; sy = cy = s.y; continue; }
        if (s.c === 'Z') { area += cx * sy - sx * cy; cx = sx; cy = sy; continue; }
        area += cx * s.y - s.x * cy;
        cx = s.x; cy = s.y;
    }
    return area / 2;
}

/**
 * Groups drawables into subjects.
 * Strategy 1 - a <g> ancestor whose name decodes to an index (Illustrator).
 * Strategy 2 - one subject per <g> that holds drawables.
 * Strategy 3 - consecutive drawables paired by role (flat Figma output).
 */
function groupSubjects(drawables, svgEl) {
    const byNamedGroup = new Map();
    let namedCount = 0;
    for (const dr of drawables) {
        let node = dr.parent, idx = null;
        while (node && node !== svgEl && node.tagName) {
            const found = indexFromName(node.getAttribute('id') || node.getAttribute('inkscape:label') || '');
            if (found !== null) { idx = found; break; }
            node = node.parentElement;
        }
        if (idx !== null) {
            namedCount++;
            if (!byNamedGroup.has(idx)) byNamedGroup.set(idx, []);
            byNamedGroup.get(idx).push(dr);
        }
    }
    // Named subject groups are the artist saying which shapes are subjects, so
    // everything outside them is not - it becomes an element of its own rather
    // than being forced into a subject or thrown away.
    if (namedCount > 0) {
        const named = new Set([...byNamedGroup.values()].flat());
        return {
            strategy: 'names',
            groups: [...byNamedGroup.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]),
            rest: drawables.filter((dr) => !named.has(dr)),
        };
    }

    const byGroup = new Map();
    for (const dr of drawables) {
        let node = dr.parent, key = null;
        while (node && node !== svgEl && node.tagName) {
            if (node.tagName.toLowerCase() === 'g') key = node;
            node = node.parentElement;
        }
        if (key) {
            if (!byGroup.has(key)) byGroup.set(key, []);
            byGroup.get(key).push(dr);
        }
    }
    if (byGroup.size >= 1 && [...byGroup.values()].reduce((a, g) => a + g.length, 0) === drawables.length) {
        return { strategy: 'groups', groups: [...byGroup.values()], rest: [] };
    }

    // Flat document: walk in paint order and start a new subject on every fill.
    const groups = [];
    let current = null;
    for (const dr of drawables) {
        const looksLikeFill = dr.paint ? !isNone(dr.paint.fill) : true;
        if (looksLikeFill || !current) { current = [dr]; groups.push(current); }
        else current.push(dr);
    }
    return { strategy: 'flat', groups, rest: [] };
}

/** Parses an SVG document and returns the subjects it contains. */
export function detectSubjects(svgText) {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    if (doc.querySelector('parsererror')) throw new Error('Файл не является корректным SVG.');
    const svgEl = doc.documentElement;
    if (!svgEl || svgEl.tagName.toLowerCase() !== 'svg') throw new Error('В файле нет элемента <svg>.');

    const { drawables, texts } = collectDrawables(svgEl);
    if (!drawables.length) throw new Error('В файле не найдено ни одной фигуры.');

    const paints = resolvePaint(svgEl);
    for (const item of drawables.concat(texts)) item.paint = paints.get(item.mark) || null;

    const vb = (svgEl.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    const rootBox = vb.length === 4 && vb.every(Number.isFinite)
        ? { x: vb[0], y: vb[1], w: vb[2], h: vb[3] }
        : null;

    const artwork = drawables.filter((dr) => !isArtboardBackground(dr, rootBox));
    artwork.forEach((dr, i) => { dr.docIndex = i; });
    if (!artwork.length) throw new Error('В файле нет фигур, кроме фона.');

    const { strategy, groups, rest } = groupSubjects(artwork, svgEl);

    const subjects = groups.map((members) => {
        const boxes = members.map((m) => m.bbox);
        const size = Math.min(
            Math.max(...boxes.map((b) => b.x + b.w)) - Math.min(...boxes.map((b) => b.x)),
            Math.max(...boxes.map((b) => b.y + b.h)) - Math.min(...boxes.map((b) => b.y)),
        );
        const scored = members.map((m) => ({ ...m, ...scoreRole(m, members, size) }));

        let fills = scored.filter((m) => m.R < 0);
        let lines = scored.filter((m) => m.R >= 0);
        // Every subject needs a silhouette, and a lone shape is always the fill.
        if (!fills.length && scored.length) {
            const best = scored.reduce((a, b) => (a.R < b.R ? a : b));
            fills = [best];
            lines = scored.filter((m) => m !== best);
        }
        if (!lines.length && scored.length > 1) {
            const best = fills.reduce((a, b) => (a.R > b.R ? a : b));
            lines = [best];
            fills = fills.filter((m) => m !== best);
        }

        const confidence = Math.min(1, Math.min(...scored.map((m) => Math.abs(m.R))) / 0.6);
        // Subjects carry ready-to-insert markup: the builder drops it into the
        // defs unchanged, and the code fields show exactly what will be written.
        const asPath = (members) => {
            const d = members.map((m) => m.d).join('');
            return d ? `<path d="${d}"></path>` : '';
        };
        return {
            fill: asPath(fills),
            strokeIn: asPath(lines),
            fillBBox: fills.length ? unionOf(fills.map((m) => m.bbox)) : null,
            strokeBBox: lines.length ? unionOf(lines.map((m) => m.bbox)) : null,
            // A freshly read subject is clicked where it is drawn; the sidebar
            // moves these borders afterwards.
            clickArea: { top: 0, right: 0, bottom: 0, left: 0 },
            // Indicators start where Instruction.pdf 5.5 puts them.
            indicatorOffsets: {},
            confidence,
            members: scored,
        };
    }).filter((s) => s.fill || s.strokeIn);

    // Editors write the layer stack top-first, so a file with no usable names
    // arrives with the highest subject index first.
    if (strategy !== 'names' && subjects.length > 1) subjects.reverse();

    // Everything that is neither a subject's fill nor its lines, in the order
    // it is drawn: the shapes first, then the text, which has its own numbers.
    const elements = rest.map(shapeElement)
        .concat(texts.map(textElement))
        .filter((e) => e.markup);

    return { subjects, elements, strategy, rootBox };
}

// ---------------------------------------------------------------- elements

// What an element is drawn with when the file does not say. Everything here
// ends up in the element's own class: nothing about paint stays inline.
export const ELEMENT_STYLE = { fill: '#808080', stroke: '#808080', strokeWidth: 2 };
export const TEXT_STYLE = { fill: '#808080', fontSize: 32 };

// The attributes that say where a shape is. Anything else on it - its paint,
// its class, its id - is left behind: the paint goes into the element's class.
const GEOMETRY_ATTRS = {
    path: ['d'],
    rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
    circle: ['cx', 'cy', 'r'],
    ellipse: ['cx', 'cy', 'rx', 'ry'],
    line: ['x1', 'y1', 'x2', 'y2'],
    polyline: ['points'],
    polygon: ['points'],
};
const TEXT_ATTRS = ['x', 'y', 'dx', 'dy'];

const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => escapeText(s).replace(/"/g, '&quot;');

const attrsOf = (el, names) => names
    .filter((n) => el.hasAttribute(n))
    .map((n) => ` ${n}="${escapeAttr(el.getAttribute(n).trim())}"`)
    .join('');

/**
 * A computed colour as the class will hold it: `#RRGGBB`, `none`, or null for
 * a paint that cannot be carried over (a gradient of the source file, say).
 */
function cssColor(value) {
    const v = (value || '').trim().toLowerCase();
    if (!v || v === 'none' || v === 'transparent') return { color: 'none' };
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/.exec(v);
    if (!m) return null;
    const hex = [m[1], m[2], m[3]]
        .map((c) => Math.round(Number(c)).toString(16).padStart(2, '0'))
        .join('').toUpperCase();
    let alpha = m[4] === undefined ? 1 : parseFloat(m[4]) / (m[4].endsWith('%') ? 100 : 1);
    if (alpha <= 0) return { color: 'none' };
    alpha = Math.round(alpha * 100) / 100;
    return alpha < 1 ? { color: `#${hex}`, opacity: alpha } : { color: `#${hex}` };
}

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * The paint of one element: the defaults, with whatever the file set for
 * itself put in their place - except the colour. Every element is drawn in the
 * default grey, so what the source decides is only whether there is a fill or
 * a stroke at all, and how it is drawn: its opacity, width and dashes.
 */
function elementStyle(kind, paint) {
    const style = kind === 'text' ? { ...TEXT_STYLE } : { ...ELEMENT_STYLE };
    if (!paint) return style;
    const grey = kind === 'text' ? TEXT_STYLE.fill : ELEMENT_STYLE.fill;
    const take = (key, opacityKey) => {
        if (!paint.given[key]) return;
        const c = cssColor(paint[key]);
        if (!c) return;
        style[key] = c.color === 'none' ? 'none' : grey;
        if (c.opacity !== undefined) style[opacityKey] = c.opacity;
    };
    take('fill', 'fillOpacity');
    take('stroke', 'strokeOpacity');
    if (paint.given.strokeWidth && style.stroke && style.stroke !== 'none') {
        style.strokeWidth = round2(paint.strokeWidth);
    }
    // A dashed line stays dashed: its first dash and gap, which is all the
    // stroke settings hold.
    if (style.stroke && style.stroke !== 'none' && paint.dash && paint.dash !== 'none') {
        const parts = paint.dash.split(/[\s,]+/).map(parseFloat).filter((v) => Number.isFinite(v) && v >= 0);
        if (parts.length && parts.some((v) => v > 0)) {
            style.strokeDash = [round2(parts[0]), round2(parts.length > 1 ? parts[1] : parts[0])];
        }
    }
    if (kind === 'text') {
        if (paint.given.fontSize) style.fontSize = round2(paint.fontSize);
        if (paint.textAnchor === 'middle' || paint.textAnchor === 'end') style.textAnchor = paint.textAnchor;
        // A text with an outline and no width given keeps the browser's 1px,
        // which is what it was drawn with.
        if (style.stroke && style.stroke !== 'none' && style.strokeWidth === undefined) style.strokeWidth = 1;
    }
    return style;
}

/** A shape left over from the subjects, as an element of its own. */
function shapeElement(dr) {
    // A transform from the shape or any group above it is baked into a path,
    // as the subjects' own geometry is; an untransformed shape keeps its tag.
    const markup = dr.identity
        ? `<${dr.tag}${attrsOf(dr.el, GEOMETRY_ATTRS[dr.tag])}></${dr.tag}>`
        : `<path d="${dr.d}"></path>`;
    return makeElement('shape', markup, elementStyle('shape', dr.paint));
}

/** The content of a text element: its own text, and its tspans by position only. */
function textContentMarkup(el) {
    let out = '';
    for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 3) out += escapeText(node.nodeValue);
        else if (node.nodeType === 1 && node.tagName.toLowerCase() === 'tspan') {
            out += `<tspan${attrsOf(node, TEXT_ATTRS)}>${escapeText(node.textContent)}</tspan>`;
        }
    }
    return out.replace(/\s+/g, ' ').trim();
}

/** A text of the source file, as an element of its own. */
function textElement(t) {
    const el = t.el;
    const m = t.ctm;
    let x = el.getAttribute('x');
    let y = el.getAttribute('y');
    let transform = '';
    if (!isIdentity(m)) {
        const translateOnly = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
        const single = (v) => v === null || /^\s*[-+\d.eE]+\s*$/.test(v);
        // A move alone goes into x and y, which is how such a text is usually
        // meant - unless a tspan carries positions of its own, which are in
        // the text's coordinates and would be left behind.
        if (translateOnly && single(x) && single(y) && !el.querySelector('tspan[x], tspan[y]')) {
            x = num((parseFloat(x) || 0) + m[4]);
            y = num((parseFloat(y) || 0) + m[5]);
        } else {
            transform = translateOnly
                ? `translate(${num(m[4])} ${num(m[5])})`
                : `matrix(${m.map((v) => num(v, 4)).join(' ')})`;
        }
    }
    const pos = [['x', x], ['y', y], ['dx', el.getAttribute('dx')], ['dy', el.getAttribute('dy')]]
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => ` ${k}="${escapeAttr(String(v).trim())}"`)
        .join('');
    // No tspans: the application the files go to does not read them, so each
    // line that says where it starts becomes a text of its own.
    const markup = flattenTspans(`<text${pos}${transform ? ` transform="${transform}"` : ''}>${textContentMarkup(el)}</text>`);
    return makeElement('text', markup, elementStyle('text', t.paint));
}

/** An element as the app keeps it: its markup, its paint, and where it is. */
export function makeElement(kind, markup, style, textStyle) {
    const measured = measureElement(markup, style, kind, textStyle);
    return {
        kind,
        markup,
        style,
        // The paint of the texts in a group; a single text keeps its own in style.
        ...(textStyle ? { textStyle } : {}),
        bbox: measured ? measured.bbox : null,
        text: measured ? measured.text : '',
        // Moved from where the markup puts it; a translate on its group.
        offset: { x: 0, y: 0 },
        isOpen: false,
    };
}

// Arial's ascent and descent, as shares of the font size: what a line of text
// takes up above and below its baseline.
const ARIAL_ASCENT = 0.905;
const ARIAL_DESCENT = 0.212;

let measureCtx = null;
function textWidth(text, fontSize) {
    if (!measureCtx && typeof document !== 'undefined') {
        measureCtx = document.createElement('canvas').getContext('2d');
    }
    if (!measureCtx) return text.length * fontSize * 0.55;
    measureCtx.font = `${fontSize}px Arial`;
    return measureCtx.measureText(text).width;
}

/**
 * Where an element's markup puts it, worked out without drawing it: shapes
 * through the path geometry, text from the font size and Arial's metrics. A
 * visible stroke is counted in, so a line at the very edge is not cut off.
 *
 * @returns {{bbox: object|null, text: string}|null} null while the markup does
 *   not parse, so the caller can keep the last good measurement.
 */
export function measureElement(markup, style, kind, textStyle) {
    const s = style || {};
    const source = (markup || '').trim();
    if (!source) return { bbox: null, text: '' };

    if (kind !== 'text') {
        // A group may hold text as well as shapes: the shapes are measured
        // with the group's paint, the texts with the paint of its texts.
        const hasText = /<text\b/i.test(source);
        const geom = parseGeometryFragment(source);
        if (!geom && !hasText) return null;
        const boxes = [];
        if (geom && geom.bbox) {
            const b = geom.bbox;
            const grow = s.stroke && s.stroke !== 'none' ? (Number(s.strokeWidth) || 0) / 2 : 0;
            boxes.push({ x: b.x - grow, y: b.y - grow, w: b.w + 2 * grow, h: b.h + 2 * grow });
        }
        let text = '';
        if (hasText) {
            const t = measureElement(source, textStyle || TEXT_STYLE, 'text');
            if (!t) return null;
            if (t.bbox) boxes.push(t.bbox);
            text = t.text;
        }
        return { bbox: boxes.length ? unionOf(boxes) : null, text };
    }

    const doc = new DOMParser().parseFromString(
        `<svg xmlns="http://www.w3.org/2000/svg">${source}</svg>`, 'image/svg+xml');
    if (doc.querySelector('parsererror')) return null;
    const texts = Array.from(doc.documentElement.children).filter((el) => el.tagName.toLowerCase() === 'text');
    if (!texts.length) return null;

    const size = Number(s.fontSize) || TEXT_STYLE.fontSize;
    const first = (v) => parseFloat(String(v || '').trim().split(/[\s,]+/)[0]);
    const boxes = [];
    const words = [];
    for (const el of texts) {
        const m = parseTransform(el.getAttribute('transform'));
        // Runs of text: the element's own, and each tspan, which starts where
        // it says or carries on from where the last run ended.
        let penX = (first(el.getAttribute('x')) || 0) + (first(el.getAttribute('dx')) || 0);
        let penY = (first(el.getAttribute('y')) || 0) + (first(el.getAttribute('dy')) || 0);
        const runs = [];
        for (const node of Array.from(el.childNodes)) {
            let text = '';
            if (node.nodeType === 3) text = node.nodeValue;
            else if (node.nodeType === 1) {
                text = node.textContent;
                if (node.hasAttribute('x')) penX = first(node.getAttribute('x')) || 0;
                if (node.hasAttribute('y')) penY = first(node.getAttribute('y')) || 0;
                penX += first(node.getAttribute('dx')) || 0;
                penY += first(node.getAttribute('dy')) || 0;
            }
            text = text.replace(/\s+/g, ' ');
            if (!text.trim()) continue;
            const w = textWidth(text, size);
            runs.push({ x: penX, y: penY, w });
            penX += w;
        }
        // text-anchor applies to each line, which here is each run.
        const shift = s.textAnchor === 'middle' ? 0.5 : s.textAnchor === 'end' ? 1 : 0;
        for (const r of runs) {
            const x0 = r.x - r.w * shift;
            const y0 = r.y - size * ARIAL_ASCENT;
            const corners = [[x0, y0], [x0 + r.w, y0], [x0, y0 + size * (ARIAL_ASCENT + ARIAL_DESCENT)],
                [x0 + r.w, y0 + size * (ARIAL_ASCENT + ARIAL_DESCENT)]]
                .map(([px, py]) => [m[0] * px + m[2] * py + m[4], m[1] * px + m[3] * py + m[5]]);
            const xs = corners.map((c) => c[0]);
            const ys = corners.map((c) => c[1]);
            boxes.push({ x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
        }
        words.push(el.textContent.replace(/\s+/g, ' ').trim());
    }
    return { bbox: boxes.length ? unionOf(boxes) : null, text: words.join(' ').trim() };
}

/**
 * Parses the markup a user typed into one of the code fields, e.g.
 * `<path d="M0,0..."></path>`. Bare path data is accepted too.
 * Returns null when the markup does not parse, so the caller can keep the last
 * good drawing on screen instead of blanking it mid-edit.
 *
 * @returns {{d: string, bbox: object|null}|null}
 */
export function parseGeometryFragment(markup) {
    const text = (markup || '').trim();
    if (!text) return { d: '', bbox: null };

    // Allow pasting just the path data without the surrounding element.
    if (!text.includes('<')) {
        if (!/^[Mm]/.test(text)) return null;
        const p = normalizePath(parsePath(text));
        return p.length ? { d: text, bbox: pathBBox(p) } : null;
    }

    const doc = new DOMParser().parseFromString(
        `<svg xmlns="http://www.w3.org/2000/svg">${text}</svg>`, 'image/svg+xml');
    if (doc.querySelector('parsererror')) return null;

    const ds = [];
    const all = [];
    for (const el of Array.from(doc.documentElement.children)) {
        if (!SHAPE_TAGS.has(el.tagName.toLowerCase())) continue;
        const d = shapeToPathData(el);
        if (!d) continue;
        const local = parseTransform(el.getAttribute('transform'));
        const identity = isIdentity(local);
        let p = normalizePath(parsePath(d));
        if (!identity) p = applyMatrix(p, local);
        ds.push(identity && el.tagName.toLowerCase() === 'path' ? d.trim() : writePath(p));
        all.push(...p);
    }
    if (!ds.length) return null;
    return { d: ds.join(''), bbox: all.length ? pathBBox(all) : null };
}

function unionOf(boxes) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of boxes) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.x + b.w > maxX) maxX = b.x + b.w;
        if (b.y + b.h > maxY) maxY = b.y + b.h;
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
