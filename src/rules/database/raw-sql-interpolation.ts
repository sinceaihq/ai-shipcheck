import type { SourceFile } from '../../analysis/source-file.js';
import { defineRule } from '../../core/define-rule.js';
import { isNonProductionFile, MAX_FINDINGS_PER_RULE } from '../helpers.js';

/**
 * Longest template body considered. A template literal containing SQL
 * keywords *and* an interpolation is a candidate; `sql\`...\`` and
 * `prisma.$queryRaw\`...\`` are tagged templates the driver parameterises, so
 * they are excluded.
 */
const MAX_TEMPLATE_LENGTH = 600;

const SQL_STATEMENT =
  /\b(?:select\s+[\s\S]{0,80}?\bfrom\b|insert\s+into\b|update\s+[a-z_"][\w".]*\s+set\b|delete\s+from\b|drop\s+table\b|alter\s+table\b)/i;

/**
 * Tag functions that parameterise their interpolations.
 *
 * Matches member forms (`Prisma.sql`, `db.sql`, `this.sql`) as well as the
 * bare tag; type arguments (`$queryRaw<Row[]>`) are stepped over by
 * {@link hasSafeTag}. Missing those was the largest source of false positives
 * on real ORM code, where every safe query is written as a tagged template.
 */
const SAFE_TAG = /(?:\$queryRaw|\$executeRaw|\bsql|\bSQL|\bpostgres|\bneon|\bsqlTag)$/;

/** How far back a type-argument list is followed before giving up. */
const MAX_TYPE_ARGUMENTS_LENGTH = 400;

const CONCAT_QUERY =
  /\b(?:query|execute|raw|run|all|get|prepare)\s*\(\s*['"][^'"\n]{0,200}(?:select|insert|update|delete)[^'"\n]{0,200}['"]\s*\+/gi;

export default defineRule({
  meta: {
    id: 'database/raw-sql-interpolation',
    category: 'database',
    title: 'SQL query built by string interpolation',
    severity: 'critical',
    confidence: 'medium',
    blocker: true,
    description:
      'A SQL statement is assembled by interpolating values into a string. If any interpolated value can be influenced by a request, the caller controls the query - they can read other tables, drop data, or return every row regardless of the intended filter.',
    remediation:
      'Use parameter placeholders and pass values separately: prisma.$queryRaw`SELECT * FROM users WHERE id = ${id}` (a tagged template, which parameterises), db.query("SELECT * FROM users WHERE id = $1", [id]), or the query builder your ORM provides. Never build the WHERE clause with template interpolation.',
    references: [
      'https://owasp.org/Top10/A03_2021-Injection/',
      'https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html',
    ],
    tags: ['sql-injection', 'owasp-a03'],
  },

  checkFile(file, ctx) {
    if (isNonProductionFile(file)) return;
    // Interpolated SQL is a blocker where a request can reach it. In library
    // or tooling code the same construct is usually a query builder assembling
    // its own identifiers - a different risk, and not grounds for forcing a
    // NOT READY verdict on someone else's project.
    const inRequestPath =
      file.role === 'next-app-route' ||
      file.role === 'next-pages-api' ||
      file.role === 'server-actions' ||
      file.role === 'server-module';
    let reported = 0;

    // The lexer's template literals, not a backtick regex: a template nested
    // in another's interpolation (`Prisma.sql\`... ${f(Prisma.sql\`${id}\`)}\``)
    // pairs its own backticks, which a regex cannot know.
    for (const literal of file.strings) {
      if (reported >= MAX_FINDINGS_PER_RULE) return;
      if (literal.quote !== '`' || !literal.interpolated) continue;
      if (literal.raw.length > MAX_TEMPLATE_LENGTH) continue;
      // Only the template's own text says whether it is a statement. SQL
      // words inside a `${...}` expression - a test string passed to
      // encodeURIComponent, a nested fragment - are not this template's query.
      if (!SQL_STATEMENT.test(literalText(file, literal.start, literal.end))) continue;
      if (hasSafeTag(file.code, literal.start)) continue;

      const match = { index: literal.start, text: file.content.slice(literal.start, literal.end) };
      reported++;
      ctx.report({
        severity: inRequestPath ? 'critical' : 'high',
        confidence: inRequestPath ? 'medium' : 'low',
        blocker: inRequestPath,
        explanation: inRequestPath
          ? `${file.path} builds a SQL statement with template interpolation rather than parameters, in code that serves requests. Whatever is substituted becomes part of the query text, so a value such as "1 OR 1=1" changes what the statement does.`
          : `${file.path} builds a SQL statement with template interpolation rather than parameters. If any interpolated value can be influenced by a request, it becomes part of the query text.`,
        evidence: [file.evidenceAt(match.index, { length: Math.min(match.text.length, 160) })],
      });
    }

    for (const match of file.matches(CONCAT_QUERY)) {
      if (reported >= MAX_FINDINGS_PER_RULE) return;
      reported++;
      ctx.report({
        title: 'SQL query built by string concatenation',
        explanation: `${file.path} concatenates values into a SQL string before executing it. Use placeholders and a parameter array instead.`,
        evidence: [file.evidenceAt(match.index, { length: Math.min(match.text.length, 160) })],
      });
    }
  },
});

/**
 * The literal text of the template literal spanning `start`..`end`, with each
 * `${...}` replaced by `?`.
 *
 * Interpolations are found on the masked view, where template text is blanked
 * and only the code inside `${...}` stays visible. Their braces are therefore
 * real braces - including those of a template nested inside one - and a
 * brace inside a string in the expression is already blanked.
 */
function literalText(file: SourceFile, start: number, end: number): string {
  const code = file.code;
  let text = '';
  let i = start + 1;
  const bodyEnd = end - 1;
  while (i < bodyEnd) {
    if (code[i] === '$' && code[i + 1] === '{') {
      let depth = 1;
      i += 2;
      while (i < bodyEnd && depth > 0) {
        if (code[i] === '{') depth++;
        else if (code[i] === '}') depth--;
        i++;
      }
      text += '?';
      continue;
    }
    text += file.content[i];
    i++;
  }
  return text;
}

/**
 * True when the template literal opening at `start` is tagged with a
 * parameterising tag, allowing for type arguments of any length and across
 * lines: `prisma.$queryRaw<{ id: string; count: number }[]>\`...\``.
 *
 * Reads the masked view, so a `<` or `>` inside a string literal type cannot
 * unbalance the walk; an `=>` in a function type is not a closing bracket.
 */
function hasSafeTag(code: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  if (code[i] === '>' && code[i - 1] !== '=') {
    const stop = Math.max(0, i - MAX_TYPE_ARGUMENTS_LENGTH);
    let depth = 0;
    for (; i >= stop; i--) {
      const ch = code[i];
      if (ch === '>' && code[i - 1] !== '=') depth++;
      else if (ch === '<' && --depth === 0) break;
    }
    if (depth !== 0) return false;
    i--;
    while (i >= 0 && /\s/.test(code[i]!)) i--;
  }
  return SAFE_TAG.test(code.slice(Math.max(0, i - 40), i + 1));
}
