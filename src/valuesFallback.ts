/** Helm values fallback support: coalesce, or, default, ternary — powered by templateAction parser. */

import {
  exprContainsValuesPathAt,
  locateTemplateAction,
  offsetInTemplateAction,
  parseTemplateAction,
  type TemplateExpr,
  valuesPathFromDotChain,
  valuesPathFromIndexCall,
} from './templateAction';

export type FallbackArg = { type: 'values'; path: string } | { type: 'literal'; value: string };

export interface DefaultInfo {
  path: string;
  defaultLiteral?: string;
  defaultPath?: string;
  /** Function/pipeline default (e.g. `randAlphaNum 8`); not a static literal or `.Values` ref */
  defaultIsExpression?: boolean;
}

function exprToFallbackArg(e: TemplateExpr): FallbackArg | null {
  const fromIndex = valuesPathFromIndexCall(e);
  if (fromIndex !== null) return { type: 'values', path: fromIndex };
  if (e.type === 'dotChain') {
    const p = valuesPathFromDotChain(e);
    return p ? { type: 'values', path: p } : null;
  }
  if (e.type === 'literal') return { type: 'literal', value: e.value };
  return null;
}

function infoFromPipeDefault(
  callNode: Extract<TemplateExpr, { type: 'call' }>,
  pathStr: string
): DefaultInfo | null {
  if (callNode.name.toLowerCase() !== 'default') return null;
  if (callNode.args.length < 1) return null;
  const a0 = callNode.args[0];
  if (a0.type === 'literal') return { path: pathStr, defaultLiteral: a0.value };
  if (a0.type === 'dotChain') {
    const p = valuesPathFromDotChain(a0);
    if (p) return { path: pathStr, defaultPath: p };
    return { path: pathStr, defaultIsExpression: true };
  }
  return { path: pathStr, defaultIsExpression: true };
}

function directDefaultInfo(
  call: Extract<TemplateExpr, { type: 'call' }>,
  pathStr: string,
  offset: number
): DefaultInfo | null {
  if (call.name.toLowerCase() !== 'default') return null;
  const pathArgIdx = call.args.findIndex((a) => exprContainsValuesPathAt(a, pathStr, offset));
  if (pathArgIdx < 0) return null;
  const dvCandidates = call.args.filter((_, j) => j !== pathArgIdx);
  if (dvCandidates.length === 0) return null;
  const dv = dvCandidates[0];
  if (dv.type === 'literal') return { path: pathStr, defaultLiteral: dv.value };
  if (dv.type === 'dotChain') {
    const p = valuesPathFromDotChain(dv);
    if (p) return { path: pathStr, defaultPath: p };
    return { path: pathStr, defaultIsExpression: true };
  }
  return { path: pathStr, defaultIsExpression: true };
}

function parseAst(line: string, charOffset: number): { ast: TemplateExpr; offset: number } | null {
  const loc = locateTemplateAction(line, charOffset);
  if (!loc) return null;
  try {
    const ast = parseTemplateAction(loc.inner, 0);
    return { ast, offset: offsetInTemplateAction(loc, charOffset) };
  } catch {
    return null;
  }
}

function pipelineStages(ast: TemplateExpr): TemplateExpr[] {
  return ast.type === 'pipeline' ? ast.stages : [ast];
}

/** Parse default expression: `default "x" .Values.foo`, `.Values.foo | default "x"`, nested parens, chained `| default`. */
export function parseDefault(line: string, pathStr: string, charOffset: number): DefaultInfo | null {
  const parsed = parseAst(line, charOffset);
  if (!parsed) return null;
  const { ast, offset } = parsed;
  const stages = pipelineStages(ast);
  const idx = stages.findIndex((st) => exprContainsValuesPathAt(st, pathStr, offset));
  if (idx < 0) return null;

  if (idx < stages.length - 1) {
    const next = stages[idx + 1];
    if (next.type === 'call' && next.name.toLowerCase() === 'default') {
      return infoFromPipeDefault(next, pathStr);
    }
  }

  const st = stages[idx];
  if (st.type === 'call' && st.name.toLowerCase() === 'default') {
    return directDefaultInfo(st, pathStr, offset);
  }
  return null;
}

export type FallbackContext =
  | { type: 'coalesce'; args: FallbackArg[] }
  | { type: 'or'; args: FallbackArg[] }
  | { type: 'default'; info: DefaultInfo }
  | { type: 'ternary'; info: TernaryInfo };

/** Single parse to detect which fallback construct (if any) contains pathStr at charOffset. */
export function getFallbackContext(
  line: string,
  pathStr: string,
  charOffset: number
): FallbackContext | null {
  const parsed = parseAst(line, charOffset);
  if (!parsed) return null;
  const { ast, offset } = parsed;
  const stages = pipelineStages(ast);
  const head = stages[0];
  if (head.type !== 'call') {
    const defaultInfo = parseDefault(line, pathStr, charOffset);
    return defaultInfo ? { type: 'default', info: defaultInfo } : null;
  }

  const fn = head.name.toLowerCase();
  if (fn === 'coalesce' || fn === 'or') {
    const pathCallIdx = head.args.findIndex((a) => exprContainsValuesPathAt(a, pathStr, offset));
    if (pathCallIdx >= 0) {
      const flat: FallbackArg[] = [];
      for (const a of head.args) {
        const fa = exprToFallbackArg(a);
        if (fa) flat.push(fa);
      }
      let pathFlatIdx = -1;
      let f = 0;
      for (let i = 0; i < head.args.length; i++) {
        if (exprToFallbackArg(head.args[i])) {
          if (i === pathCallIdx) pathFlatIdx = f;
          f++;
        }
      }
      if (pathFlatIdx >= 0 && flat.length >= 2 && pathFlatIdx < flat.length - 1) {
        return fn === 'coalesce' ? { type: 'coalesce', args: flat } : { type: 'or', args: flat };
      }
    }
  }

  if (fn === 'ternary' && head.args.length === 3) {
    const pathCallIdx = head.args.findIndex((a) => exprContainsValuesPathAt(a, pathStr, offset));
    if (pathCallIdx < 0) return null;
    const t0 = exprToFallbackArg(head.args[0]);
    const t1 = exprToFallbackArg(head.args[1]);
    const t2 = exprToFallbackArg(head.args[2]);
    if (t0 && t1 && t2) {
      return {
        type: 'ternary',
        info: { thenArg: t0, elseArg: t1, conditionArg: t2 },
      };
    }
    return null;
  }

  const defaultInfo = parseDefault(line, pathStr, charOffset);
  return defaultInfo ? { type: 'default', info: defaultInfo } : null;
}

/**
 * Returns true if path has a fallback that fully suppresses missing-value concerns
 * (coalesce, or, static default, ternary). Expression defaults (`| default (foo 1)`)
 * return false so diagnostics can show an optional (info-level) hint.
 */
export function hasValuesFallback(line: string, pathStr: string, charOffset: number): boolean {
  const ctx = getFallbackContext(line, pathStr, charOffset);
  if (!ctx) return false;
  if (ctx.type === 'default' && ctx.info.defaultIsExpression) return false;
  return true;
}

/** Missing key is optional: template uses a non-literal default (function call, include, etc.). */
export function hasExpressionStyleDefault(line: string, pathStr: string, charOffset: number): boolean {
  const info = parseDefault(line, pathStr, charOffset);
  return info?.defaultIsExpression === true;
}

export function evaluateDefault(
  info: DefaultInfo,
  resolved: Record<string, unknown>,
  getValueAtPath: (obj: Record<string, unknown>, path: string) => unknown
): unknown {
  const val = getValueAtPath(resolved, info.path);
  if (!isEmpty(val)) return val;
  if (info.defaultLiteral !== undefined) return info.defaultLiteral;
  if (info.defaultPath !== undefined) return getValueAtPath(resolved, info.defaultPath);
  return undefined;
}

/** Helm/Go "empty": nil, false, 0, "", [], {}. */
export function isEmpty(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (val === false) return true;
  if (typeof val === 'number' && val === 0) return true;
  if (typeof val === 'string' && val === '') return true;
  if (Array.isArray(val) && val.length === 0) return true;
  if (typeof val === 'object' && Object.keys(val as object).length === 0) return true;
  return false;
}

export function evaluateCoalesce(
  args: FallbackArg[],
  resolved: Record<string, unknown>,
  getValueAtPath: (obj: Record<string, unknown>, path: string) => unknown
): unknown {
  for (const arg of args) {
    if (arg.type === 'literal') return arg.value;
    const val = getValueAtPath(resolved, arg.path);
    if (!isEmpty(val)) return val;
  }
  return undefined;
}

export interface TernaryInfo {
  thenArg: FallbackArg;
  elseArg: FallbackArg;
  conditionArg: FallbackArg;
}

function evalArg(
  arg: FallbackArg,
  resolved: Record<string, unknown>,
  getValueAtPath: (obj: Record<string, unknown>, path: string) => unknown
): unknown {
  if (arg.type === 'literal') return arg.value;
  return getValueAtPath(resolved, arg.path);
}

function isTruthy(val: unknown): boolean {
  return !isEmpty(val);
}

export function evaluateTernary(
  info: TernaryInfo,
  resolved: Record<string, unknown>,
  getValueAtPath: (obj: Record<string, unknown>, path: string) => unknown
): unknown {
  const cond = evalArg(info.conditionArg, resolved, getValueAtPath);
  return isTruthy(cond)
    ? evalArg(info.thenArg, resolved, getValueAtPath)
    : evalArg(info.elseArg, resolved, getValueAtPath);
}
