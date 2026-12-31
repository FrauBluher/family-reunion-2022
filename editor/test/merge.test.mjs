// node editor/test/merge.test.mjs — how two people's changes to one letter are combined.
import { mergeBlocks, baseOf, blockKey } from '../js/letter.js';

let failed = 0;
const check = (ok, label, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : `\n         ${detail}`}`); if (!ok) failed++; };
const p = (html) => ({ id: `p${html}`, type: 'p', html, align: '', cls: '' });
const tile = (src) => ({ id: src, cls: 'col3', src, href: src, pos: '', zoom: 1, alt: '' });
const row = (...srcs) => ({ id: `r${srcs.join()}`, type: 'row', center: false, wrap: false, tiles: srcs.map(tile) });
const show = (blocks) => blocks.map((b) => (b.type === 'p' ? b.html : `[${b.tiles.map((t) => t.src).join(' ')}]`)).join(' | ');
const merged = (base, local, remote) => show(mergeBlocks(baseOf(base), local, remote));
const is = (got, want, label) => check(got === want, label, `got  ${got}\n         want ${want}`);

const start = [p('date'), p('dear'), p('one'), row('a', 'b'), p('bye')];
is(merged(start, start, start), 'date | dear | one | [a b] | bye', 'nothing changed: nothing changes');
is(merged(start, start, [p('date'), p('dear'), p('one, edited'), row('a', 'b'), p('bye')]), 'date | dear | one, edited | [a b] | bye', 'their edit arrives when this side changed nothing');
is(merged(start, [p('date'), p('dear!'), p('one'), row('a', 'b'), p('bye')], start), 'date | dear! | one | [a b] | bye', 'this side’s edit stays when they changed nothing');
is(merged(start, [p('date'), p('dear!'), p('one'), row('a', 'b'), p('bye')], [p('date'), p('dear'), p('one'), row('a', 'b'), p('two'), p('bye')]),
  'date | dear! | one | [a b] | two | bye', 'edits to different paragraphs are both kept');
is(merged(start, [p('date'), p('dear'), row('a', 'b'), p('bye')], [p('date'), p('dear'), p('one'), row('a', 'b'), row('c'), p('bye')]),
  'date | dear | [a b] | [c] | bye', 'a paragraph deleted here and a row added there');
is(merged(start, [p('date'), p('dear'), p('one'), row('a', 'b', 'mine'), p('bye')], [p('date'), p('dear'), p('one'), row('theirs', 'a', 'b'), p('bye')]),
  'date | dear | one | [theirs a b mine] | bye', 'two people adding to the same photo row keep both pictures');
is(merged(start, [p('date'), p('dear'), p('one'), row('b'), p('bye')], [p('date'), p('dear'), p('one'), row('a', 'b', 'c'), p('bye')]),
  'date | dear | one | [b c] | bye', 'a picture taken out here stays out while their new one arrives');
is(merged(start, [p('date'), p('dear'), p('one, my way'), row('a', 'b'), p('bye')], [p('date'), p('dear'), p('one, their way'), row('a', 'b'), p('bye')]),
  'date | dear | one, my way | one, their way | [a b] | bye', 'the same paragraph edited by both keeps both versions, so no words are lost');
is(merged(start, [p('date'), p('dear'), p('one'), row('a', 'b'), { id: 'e', type: 'row', center: false, wrap: false, tiles: [] }, p('bye')], [p('date'), p('dear'), p('one'), row('a', 'b'), p('bye'), p('ps')]),
  'date | dear | one | [a b] | [] | bye | ps', 'an empty row waiting for photos here survives their change');
// An empty row exists only in the window that made it; it must not make its neighbours look changed.
const empty = { ...row(), id: 'empty' };
const waiting = (where) => [p('date'), p('dear'), p('one'), ...(where === 'before' ? [empty] : []), row('a', 'b'), ...(where === 'after' ? [empty] : []), p('bye')];
is(merged(start, waiting('after'), [p('date'), p('dear'), p('one'), row('a'), p('bye')]), 'date | dear | one | [a] | [] | bye', 'a photo taken out there, next to an empty row here, does not bring the old row back');
is(merged(start, waiting('before'), [p('date'), p('dear'), p('one'), row('a'), p('bye')]), 'date | dear | one | [] | [a] | bye', 'the same with the empty row before it');
is(merged(start, waiting('after'), [p('date'), p('dear'), p('one'), p('bye')]), 'date | dear | one | [] | bye', 'a row deleted there, next to an empty row here, stays deleted');
is(merged(start, [p('date'), p('dear'), p('one'), empty, p('bye')], [p('date'), p('dear'), p('one'), row('a', 'b'), p('ps'), p('bye')]), 'date | dear | one | [] | ps | bye', 'a row emptied here stays empty when they add a paragraph after it');
const two = [p('date'), row('a', 'b'), row('c', 'd'), p('bye')];
is(merged(two, [p('date'), row('a'), row('c', 'd'), p('bye')], [p('date'), row('a', 'b'), row('c'), p('bye')]), 'date | [a] | [c] | bye', 'neighbouring rows changed by two people: neither is doubled');
is(merged(two, [p('date'), row('c', 'd'), p('bye')], [p('date'), row('a', 'b'), row('c'), p('bye')]), 'date | [c] | bye', 'a row deleted here and its neighbour changed there');
is(merged(two, [p('date'), row('a', 'b'), p('new'), row('c', 'd'), p('bye')], [p('date'), row('a'), row('c', 'd'), p('bye')]), 'date | [a] | [new] | [c d] | bye'.replace('[new]', 'new'), 'a paragraph added here beside a row changed there');
const sized = (cls, ...srcs) => ({ ...row(...srcs), tiles: srcs.map((x) => ({ ...tile(x), cls })) });
const resized = mergeBlocks(baseOf([sized('col4', 'a', 'b', 'c', 'd')]), [sized('col3', 'a', 'b', 'c')], [sized('col5', 'a', 'b', 'c', 'd', 'e')]);
is(show(resized), '[a b c e]', 'one takes a photo out while another adds one: no photo is doubled though all change width');
check(resized[0].tiles.every((x) => x.cls === 'col4'), 'and the row gets the width for its new number of photos', JSON.stringify(resized[0].tiles.map((x) => x.cls)));
const mine = [p('date'), p('dear'), p('one'), row('a', 'b'), p('bye')];
const out = mergeBlocks(baseOf(start), mine, [p('date'), p('dear'), p('one'), row('a', 'b'), p('new'), p('bye')]);
check(out[0] === mine[0] && out[3] === mine[3] && out[5] === mine[4], 'untouched blocks stay the very same objects, so the cursor and selection survive');
check(blockKey(row()) === 'row:empty', 'an empty row has a key of its own');

console.log(failed ? `\n${failed} FAILED` : '\nok');
process.exit(failed ? 1 : 0);
