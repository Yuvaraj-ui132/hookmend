/**
 * ajv.js — Shared ReDoS-safe Ajv factory backed by pure-JS re2js.
 *
 * Uses RE2JS via Ajv's `code.regExp` option so JSON Schema `pattern` and
 * `patternProperties` execute in guaranteed linear time without falling back
 * to native backtracking `RegExp`.
 */

import Ajv from 'ajv';
import { RE2JS } from 're2js';

/**
 * Compiles a JSON Schema regular expression pattern using linear-time RE2JS.
 * Unsupported constructs (such as lookaheads, lookbehinds, or backreferences)
 * throw RE2JSSyntaxException at schema compile time instead of falling back
 * to native RegExp.
 *
 * @param {string} pattern
 * @param {string} [flags='']
 * @returns {{ test: (input: string) => boolean, toString: () => string }}
 */
export function compileRe2RegExp(pattern, flags = '') {
  let re2Flags = 0;
  if (typeof flags === 'string') {
    if (flags.includes('i')) re2Flags |= RE2JS.CASE_INSENSITIVE;
    if (flags.includes('m')) re2Flags |= RE2JS.MULTILINE;
    if (flags.includes('s')) re2Flags |= RE2JS.DOTALL;
    if (!flags.includes('u')) re2Flags |= RE2JS.DISABLE_UNICODE_GROUPS;
  }

  const translated = RE2JS.translateRegExp(pattern);
  const compiled = RE2JS.compile(translated, re2Flags);

  return {
    test(input) {
      return compiled.test(input);
    },
    toString() {
      return `/${pattern}/${flags || ''}`;
    },
  };
}
compileRe2RegExp.code = 're2RegExp';

/**
 * Creates an Ajv instance configured with ReDoS-safe RE2JS pattern matching.
 *
 * @param {import('ajv').Options} [options={}]
 * @returns {Ajv}
 */
export function createAjv(options = {}) {
  return new Ajv({
    allErrors: true,
    strict: false,
    ...options,
    code: {
      ...(options.code || {}),
      regExp: compileRe2RegExp,
    },
  });
}
