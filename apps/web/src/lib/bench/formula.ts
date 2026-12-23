/**
 * #372 P3 规则校准：公式/格式等价归一（确定性、零依赖）。
 * 仅用于声明了 expected.formulaVariables 的样本（math-001..004、err-005）；其它样本保持字面匹配不变。
 * 支持：运算符变体（×✕✖·→*、÷∕→/、−–—→-、**→^）、上标（r²→r^2）、Unicode/全角、π、
 * 隐式乘法（ma→m*a、2πr、P(1+r)）、LaTeX 常见写法（\times \div \cdot \pi \left \right）、
 * JSON key/value 形态（{"S":"π * r * r"} 取 value 作候选表达式），再按**数值等价**（固定变量取值点比较）判定。
 * 注意：不做任何字符串级「放宽」，非公式样本（如 td-004 的 443/TLS 金标）完全不受影响。
 */
const SUPERSCRIPT_MAP: Record<string, string> = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-', '⁺': '+' };

export function normalizeFormulaText(text: string): string {
  let s = text;
  // 上标必须在 NFKC 之前处理（NFKC 会把 ² 拆成 2 丢失幂语义）
  s = s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+/g, run => `^${[...run].map(ch => SUPERSCRIPT_MAP[ch] ?? ch).join('')}`);
  s = s.normalize('NFKC');
  s = s
    .replace(/\\left|\\right/g, '')
    .replace(/\\times|\\cdot|\\ast/g, '*')
    .replace(/\\div/g, '/')
    .replace(/\\pi\b/g, 'π')
    .replace(/\\,/g, ' ')
    .replace(/\\boxed\s*\{([^{}]*)\}/g, '$1')
    .replace(/\*\*/g, '^')
    .replace(/[×✕✖·⋅∗]/g, '*')
    .replace(/[÷∕]/g, '/')
    .replace(/[−–—﹣]/g, '-')
    .replace(/[πΠ]/g, 'π');
  return s;
}

type Token = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string } | { t: 'lp' } | { t: 'rp' };

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i; while (j < src.length && /[0-9.]/.test(src[j]!)) j += 1;
      const raw = src.slice(i, j);
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`非法数字：${raw}`);
      tokens.push({ t: 'num', v: value }); i = j; continue;
    }
    if (/[A-Za-z_π]/.test(ch)) {
      let j = i; while (j < src.length && /[A-Za-z0-9_π]/.test(src[j]!)) j += 1;
      const raw = src.slice(i, j);
      if (raw === 'pi') tokens.push({ t: 'id', v: 'π' });
      else for (const single of raw) tokens.push({ t: 'id', v: single });
      i = j; continue;
    }
    if ('+-*/^'.includes(ch)) { tokens.push({ t: 'op', v: ch }); i += 1; continue; }
    if (ch === '(') { tokens.push({ t: 'lp' }); i += 1; continue; }
    if (ch === ')') { tokens.push({ t: 'rp' }); i += 1; continue; }
    throw new Error(`公式中出现不支持的字符：${ch}`);
  }
  return tokens;
}

type Node =
  | { k: 'num'; v: number }
  | { k: 'var'; name: string }
  | { k: 'neg'; a: Node }
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '^'; a: Node; b: Node };

export type ParsedFormula = { ast: Node; variables: string[] };

/** 解析公式右端（不含等号左侧），支持隐式乘法、幂（^ / ** 已归一为 ^）、一元负号、π。 */
export function parseFormula(expression: string, knownVariables: string[]): ParsedFormula {
  const tokens = tokenize(expression);
  let pos = 0;
  const vars = new Set(knownVariables);
  const peek = (): Token | undefined => tokens[pos];
  const startsPrimary = (token: Token | undefined): boolean => Boolean(token && (token.t === 'num' || token.t === 'id' || token.t === 'lp'));

  function resolveIdentifier(name: string): Node {
    if (name === 'pi' || name === 'π') return { k: 'var', name: 'π' };
    if (vars.has(name)) return { k: 'var', name };
    // 隐式乘法：ma → m*a；2πr 里的 πr → π*r；P(1+r) 的 P 是变量、括号由隐式乘处理
    const chars = [...name];
    if (chars.length > 1 && chars.every(ch => ch === 'π' || vars.has(ch))) {
      let node: Node = { k: 'var', name: chars[0]! };
      for (let index = 1; index < chars.length; index += 1) node = { k: 'bin', op: '*', a: node, b: { k: 'var', name: chars[index]! } };
      return node;
    }
    throw new Error(`未知变量：${name}`);
  }

  function parseExpr(): Node {
    let node = parseTerm();
    while (peek()?.t === 'op' && ((peek() as { v: string }).v === '+' || (peek() as { v: string }).v === '-')) {
      const op = (tokens[pos] as { t: 'op'; v: string }).v as '+' | '-';
      pos += 1;
      const right = parseTerm();
      node = { k: 'bin', op, a: node, b: right };
    }
    return node;
  }

  function parseTerm(): Node {
    let node = parseUnary();
    for (;;) {
      const token = peek();
      if (token?.t === 'op' && (token.v === '*' || token.v === '/')) {
        pos += 1;
        node = { k: 'bin', op: token.v, a: node, b: parseUnary() };
        continue;
      }
      // 隐式乘法：(a+b)h、2πr、π(…)、2(…)
      if (startsPrimary(token)) {
        node = { k: 'bin', op: '*', a: node, b: parseUnary() };
        continue;
      }
      break;
    }
    return node;
  }

  function parseUnary(): Node {
    const token = peek();
    if (token?.t === 'op' && token.v === '-') { pos += 1; return { k: 'neg', a: parseUnary() }; }
    if (token?.t === 'op' && token.v === '+') { pos += 1; return parseUnary(); }
    return parsePower();
  }

  function parsePower(): Node {
    const base = parsePrimary();
    const token = peek();
    if (token?.t === 'op' && token.v === '^') {
      pos += 1;
      const exponent = parseUnary(); // 右结合 + 允许 -n
      return { k: 'bin', op: '^', a: base, b: exponent };
    }
    return base;
  }

  function parsePrimary(): Node {
    const token = tokens[pos];
    if (!token) throw new Error('公式不完整');
    if (token.t === 'num') { pos += 1; return { k: 'num', v: token.v }; }
    if (token.t === 'id') { pos += 1; return resolveIdentifier(token.v); }
    if (token.t === 'lp') {
      pos += 1;
      const inner = parseExpr();
      if (tokens[pos]?.t !== 'rp') throw new Error('括号不匹配');
      pos += 1;
      return inner;
    }
    throw new Error('公式语法错误');
  }

  const ast = parseExpr();
  if (pos !== tokens.length) throw new Error('公式尾部有多余内容');
  return { ast, variables: knownVariables };
}

function evalNode(node: Node, env: Record<string, number>): number {
  switch (node.k) {
    case 'num': return node.v;
    case 'var': {
      if (node.name === 'π') return Math.PI;
      const value = env[node.name];
      if (typeof value !== 'number') throw new Error(`变量未赋值：${node.name}`);
      return value;
    }
    case 'neg': return -evalNode(node.a, env);
    case 'bin': {
      const a = evalNode(node.a, env); const b = evalNode(node.b, env);
      if (node.op === '+') return a + b;
      if (node.op === '-') return a - b;
      if (node.op === '*') return a * b;
      if (node.op === '/') return a / b;
      return a ** b;
    }
  }
}

/** 去掉等号左侧（如 "S = …"），返回右端表达式文本。 */
export function formulaRightHandSide(token: string): string {
  const normalized = normalizeFormulaText(token);
  const eq = normalized.lastIndexOf('=');
  return (eq >= 0 ? normalized.slice(eq + 1) : normalized).trim();
}

/** 数值等价：在固定 6 组变量取值点上比较两边表达式（相对误差 1e-6）。任一侧不可解析/求值 → false。 */
export function expressionsEquivalent(expectedToken: string, candidate: string, variables: string[]): boolean {
  try {
    const expected = parseFormula(formulaRightHandSide(expectedToken), variables).ast;
    const actual = parseFormula(formulaRightHandSide(candidate), variables).ast;
    for (let point = 0; point < 6; point += 1) {
      const env: Record<string, number> = {};
      variables.forEach((name, index) => { env[name] = 0.7 + ((point * 7 + index * 13) % 19) * 0.17 + index * 0.11; });
      const left = evalNode(expected, env); const right = evalNode(actual, env);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      const scale = Math.max(1, Math.abs(left), Math.abs(right));
      if (Math.abs(left - right) > 1e-6 * scale) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 从候选输出中提取可能的公式表达式：JSON key/value 形态取字符串值；纯文本取最后等号右侧并截到非表达式字符。 */
export function extractCandidateExpressions(text: string, variables: string[]): string[] {
  const normalized = normalizeFormulaText(text).trim();
  const expressions: string[] = [];
  // 1) JSON 形态（如 {"S":"π * r * r"}）
  const firstBrace = normalized.indexOf('{'); const lastBrace = normalized.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed: unknown = JSON.parse(normalized.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const value of Object.values(parsed as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim()) {
            try { parseFormula(normalizeFormulaText(value), variables); expressions.push(value); } catch { /* 非表达式值 */ }
          }
        }
        if (expressions.length) return expressions;
      }
    } catch { /* 非 JSON，继续文本路径 */ }
  }
  // 2) 纯文本：逐行取等号右侧 / 整行，截到第一个非表达式字符（中文、标点等）
  const allowed = /[A-Za-z0-9π+\-*/^().\s]/;
  for (const rawLine of normalized.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^```[A-Za-z]*/, '').replace(/```$/, '').trim();
    line = line.replace(/^\$+|\$+$/g, '').replace(/`/g, '').trim();
    line = line.replace(/^(?:\d+[.、)]|[-*•])\s+/, '');
    const eq = line.lastIndexOf('=');
    let rhs = (eq >= 0 ? line.slice(eq + 1) : line).trim();
    let cut = rhs.length;
    for (let index = 0; index < rhs.length; index += 1) { if (!allowed.test(rhs[index]!)) { cut = index; break; } }
    rhs = rhs.slice(0, cut).trim();
    if (!rhs) continue;
    try { parseFormula(rhs, variables); expressions.push(rhs); } catch { /* 跳过无法解析的片段 */ }
  }
  return expressions;
}

/** 公式令牌命中：候选中存在与 expectedToken 数值等价的表达式。 */
export function formulaHit(expectedToken: string, expressions: string[], variables: string[]): boolean {
  return expressions.some(expression => expressionsEquivalent(expectedToken, expression, variables));
}
