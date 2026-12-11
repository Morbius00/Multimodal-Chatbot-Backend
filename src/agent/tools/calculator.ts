import type { Tool } from '../types';

/**
 * Small recursive-descent expression evaluator. No eval()/Function(): only
 * numbers, + - * / % ^, parentheses and a whitelist of math functions.
 */
const FUNCTIONS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs,
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2,
  exp: Math.exp, floor: Math.floor, ceil: Math.ceil, round: Math.round,
  min: Math.min, max: Math.max, pow: Math.pow,
};
const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

export function evaluate(input: string): number {
  const src = input.replace(/\s+/g, '').replace(/×/g, '*').replace(/÷/g, '/');
  if (!src) throw new Error('Empty expression');
  if (src.length > 500) throw new Error('Expression too long');
  let i = 0;

  const peek = () => src[i];
  const eat = (c: string) => (src[i] === c ? (i++, true) : false);

  function parseExpr(): number {
    let v = parseTerm();
    for (;;) {
      if (eat('+')) v += parseTerm();
      else if (eat('-')) v -= parseTerm();
      else return v;
    }
  }
  function parseTerm(): number {
    let v = parseUnary();
    for (;;) {
      if (eat('*')) v *= parseUnary();
      else if (eat('/')) v /= parseUnary();
      else if (eat('%')) v %= parseUnary();
      else return v;
    }
  }
  function parseUnary(): number {
    if (eat('-')) return -parseUnary();
    if (eat('+')) return parseUnary();
    return parsePower();
  }
  function parsePower(): number {
    const base = parseAtom();
    if (eat('^') || (peek() === '*' && src[i + 1] === '*' && (i += 2))) return Math.pow(base, parseUnary());
    return base;
  }
  function parseAtom(): number {
    if (eat('(')) {
      const v = parseExpr();
      if (!eat(')')) throw new Error('Missing closing parenthesis');
      return v;
    }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
    if (num) {
      i += num[0].length;
      return parseFloat(num[0]);
    }
    const id = /^[a-z_][a-z0-9_]*/i.exec(src.slice(i));
    if (id) {
      const name = id[0].toLowerCase();
      i += id[0].length;
      if (eat('(')) {
        const fn = FUNCTIONS[name];
        if (!fn) throw new Error(`Unknown function: ${name}`);
        const args: number[] = [];
        if (!eat(')')) {
          do args.push(parseExpr()); while (eat(','));
          if (!eat(')')) throw new Error('Missing closing parenthesis');
        }
        return fn(...args);
      }
      if (name in CONSTANTS) return CONSTANTS[name]!;
      throw new Error(`Unknown name: ${name}`);
    }
    throw new Error(`Unexpected "${peek() ?? 'end of input'}" at position ${i}`);
  }

  const result = parseExpr();
  if (i < src.length) throw new Error(`Unexpected "${src[i]}" at position ${i}`);
  if (!Number.isFinite(result)) throw new Error('Result is not a finite number');
  return result;
}

export const calculatorTool: Tool = {
  name: 'calculate',
  description:
    'Evaluate a math expression exactly. Use for arithmetic, percentages (write 15% of x as 0.15*x), unit maths, ' +
    'compound interest, or anything where a slip in mental maths would matter. Supports + - * / % (modulo) ^ ( ), pi, e, and functions ' +
    'sqrt, abs, sin, cos, tan, ln, log (base 10), log2, exp, floor, ceil, round, min, max, pow.',
  parameters: {
    type: 'object',
    properties: {
      expression: { type: 'string', description: 'e.g. "1200 * (1 + 0.07)^10" or "sqrt(2) * 0.15"' },
    },
    required: ['expression'],
  },
  label: () => 'Calculating',
  async run(args) {
    const expression = String(args.expression ?? '');
    try {
      const value = evaluate(expression);
      const pretty = Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(12)));
      return { output: { expression, result: pretty } };
    } catch (err) {
      return { output: { expression, error: (err as Error).message } };
    }
  },
};
