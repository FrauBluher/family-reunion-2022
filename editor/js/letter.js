// A letter page as data: read the HTML into blocks, write blocks back as HTML.
// The HTML page is the only source of truth; there is no separate save format.
//
// blocks:
//   { type: 'p',   html, align, cls }
//   { type: 'row', center, wrap, tiles: [{ cls, src, href, pos, zoom, alt, ph }] }   ph: a tiny blurred stand-in, as a data: address
//   { type: 'raw', html }        anything else, kept as written (comments, <br>, …)

let seq = 0;
export const uid = () => `b${Date.now().toString(36)}${(seq++).toString(36)}`;

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const INLINE = new Set(['A', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'BR', 'SUP', 'SUB']);

// Keep only simple inline markup; collapse the whitespace a browser or an editor adds.
export function cleanInline(node) {
  let out = '';
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      out += child.nodeValue.replace(/\u00a0/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    } else if (child.nodeType === 1) {
      const tag = child.tagName;
      const inner = cleanInline(child);
      if (tag === 'BR') out += '<br>';
      else if (tag === 'A' && child.getAttribute('href')) out += `<a href="${esc(child.getAttribute('href'))}">${inner}</a>`;
      else if (INLINE.has(tag) && tag !== 'A') out += inner ? `<${tag.toLowerCase()}>${inner}</${tag.toLowerCase()}>` : '';
      else if (tag === 'DIV' || tag === 'P') out += (out && !out.endsWith('<br>') ? '<br>' : '') + inner;
      else out += inner;
    }
  }
  return out;
}

export function tidyInline(html) {
  return html.replace(/\s+/g, ' ').replace(/\s*<br>\s*/g, '<br>').replace(/(<br>)+$/, '').trim();
}

// Clips saved as video play like GIFs: silent, looping, no controls.
export const isVideoPath = (path) => /\.(webm|mp4)$/i.test(path || '');

function parseRow(el) {
  const style = el.getAttribute('style') || '';
  const tiles = [];
  for (const child of el.children) {
    const img = child.querySelector('img, video');
    const a = child.querySelector('a');
    if (child.tagName !== 'DIV' || !img || child.children.length !== 1) return null;
    const look = img.getAttribute('style') || '';
    const pos = /object-position\s*:\s*([^;]+)/i.exec(look);
    const zoom = /transform\s*:\s*scale\(\s*([\d.]+)\s*\)/i.exec(look);
    const ph = /background\s*:\s*url\((data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+)\)/i.exec(look);
    tiles.push({
      id: uid(),
      cls: child.getAttribute('class') || 'col4',
      src: img.getAttribute('src') || '',
      href: a ? a.getAttribute('href') || '' : '',
      pos: pos ? pos[1].trim() : '',
      zoom: zoom && parseFloat(zoom[1]) > 1 ? parseFloat(zoom[1]) : 1,
      ph: ph ? ph[1] : /^data:image\//.test(img.getAttribute('poster') || '') ? img.getAttribute('poster') : '',
      alt: img.getAttribute('alt') || img.getAttribute('aria-label') || '',
    });
  }
  if ([...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim())) return null;
  return { id: uid(), type: 'row', center: /justify-content\s*:\s*center/i.test(style), wrap: /flex-wrap\s*:\s*wrap/i.test(style), tiles };
}

// html: the page source. Parser: the browser's DOMParser.
export function parseLetter(html, Parser = globalThis.DOMParser) {
  const doc = new Parser().parseFromString(html, 'text/html');
  const root = doc.getElementById('content') || doc.body;
  const blocks = [];
  for (const node of root.childNodes) {
    if (node.nodeType === 3) {
      const text = node.nodeValue.trim();
      if (text) blocks.push({ id: uid(), type: 'p', html: esc(text), align: '', cls: '' });
    } else if (node.nodeType === 8) {
      blocks.push({ id: uid(), type: 'raw', html: `<!--${node.nodeValue}-->` });
    } else if (node.nodeType === 1) {
      const row = node.tagName === 'DIV' && node.classList.contains('row') ? parseRow(node) : null;
      if (row) {
        // Every page opens with one empty row (it sets the space above the date); the writer puts it back.
        if (row.tiles.length) blocks.push(row);
      } else if (node.tagName === 'P') {
        blocks.push({ id: uid(), type: 'p', html: tidyInline(cleanInline(node)), align: node.getAttribute('align') || '', cls: node.getAttribute('class') || '' });
      } else {
        blocks.push({ id: uid(), type: 'raw', html: node.outerHTML.trim() });
      }
    }
  }
  const title = doc.querySelector('title');
  return { title: title ? title.textContent : 'Sarah and Pavlo', blocks };
}

// An object-position value as two percentages, [across, down].
export function parsePos(pos) {
  const words = { left: 0, top: 0, center: 50, right: 100, bottom: 100 };
  let parts = (pos || '').trim().split(/\s+/).filter(Boolean);
  if (parts[0] === 'top' || parts[0] === 'bottom' || parts[1] === 'left' || parts[1] === 'right') parts = [parts[1], parts[0]];
  const num = (v) => (v == null ? 50 : v in words ? words[v] : parseFloat(v));
  const x = num(parts[0]), y = num(parts[1]);
  return [Number.isFinite(x) ? x : 50, Number.isFinite(y) ? y : 50];
}

export const MAX_ZOOM = 4;

// Which part of a picture shows in its frame. pos says where: letters.css makes a picture cover its
// frame, so on its own pos moves the picture only along the side that overflows. zoom (above 1)
// enlarges the picture about that same point and clips it back to the frame, so nothing around it
// moves and every part of the picture can be reached.
export function tileStyle(t) {
  const zoom = t.zoom > 1 ? Math.min(MAX_ZOOM, Math.round(t.zoom * 100) / 100) : 1;
  const parts = [];
  if (t.pos) parts.push(`object-position: ${t.pos};`);
  if (zoom > 1) {
    const [x, y] = parsePos(t.pos);
    const cut = (v) => `${+(v * (1 - 1 / zoom)).toFixed(2)}%`;
    parts.push(`transform-origin: ${x}% ${y}%;`, `transform: scale(${zoom});`,
      `clip-path: inset(${cut(y)} ${cut(100 - x)} ${cut(100 - y)} ${cut(x)});`);
  }
  // The stand-in shows behind a photo until the photo itself has arrived, placed the same way.
  if (t.ph && !isVideoPath(t.src)) parts.push(`background: url(${t.ph}) ${t.pos || '50% 50%'} / cover no-repeat;`);
  return parts.join(' ');
}

export function tileHtml(t) {
  const look = tileStyle(t);
  const style = look ? ` style="${esc(look)}"` : '';
  if (isVideoPath(t.src)) {
    const label = t.alt ? ` aria-label="${esc(t.alt)}"` : '';
    const poster = t.ph ? ` poster="${esc(t.ph)}"` : '';
    // No autoplay: the script at the foot of the page starts the clips, after everything else, in order.
    return `        <div class="${esc(t.cls)}">\n            <a href="${esc(t.href || t.src)}"><video${style} src="${esc(t.src)}"${poster}${label} preload="none" loop muted playsinline></video></a>\n        </div>`;
  }
  const alt = t.alt ? ` alt="${esc(t.alt)}"` : '';
  const img = `<img${style} src="${esc(t.src)}"${alt} decoding="async">`;
  return `        <div class="${esc(t.cls)}">\n            <a href="${esc(t.href || t.src)}">${img}</a>\n        </div>`;
}

export function rowStyle(b) {
  if (!b.center && !b.wrap) return '';
  return `display: flex; justify-content: ${b.center ? 'center' : 'flex-start'};${b.wrap ? ' flex-wrap: wrap;' : ''}`;
}

export function blockHtml(b) {
  if (b.type === 'p') {
    const attrs = (b.align ? ` align="${esc(b.align)}"` : '') + (b.cls ? ` class="${esc(b.cls)}"` : '');
    return `    <p${attrs}>${b.html}</p>`;
  }
  if (b.type === 'row') {
    const style = rowStyle(b);
    return `    <div class="row"${style ? ` style="${style}"` : ''}>\n${b.tiles.map(tileHtml).join('\n')}\n    </div>`;
  }
  return `    ${b.html}`;
}

// Every page asks search engines and AI crawlers to stay away; robots.txt says the same for the whole site.
export const NO_ROBOTS = '<meta name="robots" content="noindex, nofollow, noarchive, nosnippet, noimageindex, noai, noimageai">';

// How the page loads: the text is there at once, and every picture has its place and size from
// letters.css, so nothing moves as pictures arrive. The whole page loads by itself, scrolled or not:
// photos in page order, each over its blurred stand-in, then all clips together once the photos are in
// or after 4 seconds. A clip that a phone refused to start is tried again at the next touch.
// Coming back from a photo, Chrome says the clips play while they stand still; pausing them first, a
// moment after the page is back, gets them going.
const CLIP_SCRIPT = `    <script>
    (function () {
        var clips = [].slice.call(document.querySelectorAll('video')), begun = false;
        function play(clip) {
            if (clip.error) clip.load();
            clip.autoplay = true;
            clip.preload = 'auto';
            var playing = clip.play();
            if (playing && playing.catch) playing.catch(function () {});
        }
        function begin() { if (!begun) { begun = true; clips.forEach(play); } }
        function again() { if (begun) clips.forEach(function (clip) { if (clip.paused) play(clip); }); }
        addEventListener('load', begin);
        setTimeout(begin, 4000);
        document.addEventListener('touchend', again);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) again(); });
        addEventListener('online', again);
        addEventListener('pageshow', function (e) {
            if (!e.persisted || !begun) return;
            setTimeout(function () {
                var at = clips.map(function (clip) { clip.pause(); play(clip); return clip.currentTime; });
                setTimeout(function () {
                    clips.forEach(function (clip, i) { if (clip.currentTime === at[i]) { clip.load(); play(clip); } });
                }, 1500);
            }, 300);
        });
    })();
    </script>`;

export function generateLetter({ title = 'Sarah and Pavlo', blocks }) {
  return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>${esc(title)}</title>
    <link rel="stylesheet" href="letters.css?v=2">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ${NO_ROBOTS}
</head>
<body>
    <div id="content">
    <div class="row">
    </div>
${blocks.filter((b) => b.type !== 'row' || b.tiles.length).map(blockHtml).join('\n\n')}

    </div>
${CLIP_SCRIPT}
</body>
</html>
`;
}

// The page a new year starts from.
export function newLetter(year, { closing = 'Truly Yours,', names = 'Sarah, Pavlo, and Vito' } = {}) {
  const p = (html, align = '') => ({ id: uid(), type: 'p', html, align, cls: '' });
  return {
    title: 'Sarah and Pavlo',
    blocks: [
      p(`December ${year}`, 'right'),
      p('Dear friends and family,'),
      p(''),
      p(`${closing}<br>${names}`),
      p('<a href="index.html">Back</a>'),
    ],
  };
}

// The home page lists letters newest first; add or remove one line.
export function setIndexLink(indexHtml, year, listed) {
  const href = `${year}letter.html`;
  const line = `    <p><a href="${href}">New year's letter: a look back on ${year}</a></p>\n`;
  const has = new RegExp(`^[ \\t]*<p><a href="${href}">.*</a></p>[ \\t]*\\r?\\n`, 'm');
  if (has.test(indexHtml)) return listed ? indexHtml : indexHtml.replace(has, '');
  if (!listed) return indexHtml;
  const firstLetter = /^[ \t]*<p><a href="\d{4}letter\.html">/m.exec(indexHtml);
  if (firstLetter) return indexHtml.slice(0, firstLetter.index) + line + indexHtml.slice(firstLetter.index);
  return indexHtml.replace(/(<div id="content">\s*\n)/, `$1${line}`);
}

export const isListed = (indexHtml, year) => indexHtml.includes(`href="${year}letter.html"`);

// Which column class fits a row of n pictures.
export const classFor = (n) => (n <= 3 ? 'col3' : n === 4 ? 'col4' : 'col5');

// ---------------------------------------------------------------- several people, one letter
//
// When the editor runs from a shared folder, two people can change the letter at once. Their
// changes are combined block by block: base is the letter both started from, local is this
// browser's version, remote is the one just saved by someone else.

// What a block looks like on the page; two blocks with the same key are the same block.
// The stand-ins are left out: each browser makes them a little differently, and that is no change.
const tileKey = (t) => tileHtml(t.ph ? { ...t, ph: '' } : t);
export const blockKey = (b) => (b.type !== 'row' ? blockHtml(b) : !b.tiles.length ? 'row:empty' : blockHtml({ ...b, tiles: b.tiles.map((t) => (t.ph ? { ...t, ph: '' } : t)) }));

// The letter as last agreed with the folder: enough of it to tell later who changed what.
export const baseOf = (blocks) => blocks.filter((b) => b.type !== 'row' || b.tiles.length)
  .map((b) => ({ key: blockKey(b), tiles: b.type === 'row' ? b.tiles.map(tileKey) : null }));

// Pairs [i, j] of matching entries, in order, covering as many entries as possible.
function matches(a, b) {
  const n = a.length, m = b.length;
  const len = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { out.push([i, j]); i++; j++; } else if (len[i + 1][j] >= len[i][j + 1]) i++; else j++;
  }
  return out;
}

// base: keys. local, remote: items, with key(item) giving their keys. settle(baseKeys, localItems,
// remoteItems) decides a stretch both sides changed. Unchanged items come back as the local objects.
function merge3(base, local, remote, key, settle) {
  const lk = local.map(key), rk = remote.map(key);
  const inLocal = new Map(matches(base, lk)), inRemote = new Map(matches(base, rk));
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const out = [];
  let b = 0, l = 0, r = 0;
  for (;;) {
    let i = b;
    while (i < base.length && !(inLocal.has(i) && inRemote.has(i))) i++;      // the next entry nobody touched
    const le = i < base.length ? inLocal.get(i) : local.length, re = i < base.length ? inRemote.get(i) : remote.length;
    const was = base.slice(b, i), mine = local.slice(l, le), theirs = remote.slice(r, re);
    const mk = lk.slice(l, le), tk = rk.slice(r, re);
    if (same(mk, was)) out.push(...theirs);
    else if (same(tk, was) || same(mk, tk)) out.push(...mine);
    else out.push(...settle(was, mine, theirs));
    if (i >= base.length) return out;
    out.push(local[le]);
    b = i + 1; l = le + 1; r = re + 1;
  }
}

// Both sides changed the same stretch. What only one side touched becomes what that side made of it;
// what both rewrote is kept in both versions, so nobody's words or pictures are dropped.
const keepBoth = (key) => (was, mine, theirs) => {
  const before = new Set(was), here = new Set(mine.map(key)), there = new Set(theirs.map(key));
  const added = theirs.filter((item) => !before.has(key(item)) && !here.has(key(item)));
  const out = [];
  let placed = false;
  for (const item of mine) {
    if (!before.has(key(item)) || there.has(key(item))) { out.push(item); continue; }
    // Untouched here, changed or deleted there: their version takes its place.
    if (!placed) { out.push(...added); placed = true; }
  }
  return placed ? out : [...out, ...added];
};

// Photos are compared without their width: adding or taking out one changes the width of the whole row.
const widthOf = (key) => /^\s*<div class="([^"]*)"/.exec(key)?.[1] || '';
const noWidth = (key) => key.replace(/^(\s*<div class=")[^"]*"/, '$1"');

function mergeRow(start, mine, theirs) {
  const key = (t) => noWidth(tileKey(t));
  const tiles = merge3(start.map(noWidth), mine.tiles, theirs.tiles, key, keepBoth(key));
  const plain = (list) => list.filter((cls) => cls !== 'col45');
  const was = start.map(widthOf), here = mine.tiles.map((t) => t.cls), there = theirs.tiles.map((t) => t.cls);
  // The usual width for that many photos, unless someone chose another one.
  const chosen = [here, there].find((list) => plain(list).some((cls) => cls !== classFor(list.length)) && plain(list)[0] !== plain(was)[0])
    || (plain(was).some((cls) => cls !== classFor(was.length)) ? was : null);
  const cls = (chosen && plain(chosen)[0]) || classFor(tiles.length);
  return { ...mine, tiles: tiles.map((t) => (t.cls === 'col45' || t.cls === cls ? t : { ...t, cls })) };
}

export function mergeBlocks(base, local, remote) {
  // Empty rows are only in this window, never in the folder. Compared along with the rest they would make
  // the row next to them look changed here, and bring back what someone else changed or deleted.
  const isEmpty = (b) => b.type === 'row' && !b.tiles.length;
  const filled = local.filter((b) => !isEmpty(b));
  const out = merge3(base.map((b) => b.key), filled, remote, blockKey, (was, mine, theirs) => {
    // One photo row that both changed (each added a picture, say): combine it picture by picture.
    const start = was.length === 1 ? base.find((b) => b.key === was[0]) : null;
    if (start?.tiles && mine.length === 1 && theirs.length === 1 && mine[0].type === 'row' && theirs[0].type === 'row') {
      return [mergeRow(start.tiles, mine[0], theirs[0])];
    }
    return keepBoth(blockKey)(was, mine, theirs);
  });
  // Put the empty rows back beside a neighbour that is still there.
  const place = (b) => (b ? out.findIndex((x) => x.id === b.id) : -1);
  local.forEach((b, i) => {
    if (!isEmpty(b)) return;
    const before = place(local[i - 1]), after = place(local[i + 1]);
    let at = before >= 0 ? before + 1 : after;
    for (let j = i - 2; at < 0 && j >= 0; j--) if (place(local[j]) >= 0) at = place(local[j]) + 1;
    out.splice(Math.max(at, 0), 0, b);
  });
  return out;
}
