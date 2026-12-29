// A letter page as data: read the HTML into blocks, write blocks back as HTML.
// The HTML page is the only source of truth; there is no separate save format.
//
// blocks:
//   { type: 'p',   html, align, cls }
//   { type: 'row', center, wrap, tiles: [{ cls, src, href, pos, alt }] }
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
    const pos = /object-position\s*:\s*([^;]+)/i.exec(img.getAttribute('style') || '');
    tiles.push({
      id: uid(),
      cls: child.getAttribute('class') || 'col4',
      src: img.getAttribute('src') || '',
      href: a ? a.getAttribute('href') || '' : '',
      pos: pos ? pos[1].trim() : '',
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

export function tileHtml(t) {
  const style = t.pos ? ` style="object-position: ${esc(t.pos)};"` : '';
  if (isVideoPath(t.src)) {
    const label = t.alt ? ` aria-label="${esc(t.alt)}"` : '';
    return `        <div class="${esc(t.cls)}">\n            <video${style} src="${esc(t.src)}"${label} autoplay loop muted playsinline></video>\n        </div>`;
  }
  const alt = t.alt ? ` alt="${esc(t.alt)}"` : '';
  const img = `<img${style} src="${esc(t.src)}"${alt} loading="lazy">`;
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

export function generateLetter({ title = 'Sarah and Pavlo', blocks }) {
  return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>${esc(title)}</title>
    <link rel="stylesheet" href="letters.css">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ${NO_ROBOTS}
</head>
<body>
    <div id="content">
    <div class="row">
    </div>
${blocks.filter((b) => b.type !== 'row' || b.tiles.length).map(blockHtml).join('\n\n')}

    </div>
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
