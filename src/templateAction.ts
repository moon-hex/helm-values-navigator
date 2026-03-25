/**
 * Parse a single Helm template action: inner text between `{{` and `}}` (no braces).
 * Supports pipelines (`|`), calls, dotted roots (`.Values.x`, `$.Values.x`), bare `.`, literals, `$var`, parens, and static `index .Values "k" …`.
 * Not a full Go text/template implementation — unknown constructs are still parseable where possible.
 */

export type Span = { start: number; end: number };

export type TemplateExpr =
  | { type: 'pipeline'; stages: TemplateExpr[]; span: Span }
  | { type: 'dotChain'; segments: string[]; span: Span }
  | { type: 'dot'; span: Span }
  | { type: 'literal'; value: string; quote: '"' | "'"; span: Span }
  | { type: 'number'; value: number; span: Span }
  | { type: 'ident'; name: string; span: Span }
  | { type: 'var'; name: string; span: Span }
  | { type: 'call'; name: string; args: TemplateExpr[]; span: Span }
  | { type: 'paren'; inner: TemplateExpr; span: Span };

export type TemplateActionLocation = {
  /** Raw inner slice (no `{{` / `}}`, optional `-` stripped). */
  inner: string;
  /** Index in `line` where `inner` starts. */
  innerStart: number;
};

/**
 * Find the template action on `line` that contains `charOffset` (0-based index in line).
 */
export function locateTemplateAction(line: string, charOffset: number): TemplateActionLocation | null {
  const openIdx = line.lastIndexOf('{{', charOffset);
  if (openIdx < 0) return null;
  const closeIdx = line.indexOf('}}', openIdx);
  if (closeIdx < 0 || charOffset > closeIdx + 1) return null;

  let start = openIdx + 2;
  if (line[start] === '-') start++;
  let end = closeIdx;
  if (line[end - 1] === '-') end--;

  const inner = line.slice(start, end);
  const innerStart = start;
  if (charOffset < innerStart || charOffset > innerStart + inner.length) return null;

  return { inner, innerStart };
}

export function offsetInTemplateAction(loc: TemplateActionLocation, charOffset: number): number {
  return charOffset - loc.innerStart;
}

/** Every `{{ … }}` on a line (naive pairing); `innerStart` is 0-based index in `line`. */
export function listTemplateActionsInLine(line: string): TemplateActionLocation[] {
  const out: TemplateActionLocation[] = [];
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const openIdx = line.indexOf('{{', searchFrom);
    if (openIdx < 0) break;
    const closeIdx = line.indexOf('}}', openIdx);
    if (closeIdx < 0) break;
    let innerStart = openIdx + 2;
    if (line[innerStart] === '-') innerStart++;
    let end = closeIdx;
    if (line[end - 1] === '-') end--;
    const inner = line.slice(innerStart, end);
    out.push({ inner, innerStart });
    searchFrom = closeIdx + 2;
  }
  return out;
}

/** Split on `|` at depth 0 (respect strings and parens). */
export function splitPipelineSegments(source: string): { text: string; start: number }[] {
  const out: { text: string; start: number }[] = [];
  let depth = 0;
  let inStr: '"' | "'" | null = null;
  let segStart = 0;

  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inStr) {
      if (c === '\\' && i + 1 < source.length) {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    if (c === '(') {
      depth++;
      continue;
    }
    if (c === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (c === '|' && depth === 0) {
      const raw = source.slice(segStart, i);
      const lead = raw.match(/^\s*/)?.[0].length ?? 0;
      const trail = raw.match(/\s*$/)?.[0].length ?? 0;
      const text = raw.slice(lead, raw.length - trail);
      const start = segStart + lead;
      if (text.length > 0) out.push({ text, start });
      segStart = i + 1;
    }
  }
  const raw = source.slice(segStart);
  const lead = raw.match(/^\s*/)?.[0].length ?? 0;
  const trail = raw.match(/\s*$/)?.[0].length ?? 0;
  const text = raw.slice(lead, raw.length - trail);
  const start = segStart + lead;
  if (text.length > 0) out.push({ text, start });
  return out;
}

class Parser {
  private pos = 0;

  constructor(
    private readonly source: string,
    private readonly base: number
  ) {}

  private span(s0: number, s1: number): Span {
    return { start: this.base + s0, end: this.base + s1 };
  }

  private peek(): string | undefined {
    return this.source[this.pos];
  }

  private eof(): boolean {
    return this.pos >= this.source.length;
  }

  private skipWs(): void {
    while (this.pos < this.source.length && /\s/.test(this.source[this.pos])) this.pos++;
  }

  private parseIdent(): string {
    const s0 = this.pos;
    const c = this.peek();
    if (!c || !/[a-zA-Z_]/.test(c)) {
      throw new Error(`Expected identifier at ${this.base + this.pos}`);
    }
    this.pos++;
    while (this.pos < this.source.length) {
      const ch = this.source[this.pos];
      if (/[a-zA-Z0-9_-]/.test(ch)) this.pos++;
      else break;
    }
    return this.source.slice(s0, this.pos);
  }

  private parseString(): TemplateExpr {
    const s0 = this.pos;
    const q = this.peek();
    if (q !== '"' && q !== "'") throw new Error('Expected string');
    this.pos++;
    let buf = '';
    while (this.pos < this.source.length) {
      const c = this.source[this.pos];
      if (c === '\\' && this.pos + 1 < this.source.length) {
        buf += this.source[this.pos + 1];
        this.pos += 2;
        continue;
      }
      if (c === q) {
        this.pos++;
        return {
          type: 'literal',
          value: buf,
          quote: q as '"' | "'",
          span: this.span(s0, this.pos),
        };
      }
      buf += c;
      this.pos++;
    }
    throw new Error('Unterminated string');
  }

  private parseNumber(): TemplateExpr {
    const s0 = this.pos;
    while (this.pos < this.source.length && /[0-9.]/.test(this.source[this.pos])) this.pos++;
    const raw = this.source.slice(s0, this.pos);
    const n = parseFloat(raw);
    if (Number.isNaN(n)) throw new Error('Bad number');
    return { type: 'number', value: n, span: this.span(s0, this.pos) };
  }

  /** `absSpanStart` is `$` when `dollarRoot`, else the leading `.` (same as `this.pos` at call). */
  private parseDotChainFromDot(absSpanStart: number, dollarRoot: boolean): TemplateExpr {
    const dotPos = this.pos;
    if (this.peek() !== '.') throw new Error('Expected .');
    this.pos++;
    const segments: string[] = [];
    segments.push(this.parseIdent());
    this.skipWs();
    while (this.peek() === '.') {
      this.pos++;
      this.skipWs();
      segments.push(this.parseIdent());
      this.skipWs();
    }
    const span0 = dollarRoot ? absSpanStart : dotPos;
    return { type: 'dotChain', segments, span: this.span(span0, this.pos) };
  }

  private parseParen(): TemplateExpr {
    const s0 = this.pos;
    if (this.peek() !== '(') throw new Error('Expected (');
    this.pos++;
    const innerStart = this.pos;
    let depth = 1;
    let inStr: '"' | "'" | null = null;
    while (this.pos < this.source.length && depth > 0) {
      const c = this.source[this.pos];
      if (inStr) {
        if (c === '\\' && this.pos + 1 < this.source.length) {
          this.pos += 2;
          continue;
        }
        if (c === inStr) inStr = null;
        this.pos++;
        continue;
      }
      if (c === '"' || c === "'") {
        inStr = c;
        this.pos++;
        continue;
      }
      if (c === '(') {
        depth++;
        this.pos++;
        continue;
      }
      if (c === ')') {
        depth--;
        this.pos++;
        continue;
      }
      this.pos++;
    }
    if (depth !== 0) throw new Error('Unbalanced paren');
    const innerSlice = this.source.slice(innerStart, this.pos - 1);
    const innerAst = parseTemplateAction(innerSlice, this.base + innerStart);
    return { type: 'paren', inner: innerAst, span: this.span(s0, this.pos) };
  }

  /**
   * One argument / expression unit: dot chain, literal, var, paren, number, or identifier[-with-args] (call).
   */
  parseExpr(): TemplateExpr {
    this.skipWs();
    const s0 = this.pos;
    if (this.eof()) throw new Error('Unexpected end');

    const c = this.peek()!;
    if (c === '.') {
      const dotPos = this.pos;
      const nextC = this.source[this.pos + 1];
      if (nextC === undefined || !/[a-zA-Z_]/.test(nextC)) {
        this.pos++;
        return { type: 'dot', span: this.span(dotPos, this.pos) };
      }
      return this.parseDotChainFromDot(dotPos, false);
    }
    if (c === '"' || c === "'") {
      return this.parseString();
    }
    if (c === '$') {
      this.pos++;
      if (this.peek() === '.') {
        return this.parseDotChainFromDot(s0, true);
      }
      const name = this.parseIdent();
      return { type: 'var', name, span: this.span(s0, this.pos) };
    }
    if (c === '(') {
      return this.parseParen();
    }
    if (/[0-9]/.test(c) && (c !== '.' || this.source[this.pos + 1] !== '.')) {
      return this.parseNumber();
    }

    const id = this.parseIdent();
    this.skipWs();
    if (this.eof() || this.peek() === ')') {
      return { type: 'ident', name: id, span: this.span(s0, this.pos) };
    }
    const args: TemplateExpr[] = [];
    while (!this.eof() && this.peek() !== ')') {
      args.push(this.parseExpr());
      this.skipWs();
    }
    return { type: 'call', name: id, args, span: this.span(s0, this.pos) };
  }
}

/**
 * Parse inner template action text (content between `{{` and `}}`).
 * @param base — character offset in the containing document/line where `source[0]` sits (for spans).
 */
export function parseTemplateAction(source: string, base = 0): TemplateExpr {
  const segs = splitPipelineSegments(source);
  if (segs.length === 0) {
    return { type: 'ident', name: '', span: { start: base, end: base } };
  }
  const stages = segs.map(({ text, start }) => {
    const p = new Parser(text, base + start);
    return p.parseExpr();
  });
  if (stages.length === 1) return stages[0];
  return {
    type: 'pipeline',
    stages,
    span: { start: base, end: base + source.length },
  };
}

export function valuesPathFromDotChain(e: TemplateExpr): string | null {
  if (e.type !== 'dotChain') return null;
  if (e.segments[0] !== 'Values' || e.segments.length < 2) return null;
  return e.segments.slice(1).join('.');
}

/**
 * Static `index` into Values: `index .Values "a"`, `index .Values.foo "bar"`, `index $.Values "x"`.
 * All key arguments must be string literals.
 */
export function valuesPathFromIndexCall(e: TemplateExpr): string | null {
  if (e.type !== 'call' || e.name.toLowerCase() !== 'index') return null;
  if (e.args.length < 2) return null;
  const mapArg = e.args[0];
  if (mapArg.type !== 'dotChain' || mapArg.segments[0] !== 'Values') return null;
  const baseParts = mapArg.segments.slice(1);
  const keyParts: string[] = [];
  for (let i = 1; i < e.args.length; i++) {
    const a = e.args[i];
    if (a.type !== 'literal') return null;
    keyParts.push(a.value);
  }
  const base = baseParts.join('.');
  const suffix = keyParts.join('.');
  if (base === '') return suffix || null;
  return suffix ? `${base}.${suffix}` : base;
}

/** Collect `.Values` paths (dot chains and static `index` calls) for diagnostics / scanning. */
export function collectValuesPathsFromExpr(
  e: TemplateExpr,
  out: { path: string; span: Span }[] = []
): { path: string; span: Span }[] {
  switch (e.type) {
    case 'dot':
      break;
    case 'dotChain': {
      const p = valuesPathFromDotChain(e);
      if (p !== null) out.push({ path: p, span: e.span });
      break;
    }
    case 'literal':
    case 'number':
    case 'ident':
    case 'var':
      break;
    case 'call': {
      if (e.name.toLowerCase() === 'index') {
        const ip = valuesPathFromIndexCall(e);
        if (ip !== null) out.push({ path: ip, span: e.span });
      }
      for (const a of e.args) collectValuesPathsFromExpr(a, out);
      break;
    }
    case 'paren':
      collectValuesPathsFromExpr(e.inner, out);
      break;
    case 'pipeline':
      for (const s of e.stages) collectValuesPathsFromExpr(s, out);
      break;
  }
  return out;
}

/** Parse `{{ … }}` on lines that mention `index` and `.Values` (cheap filter); used with regex scanning. */
export function collectParsedValuesPathsFromTemplateText(text: string): { path: string; span: Span }[] {
  const out: { path: string; span: Span }[] = [];
  const lines = text.split('\n');
  let lineOffset = 0;
  for (const line of lines) {
    if (line.includes('index') && line.includes('.Values')) {
      for (const { inner, innerStart } of listTemplateActionsInLine(line)) {
        try {
          const ast = parseTemplateAction(inner, lineOffset + innerStart);
          collectValuesPathsFromExpr(ast, out);
        } catch {
          /* ignore */
        }
      }
    }
    lineOffset += line.length + 1;
  }
  return out;
}

/** True if `offset` (in same coordinates as node spans) lies inside a `.Values.<pathStr>` segment. */
export function exprContainsValuesPathAt(
  expr: TemplateExpr,
  pathStr: string,
  offset: number
): boolean {
  if (expr.type === 'dotChain') {
    const p = valuesPathFromDotChain(expr);
    if (p === pathStr && offset >= expr.span.start && offset < expr.span.end) return true;
    return false;
  }
  if (expr.type === 'dot') {
    return false;
  }
  if (expr.type === 'call') {
    if (expr.name.toLowerCase() === 'index') {
      const p = valuesPathFromIndexCall(expr);
      if (p === pathStr && offset >= expr.span.start && offset < expr.span.end) return true;
    }
    return expr.args.some((a) => exprContainsValuesPathAt(a, pathStr, offset));
  }
  if (expr.type === 'paren') {
    return exprContainsValuesPathAt(expr.inner, pathStr, offset);
  }
  if (expr.type === 'pipeline') {
    return expr.stages.some((s) => exprContainsValuesPathAt(s, pathStr, offset));
  }
  return false;
}
