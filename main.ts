// Fastest Nested JSON Flattener to Dotted CSV
//
// Reads the single /input/<id>.in file (a JSON array of objects),
// flattens nested plain objects into dotted column names, keeps
// arrays as compact JSON text, and writes /output/<id>.out as CSV:
// header of all column names sorted in JavaScript's default string
// order, one line per input row in input order, LF line ends, a
// field quoted exactly when it holds a comma, quote, LF or CR
// (inner quotes doubled), null/missing as empty cells.
//
// Speed notes: JSON.parse does the decoding natively. Column
// identity is resolved through a trie keyed by the individual keys
// on the path, so a leaf never builds or hashes its full dotted
// name; the full name is built once, when a trie node is created,
// and a registry keyed by that name unifies a dotted key such as
// "a.b" with the nested path a -> b (both name column a.b).
// Cells are stored in two flat arrays (column index, text) with a
// start offset per row. Sparse rows emit runs of commas between
// their few cells; dense rows fill a reused line array and join.
// Output is written in pieces as it is built. Plain CommonJS
// require keeps Node's module loading on the fast path.

const { closeSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } = require('node:fs');

const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const files = readdirSync(inDir);
let inName = files[0];
if (inName === undefined || !inName.endsWith('.in')) {
  inName = '';
  for (const f of files) {
    if (f.endsWith('.in')) { inName = f; break; }
  }
}
const rows = JSON.parse(readFileSync(inDir + '/' + inName, 'utf8'));

const NEEDS_QUOTE = /[",\n\r]/;
function esc(s) {
  return NEEDS_QUOTE.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

// Column registry: full dotted name -> column index.
const colIndex = Object.create(null);
const colNames = [];
// Trie of key paths. Node: c = children by key, n = full dotted
// name of the path, i = column index once used as a leaf (-1 yet).
const root = { c: Object.create(null), n: '', i: -1 };

const idxs = [];
const cells = [];
const starts = new Int32Array(rows.length + 1);

function walk(obj, node) {
  if (node.c === null) node.c = Object.create(null);
  for (const k in obj) {
    let child = node.c[k];
    if (child === undefined) {
      child = node.c[k] = {
        c: null,
        n: node.n === '' ? k : node.n + '.' + k,
        i: -1,
      };
    }
    const v = obj[k];
    const t = typeof v;
    let cell;
    if (t === 'string') cell = esc(v);
    else if (t === 'number') cell = '' + v;
    else if (t === 'boolean') cell = v ? 'true' : 'false';
    else if (v === null) cell = '';
    else if (Array.isArray(v)) {
      // JSON text holds no raw LF/CR, so only a comma or a quote
      // can force CSV quoting here.
      const s = JSON.stringify(v);
      cell = s.indexOf(',') >= 0 || s.indexOf('"') >= 0
        ? '"' + s.replaceAll('"', '""') + '"' : s;
    }
    else { walk(v, child); continue; }
    if (child.i < 0) {
      let idx = colIndex[child.n];
      if (idx === undefined) {
        idx = colNames.length;
        colIndex[child.n] = idx;
        colNames.push(child.n);
      }
      child.i = idx;
    }
    idxs.push(child.i);
    cells.push(cell);
  }
}

for (let r = 0; r < rows.length; r++) {
  starts[r] = idxs.length;
  walk(rows[r], root);
}
starts[rows.length] = idxs.length;

const sorted = colNames.slice().sort();
const ncols = sorted.length;
const pos = new Int32Array(ncols);
for (let i = 0; i < ncols; i++) pos[colIndex[sorted[i]]] = i;

mkdirSync(outDir, { recursive: true });
const fd = openSync(outDir + '/' + inName.slice(0, -3) + '.out', 'w');
let buf = sorted.map(esc).join(',') + '\n';
const line = new Array(ncols).fill('');
for (let r = 0; r < rows.length; r++) {
  const start = starts[r];
  const end = starts[r + 1];
  if ((end - start) * 4 < ncols) {
    // Sparse row: insertion-sort its few cells by column position
    // in place, then emit runs of commas between them instead of
    // filling and joining a mostly-empty line array.
    for (let j = start + 1; j < end; j++) {
      const idx = idxs[j];
      const cell = cells[j];
      const p = pos[idx];
      let m = j - 1;
      while (m >= start && pos[idxs[m]] > p) {
        idxs[m + 1] = idxs[m];
        cells[m + 1] = cells[m];
        m--;
      }
      idxs[m + 1] = idx;
      cells[m + 1] = cell;
    }
    let s = '';
    let prev = -1;
    for (let j = start; j < end; j++) {
      const p = pos[idxs[j]];
      s += ','.repeat(prev < 0 ? p : p - prev) + cells[j];
      prev = p;
    }
    s += ','.repeat(prev < 0 ? (ncols > 0 ? ncols - 1 : 0) : ncols - 1 - prev);
    buf += s + '\n';
  } else {
    for (let j = start; j < end; j++) line[pos[idxs[j]]] = cells[j];
    buf += line.join(',') + '\n';
    for (let j = start; j < end; j++) line[pos[idxs[j]]] = '';
  }
  if (buf.length > 262144) { writeSync(fd, buf); buf = ''; }
}
if (buf !== '') writeSync(fd, buf);
closeSync(fd);
