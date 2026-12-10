#!/usr/bin/env node
/**
 * obsidian-to-starlight.mjs
 * Converts an Obsidian vault into content for an Astro Starlight site.
 * Zero dependencies. Requires Node 18+.
 *
 * What it does (see conversion-report.md after a run for details):
 *  - [[wikilinks]] and ![[embeds]] -> standard Markdown links/images (site-absolute URLs)
 *  - adds `title` frontmatter (from the file name) when missing
 *  - callouts -> Starlight asides, ==highlights== -> <mark>, inline footnotes -> footnotes
 *  - removes %% comments %% and ^block-ids, fixes task states, headings, file names
 *  - copies referenced images/audio/video/pdf into public/ with web-safe names
 *  - warns about features Starlight cannot render (canvas, dataview, mermaid, math, ...)
 */
import fs from 'node:fs';
import path from 'node:path';

const HELP = `Usage: node obsidian-to-starlight.mjs --src <vault> --out <starlight-project> [options]

Options:
  --src <dir>            Obsidian vault (or sub-folder) to convert. Required.
  --out <dir>            Starlight project root. Default: .
  --docs-dir <path>      Docs folder inside --out. Default: src/content/docs
  --base <path>          Site base path if not served from "/", e.g. /wiki. Default: none
  --map-regex <regex>    Images whose vault path matches go to public/maps (case-insensitive).
                         Default: (^|/)maps?/|map\\.[a-z0-9]+$
  --embed-notes <mode>   link (default) | inline  -- how ![[Note]] embeds are converted.
  --exclude <regex>      Skip vault paths matching this regex. Repeatable.
  --copy-all-assets      Copy every image/audio/video/pdf, not only the referenced ones.
  --report <file>        Report file. Default: conversion-report.md
  --dry-run              Convert in memory; write only the report and map file.
  -h, --help             Show this help.`;

// ---------------------------------------------------------------- options
function parseArgs(argv) {
  const o = {
    src: null, out: '.', docsDir: 'src/content/docs', base: '',
    mapRegex: '(^|/)maps?/|map\\.[a-z0-9]+$', embedNotes: 'link',
    exclude: [], copyAll: false, report: 'conversion-report.md', dryRun: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) die(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--src': o.src = next(); break;
      case '--out': o.out = next(); break;
      case '--docs-dir': o.docsDir = next(); break;
      case '--base': o.base = next().replace(/\/+$/, ''); break;
      case '--map-regex': o.mapRegex = next(); break;
      case '--embed-notes': o.embedNotes = next(); break;
      case '--exclude': o.exclude.push(next()); break;
      case '--copy-all-assets': o.copyAll = true; break;
      case '--report': o.report = next(); break;
      case '--dry-run': o.dryRun = true; break;
      case '-h': case '--help': console.log(HELP); process.exit(0); break;
      default: die(`Unknown option: ${a}\n\n${HELP}`);
    }
  }
  if (!o.src) die(`--src is required\n\n${HELP}`);
  if (!['link', 'inline'].includes(o.embedNotes)) die('--embed-notes must be "link" or "inline"');
  if (o.base && !o.base.startsWith('/')) o.base = '/' + o.base;
  return o;
}
function die(msg) { console.error(msg); process.exit(1); }

// ---------------------------------------------------------------- constants
const SKIP_DIRS = new Set(['.obsidian', '.git', '.trash', '.github', 'node_modules']);
const IMG = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.avif', '.bmp', '.ico']);
const AUD = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.3gp']);
const VID = new Set(['.mp4', '.webm', '.ogv', '.mov', '.mkv']);
const PDF = new Set(['.pdf']);
const isAssetExt = (e) => IMG.has(e) || AUD.has(e) || VID.has(e) || PDF.has(e);

// Obsidian callout type -> Starlight aside type (note | tip | caution | danger)
const CALLOUT_MAP = {
  note: 'note', info: 'note', abstract: 'note', summary: 'note', tldr: 'note',
  todo: 'note', example: 'note', question: 'note', help: 'note', faq: 'note',
  tip: 'tip', hint: 'tip', important: 'tip', success: 'tip', check: 'tip', done: 'tip',
  warning: 'caution', caution: 'caution', attention: 'caution',
  failure: 'caution', fail: 'caution', missing: 'caution',
  danger: 'danger', error: 'danger', bug: 'danger',
};
const CALLOUT_QUOTE = new Set(['quote', 'cite']);

// Frontmatter keys Starlight gives special meaning to
const STARLIGHT_KEYS = new Set([
  'slug', 'editUrl', 'head', 'tableOfContents', 'template', 'hero', 'banner',
  'lastUpdated', 'prev', 'next', 'pagefind', 'draft', 'sidebar',
]);

const KNOWN_HTML = new Set(('a abbr address article aside audio b blockquote br caption cite code col colgroup dd del ' +
  'details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i iframe img ins kbd li main mark nav ol ' +
  'p picture pre q s samp section small source span strong sub summary sup table tbody td tfoot th thead tr u ul var video ' +
  'center font').split(' '));

const UNSUPPORTED_FENCES = {
  mermaid: 'Mermaid diagrams (Starlight needs a plugin to render them)',
  dataview: 'Dataview queries (not supported; the code block will show as text)',
  dataviewjs: 'DataviewJS (not supported)',
  tasks: 'Tasks plugin queries (not supported)',
  query: 'Obsidian search queries (not supported)',
  chart: 'Charts plugin blocks (not supported)',
};

// ---------------------------------------------------------------- reporting
const warnings = new Map();
const stats = {
  pages: 0, titlesAdded: 0, wikilinks: 0, embeds: 0, stdLinks: 0, callouts: 0,
  comments: 0, blockIds: 0, highlights: 0, inlineFootnotes: 0, taskStates: 0,
  headingShifts: 0, imagesCopied: 0, filesCopied: 0, wikiInFrontmatter: 0,
};
function warn(category, msg) {
  if (!warnings.has(category)) warnings.set(category, new Set());
  warnings.get(category).add(msg);
}

// ---------------------------------------------------------------- slugs
// Mirrors github-slugger (used by Astro/Starlight for URLs and heading ids).
function slugSegment(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}
function headingSlug(h) {
  return slugSegment(h.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`~]/g, '').trim());
}
const normText = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// ---------------------------------------------------------------- inventory
function walk(dir, root, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') && SKIP_DIRS.has(ent.name)) continue;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, root, out);
    else if (ent.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}

function splitFrontmatter(raw) {
  let m = raw.match(/^\uFEFF?---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (m) return { fm: m[1], body: raw.slice(m[0].length) };
  m = raw.match(/^\uFEFF?---[ \t]*\n---[ \t]*(?:\n|$)/);
  if (m) return { fm: '', body: raw.slice(m[0].length) };
  return { fm: '', body: raw.replace(/^\uFEFF/, '') };
}

function readTitle(fm, stem) {
  const line = fm.split('\n').find((l) => /^title[ \t]*:/.test(l));
  if (!line) return stem;
  const v = line.replace(/^title[ \t]*:[ \t]*/, '').trim();
  if (v === '' || v === '~' || /^null$/i.test(v) || /^[|>]/.test(v)) return stem;
  return v.replace(/^(['"])([\s\S]*)\1$/, '$2');
}

function buildInventory(opts) {
  const srcRoot = path.resolve(opts.src);
  if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) die(`Source folder not found: ${opts.src}`);
  const excludes = opts.exclude.map((r) => new RegExp(r, 'i'));
  const mapRe = new RegExp(opts.mapRegex, 'i');
  const files = walk(srcRoot, srcRoot).filter((f) => !excludes.some((r) => r.test(f)));

  const pages = [], assets = [];
  const skipped = { canvas: [], excalidraw: [], base: [], other: [] };
  for (const rel of files) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (ext === '.md') {
      if (/\.excalidraw\.md$/i.test(rel)) { skipped.excalidraw.push(rel); continue; }
      const raw = fs.readFileSync(path.join(srcRoot, rel), 'utf8').replace(/\r\n?/g, '\n');
      const stem = path.posix.basename(rel, '.md');
      const { fm } = splitFrontmatter(raw);
      pages.push({ rel, relNoExt: rel.slice(0, -3), stem, raw, title: readTitle(fm, stem) });
    } else if (isAssetExt(ext)) {
      const base = path.posix.basename(rel);
      const stem = path.posix.basename(rel, path.posix.extname(rel));
      const destDir = IMG.has(ext) ? (mapRe.test(rel) ? 'maps' : 'img') : 'files';
      assets.push({ rel, base, stem, ext, destDir, used: false, destName: null });
    } else if (ext === '.canvas') skipped.canvas.push(rel);
    else if (ext === '.base') skipped.base.push(rel);
    else skipped.other.push(rel);
  }

  // Output paths for pages (slugified, collision-checked)
  const taken = new Map();
  for (const p of pages) {
    const dirs = path.posix.dirname(p.rel) === '.' ? [] : path.posix.dirname(p.rel).split('/');
    let segs = dirs.map((d) => slugSegment(d) || 'folder');
    let stemSlug = slugSegment(p.stem) || 'page';
    let key = [...segs, stemSlug].join('/');
    let n = 2;
    while (taken.has(key)) {
      warn('Output name collisions', `${p.rel} collides with ${taken.get(key)} -> renamed with -${n}`);
      key = [...segs, `${stemSlug}-${n++}`].join('/');
    }
    taken.set(key, p.rel);
    const parts = key.split('/');
    p.outRel = parts.join('/') + '.md';
    const urlParts = parts[parts.length - 1] === 'index' ? parts.slice(0, -1) : parts;
    p.url = `${opts.base}/${urlParts.join('/')}${urlParts.length ? '/' : ''}`;
    p.dir = path.posix.dirname(p.rel) === '.' ? '' : path.posix.dirname(p.rel);
  }

  // Asset destination names
  const usedNames = new Set();
  for (const a of assets) {
    let name = (slugSegment(a.stem) || 'file') + a.ext;
    let n = 2;
    while (usedNames.has(`${a.destDir}/${name}`)) name = `${slugSegment(a.stem) || 'file'}-${n++}${a.ext}`;
    usedNames.add(`${a.destDir}/${name}`);
    a.destName = name;
  }

  const idx = { pagesByStem: new Map(), pagesByPath: new Map(), assetsByName: new Map(), assetsByPath: new Map() };
  const push = (m, k, v) => { k = k.toLowerCase(); if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (const p of pages) { push(idx.pagesByStem, p.stem, p); idx.pagesByPath.set(p.relNoExt.toLowerCase(), p); }
  for (const a of assets) { push(idx.assetsByName, a.base, a); idx.assetsByPath.set(a.rel.toLowerCase(), a); }
  return { srcRoot, pages, assets, skipped, idx, mapRe };
}

// ---------------------------------------------------------------- resolution
let INV, OPTS;

function pickBest(cands, fromPage, label, kind) {
  if (cands.length === 1) return cands[0];
  const dir = fromPage ? fromPage.dir : '';
  const sorted = [...cands].sort((a, b) => {
    const sa = path.posix.dirname(a.rel) === (dir || '.') ? 0 : 1;
    const sb = path.posix.dirname(b.rel) === (dir || '.') ? 0 : 1;
    return sa - sb || a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel);
  });
  warn('Ambiguous links (several files share this name)',
    `${kind} "${label}" matches ${cands.map((c) => c.rel).join(' | ')} -> used ${sorted[0].rel}`);
  return sorted[0];
}

function resolvePage(name, fromPage) {
  let n = name.trim().replace(/\.md$/i, '');
  if (!n) return null;
  const lower = n.toLowerCase();
  if (n.includes('/')) {
    if (fromPage && /^\.\.?\//.test(n)) {
      const joined = path.posix.normalize(path.posix.join(fromPage.dir || '.', n)).toLowerCase();
      if (INV.idx.pagesByPath.has(joined)) return INV.idx.pagesByPath.get(joined);
    }
    const clean = lower.replace(/^\.?\//, '');
    const cands = INV.pages.filter((p) => {
      const r = p.relNoExt.toLowerCase();
      return r === clean || r.endsWith('/' + clean);
    });
    return cands.length ? pickBest(cands, fromPage, name, 'Link') : null;
  }
  const cands = INV.idx.pagesByStem.get(lower) || [];
  return cands.length ? pickBest(cands, fromPage, name, 'Link') : null;
}

function resolveAsset(name, fromPage) {
  const n = name.trim();
  const lower = n.toLowerCase();
  if (n.includes('/')) {
    if (fromPage && /^\.\.?\//.test(n)) {
      const joined = path.posix.normalize(path.posix.join(fromPage.dir || '.', n)).toLowerCase();
      if (INV.idx.assetsByPath.has(joined)) return INV.idx.assetsByPath.get(joined);
    }
    const clean = lower.replace(/^\.?\//, '');
    const cands = INV.assets.filter((a) => a.rel.toLowerCase() === clean || a.rel.toLowerCase().endsWith('/' + clean));
    return cands.length ? pickBest(cands, fromPage, name, 'Asset') : null;
  }
  const cands = INV.idx.assetsByName.get(lower) || [];
  return cands.length ? pickBest(cands, fromPage, name, 'Asset') : null;
}

function assetUrl(a) {
  a.used = true;
  return `${OPTS.base}/${a.destDir}/${a.destName}`;
}

// ---------------------------------------------------------------- text helpers
const escLinkText = (s) => s.replace(/([\[\]])/g, '\\$1');
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const mdLink = (text, href) => `[${escLinkText(text)}](${href})`;

const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?[ \t]{0,3}\1[`~]*[ \t]*$/gm;
const INLINE_RE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g;

function protect(text, ctx) {
  const stash = (m) => { ctx.store.push(m); return `\u0000${ctx.store.length - 1}\u0000`; };
  return text.replace(FENCE_RE, stash).replace(INLINE_RE, stash);
}
function restore(text, ctx) {
  return text.replace(/\u0000(\d+)\u0000/g, (_, i) => ctx.store[+i]);
}

// ---------------------------------------------------------------- pipeline steps
function detectUnsupported(raw, protectedText, page) {
  for (const m of raw.matchAll(/^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]+)/gm)) {
    const lang = m[1].toLowerCase();
    if (UNSUPPORTED_FENCES[lang]) warn('Unsupported features', `${page.rel}: ${UNSUPPORTED_FENCES[lang]}`);
  }
  if (/`\$?=[^`\n]+`/.test(raw)) warn('Unsupported features', `${page.rel}: inline Dataview expression`);
  if (/<%[\s\S]*?%>/.test(protectedText)) warn('Unsupported features', `${page.rel}: Templater tags (<% ... %>) left as text`);
  if (/\$\$[\s\S]+?\$\$|(?<![\\$\w])\$[^\s$][^$\n]*?[^\s$\\]\$(?![\w$])/.test(protectedText)) {
    warn('Unsupported features', `${page.rel}: math ($...$ / $$...$$) needs remark-math + rehype-katex in astro.config`);
  }
  for (const m of protectedText.matchAll(/<([A-Za-z][A-Za-z0-9-]*)(?=[\s>/])/g)) {
    if (!KNOWN_HTML.has(m[1].toLowerCase())) {
      warn('Unknown HTML-like tags (will be dropped or swallowed by the HTML parser)', `${page.rel}: <${m[1]}>`);
    }
  }
}

function stripComments(t) {
  return t.replace(/%%[\s\S]*?%%/g, () => { stats.comments++; return ''; });
}

function stripBlockIds(t) {
  t = t.replace(/[ \t]+\^[A-Za-z0-9-]+[ \t]*$/gm, () => { stats.blockIds++; return ''; });
  return t.replace(/^\^[A-Za-z0-9-]+[ \t]*$/gm, () => { stats.blockIds++; return ''; });
}

function extractSection(text, heading, page) {
  const lines = text.split('\n');
  const target = normText(heading);
  let start = -1, level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (m && normText(m[2]) === target) { start = i; level = m[1].length; break; }
  }
  if (start === -1) { warn('Unresolved links', `${page.rel}: heading "${heading}" not found (embedded whole note)`); return text; }
  let end = lines.length;
  for (let j = start + 1; j < lines.length; j++) {
    const m = lines[j].match(/^(#{1,6})[ \t]/);
    if (m && m[1].length <= level) { end = j; break; }
  }
  return lines.slice(start, end).join('\n');
}

function extractBlock(text, id, page) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => new RegExp(`(^|\\s)\\^${id}\\s*$`).test(l));
  if (i === -1) { warn('Unresolved links', `${page.rel}: block ^${id} not found (embedded whole note)`); return text; }
  let s = i, e = i;
  while (s > 0 && lines[s - 1].trim() !== '') s--;
  while (e < lines.length - 1 && lines[e + 1].trim() !== '') e++;
  return lines.slice(s, e + 1).join('\n');
}

function convertEmbeds(t, page, ctx, depth) {
  return t.replace(/!\[\[([^\]\n]+?)\]\]/g, (_, innerRaw) => {
    stats.embeds++;
    const parts = innerRaw.replace(/\\\|/g, '|').split('|');
    const targetFull = parts[0].trim();
    const params = parts.slice(1).map((s) => s.trim());
    const h = targetFull.indexOf('#');
    const name = h >= 0 ? targetFull.slice(0, h) : targetFull;
    const anchor = h >= 0 ? targetFull.slice(h + 1) : '';
    const ext = path.posix.extname(name).toLowerCase();

    if (ext === '.canvas' || /\.excalidraw(\.md)?$/i.test(name)) {
      warn('Unsupported features', `${page.rel}: embedded ${name} (canvas/Excalidraw cannot be rendered)`);
      return `*(unsupported embed: ${name})*`;
    }
    if (isAssetExt(ext)) {
      const a = resolveAsset(name, page);
      if (!a) {
        warn('Missing files', `${page.rel}: ![[${name}]]`);
        return `*(missing file: ${name})*`;
      }
      const url = assetUrl(a);
      if (IMG.has(ext)) {
        let size = null, alt = '';
        for (const p of params) {
          if (/^\d+(x\d+)?$/.test(p)) size = p; else if (!alt) alt = p;
        }
        if (!alt) alt = path.posix.basename(name, ext);
        if (size) {
          const [w, hh] = size.split('x');
          return `<img src="${url}" alt="${escAttr(alt)}" width="${w}"${hh ? ` height="${hh}"` : ''} />`;
        }
        return `![${escLinkText(alt)}](${url})`;
      }
      if (AUD.has(ext)) return `<audio controls src="${url}"></audio>`;
      if (VID.has(ext)) return `<video controls src="${url}"></video>`;
      return mdLink(params[0] || a.base, url); // pdf
    }

    // note embed
    const target = resolvePage(name, page);
    if (!target) {
      warn('Unresolved links', `${page.rel}: ![[${name}]]`);
      return `*(missing note: ${name})*`;
    }
    const aSlug = anchor && !anchor.startsWith('^') ? '#' + headingSlug(anchor.split('#').pop()) : '';
    if (OPTS.embedNotes !== 'inline' || depth >= 3 || ctx.stack.includes(target.rel)) {
      if (OPTS.embedNotes === 'inline') warn('Embedded notes', `${page.rel}: ![[${name}]] converted to a link (nesting limit or cycle)`);
      return mdLink(params[0] || target.title, target.url + aSlug);
    }
    const { body } = splitFrontmatter(target.raw);
    const sel = anchor ? (anchor.startsWith('^') ? { block: anchor.slice(1) } : { heading: anchor.split('#').pop() }) : null;
    ctx.stack.push(target.rel);
    const inlined = render(body, target, ctx, depth + 1, false, sel);
    ctx.stack.pop();
    return `\n\n${inlined.trim()}\n\n`;
  });
}

function convertLinks(t, page) {
  // standard markdown links/images pointing at vault files
  t = t.replace(/(!?)\[([^\]\n]*)\]\((<[^>\n]+>|[^)\s]+)((?:[ \t]+"[^"\n]*")?)\)/g, (full, bang, text, rawTarget, title) => {
    let target = rawTarget.replace(/^<|>$/g, '');
    if (/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) return full;
    try { target = decodeURIComponent(target); } catch { /* keep as is */ }
    const h = target.indexOf('#');
    const file = h >= 0 ? target.slice(0, h) : target;
    const anchor = h >= 0 ? target.slice(h + 1) : '';
    const ext = path.posix.extname(file).toLowerCase();
    if (isAssetExt(ext)) {
      const a = resolveAsset(file, page);
      if (!a) { warn('Missing files', `${page.rel}: ${full}`); return full; }
      stats.stdLinks++;
      return `${bang}[${text}](${assetUrl(a)}${title})`;
    }
    if (ext === '' || ext === '.md') {
      const p = resolvePage(file, page);
      if (!p) { if (ext === '.md') warn('Unresolved links', `${page.rel}: ${full}`); return full; }
      stats.stdLinks++;
      return `[${text}](${p.url}${anchor && !anchor.startsWith('^') ? '#' + headingSlug(anchor) : ''}${title})`;
    }
    return full;
  });

  // [[wikilinks]]
  t = t.replace(/\[\[([^\]\n]+?)\]\]/g, (full, inner) => {
    stats.wikilinks++;
    const m = inner.match(/^([^|]*?)\\?\|([\s\S]*)$/);
    const targetFull = (m ? m[1] : inner).trim();
    const alias = m ? m[2].trim() : '';
    const h = targetFull.indexOf('#');
    const name = h >= 0 ? targetFull.slice(0, h).trim() : targetFull;
    const anchorRaw = h >= 0 ? targetFull.slice(h + 1) : '';
    const isBlock = anchorRaw.includes('^');
    const anchorText = anchorRaw.split('#').pop();
    if (isBlock) warn('Block links (anchor dropped)', `${page.rel}: ${full}`);
    const anchorSlug = anchorRaw && !isBlock ? headingSlug(anchorText) : '';
    const shown = (s) => s.split('/').pop();

    if (!name) { // link within the same page
      const text = alias || anchorText || page.title;
      return anchorSlug ? mdLink(text, `#${anchorSlug}`) : escLinkText(text);
    }
    const ext = path.posix.extname(name).toLowerCase();
    if (isAssetExt(ext)) {
      const a = resolveAsset(name, page);
      if (!a) { warn('Missing files', `${page.rel}: ${full}`); return escLinkText(alias || shown(name)); }
      return mdLink(alias || a.base, assetUrl(a));
    }
    if (ext === '.canvas') {
      warn('Unsupported features', `${page.rel}: link to canvas ${name}`);
      return escLinkText(alias || shown(name));
    }
    const p = resolvePage(name, page);
    if (!p) {
      warn('Unresolved links', `${page.rel}: ${full}`);
      return escLinkText(alias || shown(name));
    }
    const text = alias || shown(name.replace(/\.md$/i, ''));
    return mdLink(text, p.url + (anchorSlug ? '#' + anchorSlug : ''));
  });
  return t;
}

function convertCallouts(text, depth = 0) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length;) {
    const m = lines[i].match(/^ {0,3}>[ \t]*\[!([A-Za-z0-9_-]+)\]([+-]?)[ \t]*(.*)$/);
    if (!m) { out.push(lines[i]); i++; continue; }
    const block = [lines[i]];
    i++;
    while (i < lines.length && /^ {0,3}>/.test(lines[i])) { block.push(lines[i]); i++; }
    stats.callouts++;
    const type = m[1].toLowerCase();
    const title = m[3].trim();
    const bodyLines = block.slice(1).map((l) => l.replace(/^ {0,3}>[ ]?/, ''));
    if (m[2]) warn('Callout folding lost (Starlight asides cannot collapse)', `type "${type}"`);

    if (CALLOUT_QUOTE.has(type)) {
      if (!out.length || out[out.length - 1].trim() !== '') out.push('');
      if (title) out.push(`> **${title}**`, '>');
      for (const l of bodyLines) out.push('> ' + l);
      out.push('');
      continue;
    }
    const inner = convertCallouts(bodyLines.join('\n'), depth + 1);
    let maxColons = 2;
    for (const l of inner.split('\n')) {
      const c = l.match(/^(:{3,})/);
      if (c) maxColons = Math.max(maxColons, c[1].length);
    }
    const fence = ':'.repeat(Math.max(3, maxColons + 1));
    let sl = CALLOUT_MAP[type];
    if (!sl) { sl = 'note'; warn('Custom callout types (mapped to note)', type); }
    const label = (title || type.charAt(0).toUpperCase() + type.slice(1)).replace(/\]/g, '\\]');
    if (!out.length || out[out.length - 1].trim() !== '') out.push('');
    out.push(`${fence}${sl}[${label}]`, ...inner.split('\n'), fence, '');
  }
  return out.join('\n');
}

function normalizeHeadings(text, title) {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first !== -1) {
    const m = lines[first].match(/^#[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (m && normText(m[1]) === normText(title)) {
      lines.splice(first, 1);
      if (lines[first] !== undefined && lines[first].trim() === '') lines.splice(first, 1);
    }
  }
  if (lines.some((l) => /^#[ \t]/.test(l))) {
    stats.headingShifts++;
    return lines.map((l) => {
      const m = l.match(/^(#{1,6})([ \t].*)$/);
      return m ? '#'.repeat(Math.min(6, m[1].length + 1)) + m[2] : l;
    }).join('\n');
  }
  return lines.join('\n');
}

// One pass over a piece of Markdown. `top` = this is the page itself (not an inlined embed).
function render(body, page, ctx, depth, top, sel) {
  let t = protect(body, ctx);
  if (sel && sel.heading) t = extractSection(t, sel.heading, page);
  if (sel && sel.block) t = extractBlock(t, sel.block, page);
  if (top) detectUnsupported(body, t, page);
  t = stripComments(t);
  t = stripBlockIds(t);
  t = convertEmbeds(t, page, ctx, depth);
  t = convertLinks(t, page);
  t = convertCallouts(t);
  t = t.replace(/==(?=\S)([^=\n]+?)(?<=\S)==/g, (_, x) => { stats.highlights++; return `<mark>${x}</mark>`; });
  t = t.replace(/\^\[([^\]\n]+)\]/g, (_, note) => {
    stats.inlineFootnotes++;
    const label = `note-${ctx.footnotes.length + 1}`;
    ctx.footnotes.push(`[^${label}]: ${note}`);
    return `[^${label}]`;
  });
  t = t.replace(/^(\s*(?:[-*+]|\d+[.)])[ \t]+)\[([^ xX])\]/gm, (_, pre) => { stats.taskStates++; return `${pre}[ ]`; });
  if (top) {
    t = normalizeHeadings(t, page.title);
    t = t.replace(/\n{3,}/g, '\n\n').trim();
    if (ctx.footnotes.length) t += '\n\n' + ctx.footnotes.join('\n');
    t = restore(t, ctx);
  }
  return t;
}

// ---------------------------------------------------------------- frontmatter
function buildFrontmatter(fm, page) {
  let lines = fm ? fm.split('\n') : [];
  const ti = lines.findIndex((l) => /^title[ \t]*:/.test(l));
  if (ti === -1) {
    lines.unshift(`title: ${JSON.stringify(page.stem)}`);
    stats.titlesAdded++;
  } else {
    const v = lines[ti].replace(/^title[ \t]*:[ \t]*/, '').trim();
    if (v === '' || v === '~' || /^null$/i.test(v)) {
      lines[ti] = `title: ${JSON.stringify(page.stem)}`;
      stats.titlesAdded++;
    } else if (!/^["'|>]/.test(v)) {
      lines[ti] = `title: ${JSON.stringify(v)}`; // quote so colons, numbers, "yes" etc. stay strings
    }
  }
  lines = lines.map((l) => l.replace(/\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g, (_, t, a) => { stats.wikiInFrontmatter++; return a || t; }));
  for (const l of lines) {
    const k = l.match(/^([A-Za-z_][\w-]*)[ \t]*:/);
    if (k && STARLIGHT_KEYS.has(k[1])) {
      warn('Frontmatter keys that collide with Starlight options', `${page.rel}: "${k[1]}" has special meaning in Starlight`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- main
function main() {
  OPTS = parseArgs(process.argv);
  INV = buildInventory(OPTS);
  const outRoot = path.resolve(OPTS.out);
  const docsRoot = path.join(outRoot, OPTS.docsDir);
  const conversionMap = {};
  const empty = [];

  for (const page of INV.pages) {
    const { fm, body } = splitFrontmatter(page.raw);
    const ctx = { store: [], stack: [page.rel], footnotes: [] };
    const front = buildFrontmatter(fm, page);
    const converted = render(body, page, ctx, 0, true, null);
    if (converted.trim() === '') empty.push(page.rel);
    const text = `---\n${front}\n---\n\n${converted}${converted ? '\n' : ''}`;
    conversionMap[page.rel] = page.url;
    stats.pages++;
    if (!OPTS.dryRun) {
      const dest = path.join(docsRoot, page.outRel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text);
    }
  }
  if (empty.length) for (const e of empty) warn('Empty pages (kept as title-only stubs)', e);

  const unusedAssets = [];
  for (const a of INV.assets) {
    const copy = a.used || OPTS.copyAll || a.destDir === 'maps';
    if (!copy) { unusedAssets.push(a.rel); continue; }
    conversionMap[a.rel] = `${OPTS.base}/${a.destDir}/${a.destName}`;
    if (a.destDir === 'files') stats.filesCopied++; else stats.imagesCopied++;
    if (!OPTS.dryRun) {
      const dest = path.join(outRoot, 'public', a.destDir, a.destName);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(INV.srcRoot, a.rel), dest);
    }
  }
  for (const u of unusedAssets) warn('Assets not referenced by any page (not copied; use --copy-all-assets)', u);

  for (const f of INV.skipped.canvas) warn('Skipped files', `${f} (Obsidian canvas; export to an image instead)`);
  for (const f of INV.skipped.excalidraw) warn('Skipped files', `${f} (Excalidraw drawing; export to an image instead)`);
  for (const f of INV.skipped.base) warn('Skipped files', `${f} (Obsidian Bases file)`);
  for (const f of INV.skipped.other) warn('Skipped files', `${f} (unsupported file type)`);
  if (!INV.pages.some((p) => p.outRel === 'index.md')) {
    warn('Site setup', 'No top-level index.md was found. Create src/content/docs/index.md (or index.mdx) for your home page.');
  }

  writeReport(conversionMap);
}

function writeReport(conversionMap) {
  const L = [];
  L.push('# Obsidian -> Starlight conversion report', '');
  L.push(`Source: \`${OPTS.src}\`  |  Output: \`${OPTS.out}\` (${OPTS.dryRun ? 'dry run, nothing written except this report' : 'written'})`, '');
  L.push('## Summary', '');
  L.push(`- Pages converted: ${stats.pages}`);
  L.push(`- Titles added from file name: ${stats.titlesAdded}`);
  L.push(`- Wikilinks converted: ${stats.wikilinks} | embeds converted: ${stats.embeds} | standard links rewritten: ${stats.stdLinks}`);
  L.push(`- Callouts -> asides: ${stats.callouts} | highlights: ${stats.highlights} | inline footnotes: ${stats.inlineFootnotes}`);
  L.push(`- Comments (%% %%) removed: ${stats.comments} | block IDs removed: ${stats.blockIds} | task states normalised: ${stats.taskStates}`);
  L.push(`- Pages whose headings were shifted down one level (they contained a second H1): ${stats.headingShifts}`);
  L.push(`- Images copied: ${stats.imagesCopied} | other files copied: ${stats.filesCopied}`);
  L.push(`- Wikilinks removed from frontmatter: ${stats.wikiInFrontmatter}`, '');
  if (stats.comments) {
    L.push('> **Review:** `%% comments %%` were deleted from the output. If any held GM-only notes, move them to the GM repo before you commit the converted files.', '');
  }
  L.push('## Manual steps for the Starlight project', '');
  L.push('1. **Line breaks.** Obsidian turns a single newline into a line break; Markdown (and Starlight) does not. Add `remark-breaks` to `astro.config.mjs` (`markdown: { remarkPlugins: [remarkBreaks] }`) if you want the same behaviour.');
  L.push('2. Math, Mermaid and Dataview are not rendered by default (see warnings below). Add plugins or rewrite those blocks.');
  L.push('3. Tags (`#tag`) are left as plain text. Properties such as `aliases`, `tags`, `cssclasses` are kept in frontmatter but ignored by Starlight.');
  L.push('4. File and folder names were converted to Starlight URL slugs (lowercase, spaces to hyphens, punctuation removed). `conversion-map.json` lists every old path and its new URL.', '');
  if (warnings.size === 0) L.push('## Warnings', '', 'None.', '');
  else {
    L.push('## Warnings', '');
    for (const [cat, set] of [...warnings.entries()].sort()) {
      L.push(`### ${cat} (${set.size})`, '');
      for (const m of [...set].sort()) L.push(`- ${m}`);
      L.push('');
    }
  }
  fs.writeFileSync(OPTS.report, L.join('\n'));
  const mapFile = path.join(path.dirname(path.resolve(OPTS.report)), 'conversion-map.json');
  fs.writeFileSync(mapFile, JSON.stringify(conversionMap, null, 2));
  console.log(`Converted ${stats.pages} pages (${stats.titlesAdded} titles added), ${stats.imagesCopied + stats.filesCopied} files copied.`);
  console.log(`Warnings: ${[...warnings.values()].reduce((n, s) => n + s.size, 0)}. See ${OPTS.report} and ${mapFile}`);
}

main();
