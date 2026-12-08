/**
 * HTML as plain text, for note texts the CRM scope reads (E2E finding B7).
 *
 * One left-to-right scan with `indexOf`, no backtracking regular expression
 * over the markup: the time grows linearly with the input, also for broken
 * HTML (thousands of unclosed `<p` made the first, regex-based version
 * quadratic: 4 s for 120 KB). Nothing is parsed into a DOM and nothing is
 * fetched: an `<img src>` or a link target goes with its tag.
 */

/** Elements whose content is no text: dropped with everything inside. */
const NON_TEXT_ELEMENTS: ReadonlySet<string> = new Set(['script', 'style', 'head', 'title', 'template', 'noscript']);

/** Opening or closing one of these ends a line. */
const BLOCK_ELEMENTS: ReadonlySet<string> = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'blockquote', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'thead', 'tbody', 'tr', 'hr',
]);

const TAG_NAME = /^\/?([a-zA-Z][a-zA-Z0-9]*)/;
/** A `<` that can start markup; any other `<` (`a < b`, `3<5`) is text. */
const MARKUP_START = /[a-zA-Z/!?]/;
const ENTITY = /&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;
const REPLACEMENT_CHARACTER = '\uFFFD';

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  shy: '',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  euro: '€',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  sect: '§',
  middot: '·',
  bull: '•',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
};

function decodeEntity(match: string, body: string): string {
  if (body.startsWith('#')) {
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : REPLACEMENT_CHARACTER;
  }
  return NAMED_ENTITIES[body] ?? match;
}

/** Text between tags: source line breaks are layout, as in a browser. */
function textOf(chunk: string): string {
  return chunk.replace(/\s+/g, ' ').replace(ENTITY, decodeEntity);
}

/** What a tag adds to the text: a line break, a list dash, a cell gap or nothing. */
function separatorOf(name: string, closing: boolean): string {
  if (name === 'br') return '\n';
  if (name === 'li') return closing ? '\n' : '\n- ';
  if ((name === 'td' || name === 'th') && closing) return ' ';
  return BLOCK_ELEMENTS.has(name) ? '\n' : '';
}

/**
 * The index after the end of the tag that starts at `lt` and of a non-text
 * element's content; `html.length` when it never ends (the rest is dropped).
 */
function skipTag(html: string, lower: string, lt: number, out: string[]): number {
  if (html.startsWith('<!--', lt)) {
    const end = html.indexOf('-->', lt + 4);
    return end === -1 ? html.length : end + 3;
  }
  const gt = html.indexOf('>', lt + 1);
  if (gt === -1) return html.length;
  const match = TAG_NAME.exec(html.slice(lt + 1, gt));
  if (match === null) return gt + 1; // <!DOCTYPE …>, <?xml …?>
  const name = (match[1] ?? '').toLowerCase();
  const closing = html[lt + 1] === '/';
  if (!closing && NON_TEXT_ELEMENTS.has(name)) {
    const close = lower.indexOf(`</${name}`, gt + 1);
    if (close === -1) return html.length;
    const closeEnd = html.indexOf('>', close);
    return closeEnd === -1 ? html.length : closeEnd + 1;
  }
  out.push(separatorOf(name, closing));
  return gt + 1;
}

/**
 * HTML as plain text: paragraphs, block elements and `<br>` become line
 * breaks, list items start with `- `, every tag is removed (script and style
 * with their content), entities are decoded, blanks are folded and empty
 * lines dropped. Broken HTML (an unclosed tag or comment, a stray `<`) gives
 * text, never an error.
 */
export function htmlToPlainText(html: string): string {
  // ASCII only: `toLowerCase` may change the length ('İ'), and the indices
  // of `lower` must be those of `html`.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(textOf(html.slice(i)));
      break;
    }
    out.push(textOf(html.slice(i, lt)));
    if (!MARKUP_START.test(html[lt + 1] ?? '')) {
      out.push('<');
      i = lt + 1;
      continue;
    }
    i = skipTag(html, lower, lt, out);
  }
  return out
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}
