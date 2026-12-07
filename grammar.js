/**
 * @file Angular Grammar for tree-sitter
 * @author Dennis van den Berg <dennis@vdberg.dev>
 * @license MIT
 */

/* eslint-disable-next-line spaced-comment */
/// <reference types="tree-sitter-cli/dsl" />

const HTML = require('tree-sitter-html/grammar');

// The names that Angular's NAMED_ENTITIES map to each printable ASCII character. Generated from
// @angular/compiler 22.3.2 by scripts/character-references.mjs.
const NAMED_REFERENCES = {
  // <character-references>
  '!': ['excl'],
  '"': ['QUOT', 'quot'],
  '#': ['num'],
  '$': ['dollar'],
  '%': ['percnt'],
  '&': ['AMP', 'amp'],
  '\'': ['apos'],
  '(': ['lpar'],
  ')': ['rpar'],
  '*': ['ast', 'midast'],
  '+': ['plus'],
  ',': ['comma'],
  '.': ['period'],
  '/': ['sol'],
  ':': ['colon'],
  ';': ['semi'],
  '<': ['LT', 'lt'],
  '=': ['equals'],
  '>': ['GT', 'gt'],
  '?': ['quest'],
  '@': ['commat'],
  '[': ['lbrack', 'lsqb'],
  '\\': ['bsol'],
  ']': ['rbrack', 'rsqb'],
  '^': ['Hat'],
  '_': ['UnderBar', 'lowbar'],
  '`': ['DiacriticalGrave', 'grave'],
  '{': ['lbrace', 'lcub'],
  '|': ['VerticalLine', 'verbar', 'vert'],
  '}': ['rbrace', 'rcub'],
  // </character-references>
};

// The names that Angular's NAMED_ENTITIES map to whitespace that the expression lexer skips.
const WHITESPACE_REFERENCES = {'\t': ['Tab'], '\n': ['NewLine'], '\u00a0': ['NonBreakingSpace', 'nbsp']};

// A pattern for any character reference that Angular decodes to one of `chars`: a named one, or a
// decimal or hex one with any number of leading zeros. After "&#" the template lexer reads hex
// digits, and parseInt stops at the first one that is not decimal, so `&#39a;` is `'`
// (_consumeEntity in Angular's ml_parser). An interpolation leaves `&#39a;` as written
// (decodeEntity). The scanner reads strings and template literals there, and anywhere else the
// written form is an error, which these patterns accept.
const references = (chars) => {
  const codes = [...chars].map((c) => c.charCodeAt(0));
  const hex = codes.map((code) => code.toString(16).replace(/[a-f]/g, (d) => `[${d}${d.toUpperCase()}]`));
  const names = [...chars].flatMap((c) => NAMED_REFERENCES[c] ?? WHITESPACE_REFERENCES[c] ?? []);
  return [
    `&#0*(${codes.join('|')})([a-fA-F][0-9a-fA-F]*)?;`,
    `&#[xX]0*(${hex.join('|')});`,
    ...(names.length ? [`&(${names.join('|')});`] : []),
  ].join('|');
};

const escape = (c) => c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// A pattern for every spelling of `text`, or with `raw` false, for the spellings that hold at least
// one reference: plain characters up to the first reference, then any spelling.
const spellingPattern = (text, raw) => {
  const chars = [...text];
  const any = (c) => `(${escape(c)}|${references(c)})`;
  if (raw) {
    return chars.map(any).join('');
  }
  return chars
    .map((c, i) => chars.slice(0, i).map(escape).join('') + `(${references(c)})` + chars.slice(i + 1).map(any).join(''))
    .join('|');
};

// The expression lexer skips any character up to a space and U+00A0 (scanToken in
// packages/compiler/src/expression_parser/lexer.ts), so where Angular decodes references, a token
// can follow whitespace that references write. Such whitespace, with any whitespace between, starts
// the token, because the extras can't tell where Angular decodes references. The same holds for
// U+0000 to U+0008: the expression lexer skips them, but the template lexer doesn't.
const WHITESPACE = String.fromCharCode(...Array.from({length: 33}, (_, code) => code), 0xa0);
const WHITESPACE_PREFIX = `(${references(WHITESPACE)}|[\\x00-\\x08])([\\x00-\\x20\\xA0]|${references(WHITESPACE)})*`;

// A token for every spelling of `text` after whitespace that references write.
const prefixed = (text) => token(new RegExp(`${WHITESPACE_PREFIX}(${spellingPattern(text, true)})`));

// The characters a class such as `a-zA-Z_\$` matches.
const classChars = (body) => {
  let chars = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i] === '\\' ? body[++i] : body[i];
    if (body[i + 1] === '-' && i + 2 < body.length) {
      for (let code = c.charCodeAt(0); code <= body.charCodeAt(i + 2); code++) chars += String.fromCharCode(code);
      i += 2;
    } else {
      chars += c === 'd' && body[i - 1] === '\\' ? '0123456789' : c;
    }
  }
  return chars;
};

// The pattern with each character class, escaped character and plain letter, digit, `_` or `-`
// also matching a reference to the characters it matches. Negated classes and counts such as
// `{4}` stay as they are.
const decodePattern = (source) => {
  let decoded = '';
  for (let i = 0; i < source.length;) {
    let atom = source[i];
    let chars = /[A-Za-z0-9_-]/.test(atom) ? atom : '';
    const count = /^\{\d+(,\d*)?\}/.exec(source.slice(i));
    if (atom === '[') {
      let end = i + 1;
      while (source[end] !== ']') end += source[end] === '\\' ? 2 : 1;
      atom = source.slice(i, end + 1);
      chars = source[i + 1] === '^' ? '' : classChars(source.slice(i + 1, end));
    } else if (count) {
      atom = count[0];
      chars = '';
    } else if (atom === '\\') {
      atom = source.slice(i, i + 2);
      chars = atom === '\\d' ? '0123456789' : /[A-Za-z]/.test(atom[1]) ? '' : atom[1];
    }
    decoded += chars ? `(${atom}|${references(chars)})` : atom;
    i += atom.length;
  }
  return decoded;
};

// `,` and `)` also end block parameters, and quotes end attribute values, where Angular reads them
// raw. One token for every spelling would compete with the plain token in the same parse states,
// so their references get a token of their own.
const SHARED = /[,()"']/;

// Printable ASCII other than letters, digits and `_`.
const PUNCTUATION = /^[!-/:-@[-^`{-~]+$/;

// Angular decodes references in text and attribute values before it lexes an expression, the `;`
// between actions or the microsyntax of a structural directive. It reads block parameters, `@let`
// values and the switch value of an ICU as written (_consumeBlockParameters,
// _consumeLetDeclarationValue and _consumeExpansionFormStart in
// packages/compiler/src/ml_parser/lexer.ts). So in the rules that interpolations and bindings
// reach, each token also matches its spellings with references. A rule that a block, a `@let` or
// an ICU also reaches keeps its raw form and gets a decoded copy, aliased to the same name.
// Punctuation and string quotes keep the plain token's name, and so do keywords, whose spellings
// with references win over an identifier of the same length.
const decodeReferences = (angular) => {
  const {rules} = angular.grammar;
  const quotes = {_double_quote: '"', _single_quote: "'"};
  const delimiters = {...quotes, _backtick: '`'};
  // What the copies read instead: the scanner decodes the characters of a template literal, an
  // escape and the pattern of a regular expression.
  const scanned = {
    _raw_template_chars: 'template_chars',
    _raw_escape: '_escape',
    regular_expression_pattern: '_decoded_regular_expression_pattern',
  };
  // Where the binding parser reads the decoded text: interpolations, binding values and
  // structural directives.
  const contexts = [
    'interpolation',
    '_binding_assignment',
    'structural_directive',
    '_unquoted_structural_directive',
  ];
  const roots = [
    '_any_expression',
    '_chain_separator',
    '_structural_colon',
    'structural_expression',
    'structural_declaration',
    '_unquoted_template_bindings',
  ];

  const symbols = (rule, found) => {
    if (rule.type === 'SYMBOL') found.add(rule.name);
    if (rule.content) symbols(rule.content, found);
    (rule.members ?? []).forEach((member) => symbols(member, found));
    return found;
  };
  // The rules that `names` reach, without passing through a context.
  const closure = (names) => {
    const found = new Set();
    const visit = (name) => {
      if (found.has(name) || !(name in rules) || name in quotes || contexts.includes(name)) return;
      found.add(name);
      symbols(rules[name], new Set()).forEach(visit);
    };
    names.forEach(visit);
    return found;
  };
  const decoded = closure(roots);
  const raw = closure(Object.keys(rules).filter((name) => !decoded.has(name)));
  const shared = new Set([...decoded].filter((name) => raw.has(name)));

  const reached = new Set();
  const copies = new Map();
  const spell = (rule, text, aliased) => {
    const name = (spelled) => (aliased ? spelled : alias(spelled, text));
    // A keyword stays a keyword of the word token, and a shared token keeps its plain spelling.
    if (/^[a-z]+$/.test(text) || SHARED.test(text)) {
      return choice(rule, name(token(new RegExp(spellingPattern(text, false)))), name(prefixed(text)));
    }
    return name(token(new RegExp(`(${WHITESPACE_PREFIX})?(${spellingPattern(text, true)})`)));
  };
  // A reference to a rule from decoded code. `direct` means an alias already names it.
  const symbol = (rule, aliased, direct) => {
    const {name} = rule;
    if (name in quotes) return spell(rule, quotes[name], aliased);
    if (name in scanned) {
      const target = {...rule, name: scanned[name]};
      return direct || name.startsWith('_') ? target : {type: 'ALIAS', content: target, named: true, value: name};
    }
    if (shared.has(name)) {
      const copy = {...rule, name: copyOf(name)};
      return direct || name.startsWith('_') ? copy : {type: 'ALIAS', content: copy, named: true, value: name};
    }
    if (decoded.has(name)) reach(name);
    return rule;
  };
  const decode = (rule, aliased = false) => {
    switch (rule.type) {
      case 'STRING':
        return /^[a-z]+$/.test(rule.value) || PUNCTUATION.test(rule.value) ? spell(rule, rule.value, aliased) : rule;
      case 'PATTERN':
        return {...rule, value: `(${WHITESPACE_PREFIX})?(${decodePattern(rule.value)})`};
      case 'SYMBOL':
        return symbol(rule, aliased, false);
      case 'ALIAS':
        if (rule.content.type === 'SYMBOL') {
          const content = symbol(rule.content, true, true);
          return content.type === 'SYMBOL' && rule.named && content.name === rule.value ? content : {...rule, content};
        }
        return {...rule, content: decode(rule.content, true)};
      case 'TOKEN':
        return rule.content.type === 'PATTERN' ? {...rule, content: decode(rule.content)} : rule;
      case 'IMMEDIATE_TOKEN': {
        // No whitespace comes before an immediate token.
        const {content} = rule;
        if (content.type === 'PATTERN') return {...rule, content: {...content, value: decodePattern(content.value)}};
        const string = content.type === 'PREC' ? content.content : content;
        if (string.type !== 'STRING' || !PUNCTUATION.test(string.value)) return rule;
        const pattern = {type: 'PATTERN', value: spellingPattern(string.value, false)};
        const spelled = {...rule, content: content.type === 'PREC' ? {...content, content: pattern} : pattern};
        return choice(rule, aliased ? spelled : alias(spelled, string.value));
      }
      case 'SEQ': {
        // The quote or backtick that closes a string or a template literal follows characters that
        // take any whitespace, so it has no whitespace prefix. A NUL inside one stays an error, as
        // the expression lexer reads it as the end of the input (scanString, scanTemplateLiteralPart).
        // The closing one may be the first of a choice, as in template_string, where the scanner
        // reads a closing backtick that a reference writes.
        const members = rule.members.map((member) => decode(member, aliased));
        const [first, last] = [rule.members[0], rule.members.at(-1)];
        const text = first.type === 'SYMBOL' ? delimiters[first.name] : undefined;
        const closing = last.type === 'CHOICE' ? last.members[0] : last;
        if (text && rule.members.length > 2 && closing.type === 'SYMBOL' && closing.name === first.name) {
          const spelled = choice(closing, alias(token(new RegExp(spellingPattern(text, false))), text));
          members[members.length - 1] = last.type === 'CHOICE' ? choice(spelled, ...last.members.slice(1)) : spelled;
        }
        return {...rule, members};
      }
      default:
        return {
          ...rule,
          ...(rule.content && {content: decode(rule.content, aliased)}),
          ...(rule.members && {members: rule.members.map((member) => decode(member, aliased))}),
        };
    }
  };
  const reach = (name) => {
    if (!reached.has(name)) {
      reached.add(name);
      rules[name] = decode(rules[name]);
    }
  };
  const copyOf = (name) => {
    if (!copies.has(name)) {
      const copy = `_decoded_${name}`;
      if (copy in rules) throw new Error(`${copy} is already a rule`);
      copies.set(name, copy);
      rules[copy] = decode(rules[name]);
    }
    return copies.get(name);
  };
  // A context's own tokens stay raw. Only its references to the expression rules change.
  const refer = (rule, direct = false) => {
    if (rule.type === 'SYMBOL') return decoded.has(rule.name) ? symbol(rule, false, direct) : rule;
    return {
      ...rule,
      ...(rule.content && {content: refer(rule.content, rule.type === 'ALIAS')}),
      ...(rule.members && {members: rule.members.map((member) => refer(member))}),
    };
  };
  contexts.forEach((name) => {
    rules[name] = refer(rules[name]);
  });
  // A conflict between rules that have copies holds between the copies too.
  const name = (member) => (typeof member === 'string' ? member : member.name);
  angular.grammar.conflicts.forEach((conflict) => {
    if (conflict.every((member) => decoded.has(name(member))) && conflict.some((member) => shared.has(name(member)))) {
      const copy = conflict.map((member) => (shared.has(name(member)) ? copyOf(name(member)) : name(member)));
      angular.grammar.conflicts.push(typeof conflict[0] === 'string' ? copy : copy.map((n) => ({type: 'SYMBOL', name: n})));
    }
  });
  // Each copy follows its rule, so the copies' tokens keep the rules' order, which settles a tie
  // between a keyword's spelling and an identifier of the same length.
  const copied = new Map([...copies.values()].map((copy) => [copy, rules[copy]]));
  const entries = Object.entries(rules).filter(([name]) => !copied.has(name));
  Object.keys(rules).forEach((name) => delete rules[name]);
  entries.forEach(([name, rule]) => {
    rules[name] = rule;
    if (copies.has(name)) rules[copies.get(name)] = copied.get(copies.get(name));
  });
};

// The pattern of a regular expression, without the characters in `stop`. A line break doesn't end
// it (scanRegex in packages/compiler/src/expression_parser/lexer.ts).
const regexPattern = (stop) =>
  token.immediate(
    prec(
      -1,
      repeat1(
        choice(
          // A class: escaped characters and any character besides ']' or '\'.
          seq('[', repeat(choice(/\\[\s\S]/, new RegExp(`[^\\]\\\\${stop}]`))), ']'),
          /\\[\s\S]/,
          // Any character besides '[', '\' or '/'.
          new RegExp(`[^/\\\\\\[${stop}]`),
        ),
      ),
    ),
  );

const PREC = {
  PIPE_ARGUMENT: -2,
  ASSIGN: 1,
  CALL: 1,
  ALIAS: 2,
  ARROW: 2,
  TERNARY: 3,
  PIPE: 4,
  OR: 5,
  AND: 6,
  NULLISH: 7,
  EQUALITY: 8,
  RELATIONAL: 9,
  ADDITIVE: 10,
  MULTIPLICATIVE: 11,
  EXPONENT: 12,
  UNARY: 13,
  POSTFIX: 14,
  MEMBER: 15,
};

// A character of a block parameter comment outside parentheses: anything but `;`, a parenthesis,
// a backslash or a quote, an escaped character, or a quoted string.
const BLOCK_PARAMETER_COMMENT_CHARACTER = [
  /[^;()'"`\\]/,
  /\\[\s\S]/,
  /'([^'\\]|\\[\s\S])*'/,
  /"([^"\\]|\\[\s\S])*"/,
  /`([^`\\]|\\[\s\S])*`/,
]
  .map((pattern) => pattern.source)
  .join('|');

// A character of a `@let` comment: anything but `;` or a quote, or a quoted string.
const LET_COMMENT_CHARACTER = [
  /[^;'"`]/,
  /'([^'\\]|\\[\s\S])*'/,
  /"([^"\\]|\\[\s\S])*"/,
  /`([^`\\]|\\[\s\S])*`/,
]
  .map((pattern) => pattern.source)
  .join('|');

module.exports = grammar(HTML, {
  name: 'angular',

  // Angular's HTML lexer also skips U+00A0 and the control characters below a space between
  // attributes (chars.isWhitespace). Text that starts with one still starts there.
  extras: ($) => [$.comment, /[\t-\x20\xA0]+/, $._pending_end, $._raw_expression_space],

  conflicts: ($) => [
    [$.arrow_function_parameters, $._primitive],
  ],

  externals: ($, original) =>
    original.concat([
      $._interpolation_start,
      $._interpolation_end,
      $._control_flow_start,
      $._empty_quoted_string,
      $._interpolation_comment,
      $._interpolation_text,
      $._unclosed_interpolation_start,
      $._reference_string_start,
      $.template_chars,
      $._unquoted_value_start,
      $._unquoted_value_end,
      $._double_quoted_binding_start,
      $._single_quoted_binding_start,
      $._empty_attribute_value,
      $._double_quoted_value_text,
      $._single_quoted_value_text,
      $._unquoted_value_text,
      $._brace_before_entity,
      $._escapable_raw_text,
      $._text_run,
      $._after_nul,
      $._reference_string_chars,
      $._reference_string_end,
      $._escape,
      $._raw_template_chars,
      $._raw_escape,
      $._template_substitution_start,
      $._reference_template_end,
      $._decoded_regular_expression_pattern,
      $._unbound_attribute_name,
      $._pending_end,
      $._icu_case_start,
      $._icu_case_end,
      $.cdata,
      $._declaration_text,
      $.processing_instruction,
      $._raw_interpolation_start,
      $._raw_regular_expression_pattern,
      $._raw_expression_space,
      $._raw_empty_expression,
    ]),

  rules: {
    // ---------- Root ---------
    _node: ($, original) =>
      choice(
        alias($._text_run, $.text),
        prec(1, $.icu_expression),
        $._after_nul,
        prec(1, $.interpolation),
        prec(1, alias($._raw_interpolation, $.interpolation)),
        alias($._unclosed_interpolation, $.text),
        alias($._interpolation_text, $.text),
        prec(1, $._any_statement),
        alias($._escapable_raw_text, $.text),
        original,
        $.processing_instruction,
        $.cdata,
      ),

    // Angular makes an entity only when `;` ends it (_consumeEntity), so `&amp` without one is text.
    entity: (_) => /&(#[xX][0-9a-fA-F]+|#[0-9][0-9a-fA-F]*|[A-Za-z][A-Za-z0-9]*);/,

    // Angular reads `<!` followed by anything but `[` or `-` up to the first `>` as a doctype
    // (tokenize and _consumeDocType in ml_parser/lexer.ts). The scanner reads the text, so that a
    // NUL character in it is a character as in Angular, where the grammar's own lexer stops.
    doctype: ($) => seq('<!', optional($._declaration_text), '>'),

    // ---------- Overrides ----------
    attribute_name: (_) => /[^<>\*\[\]\(\)"'=\/\t-\x20\xA0][^<>"'=\/\t-\x20\xA0]*/,
    // Angular reads `<` as text unless an ASCII letter, `/`, `!` or `?` follows it (_isTagStart),
    // and `>` as text everywhere.
    text: (_) => {
      const char = /[^<@{}&\s]|<([^a-zA-Z\/!?<@{}&\s]|\s+[^<@{}&\s])/.source;
      return new RegExp(`(${char})(\\s*(${char}))*|&|@`);
    },

    start_tag: ($) => seq('<', alias($._start_tag_name, $.tag_name), repeat($._tag_member), '>'),
    script_start_tag: ($) =>
      seq('<', alias($._script_start_tag_name, $.tag_name), repeat($._tag_member), '>'),
    style_start_tag: ($) =>
      seq('<', alias($._style_start_tag_name, $.tag_name), repeat($._tag_member), '>'),
    self_closing_tag: ($) =>
      seq('<', alias($._start_tag_name, $.tag_name), repeat($._tag_member), '/>'),
    _tag_member: ($) =>
      choice($.attribute, alias($._tag_comment, $.comment), alias($._unnamed_attribute, $.attribute)),
    // An `=` after a name continues that attribute, so the `=` of a nameless one ranks lower.
    _unnamed_attribute: ($) => seq(alias(token(prec(-1, '=')), '='), $._attribute_value),
    // _consumeAttributeValue: a quoted value, or an unquoted one up to isNameEnd, which may be empty.
    _attribute_value: ($) =>
      choice($._unquoted_attribute_value, $.quoted_attribute_value, $._empty_attribute_value),
    attribute_value: (_) => /[^<>"'=\/\t-\x20\xA0]+/,
    _tag_comment: (_) =>
      token(prec(1, choice(seq('//', /[^\r\n]*/), seq('/*', /[^*]*\*+([^/*][^*]*\*+)*/, '/')))),

    // ----------- Statement block --------
    statement_block: ($) => prec.right(seq('{', repeat($._node), '}')),

    // ---------- Statements ----------
    _any_statement: ($) =>
      choice(
        $.if_statement,
        $.for_statement,
        $.defer_statement,
        $.content_statement,
        $.switch_statement,
        $.let_statement,
        $.boundary_statement,
        $._alternative_statement,
      ),

    _alternative_statement: ($) =>
      choice(
        field('alternative', $.else_statement),
        field('alternative_condition', $.else_if_statement),
        field('empty', $.empty_statement),
        field('placeholder', $.placeholder_statement),
        field('loading', $.loading_statement),
        field('error', $.error_statement),
      ),

    // ---------- Let Statement ----------

    let_statement: ($) =>
      prec.right(
        seq(
          alias($._control_flow_start, '@'),
          alias('let', $.control_keyword),
          alias($._let_assignment, $.assignment_expression),
          optional(alias($._let_comment, $.comment)),
          ';',
        ),
      ),

    // ---------- Content Statement ----------

    content_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('content', $.control_keyword),
        '(',
        repeat(';'),
        field('name', $.identifier),
        repeat(choice(';', field('reference', $.content_reference))),
        ')',
        field('body', $.statement_block),
      ),

    content_reference: ($) =>
      seq(';', alias('let', $.special_keyword), $.identifier, repeat(seq(',', $.identifier))),

    // ---------- Switch Statement ----------
    //
    switch_statement: ($) =>
      prec.right(seq($._switch_start_expression, $._switch_body_expression)),

    _switch_start_expression: ($) =>
      seq(alias($._control_flow_start, '@'), alias('switch', $.control_keyword)),

    _switch_body_expression: ($) =>
      prec.left(
        seq(
          '(',
          repeat(';'),
          field('value', $._any_expression),
          optional(alias($._block_parameter_comment, $.comment)),
          repeat(';'),
          ')',
          field('body', $.switch_body),
        ),
      ),

    switch_body: ($) =>
      seq('{', repeat(choice($.case_statement, $.default_statement)), '}'),

    case_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('case', $.control_keyword),
        '(',
        repeat(';'),
        field('value', $._any_expression),
        optional(alias($._block_parameter_comment, $.comment)),
        repeat(';'),
        ')',
        optional(field('body', $.statement_block)),
      ),

    default_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('default', $.control_keyword),
        choice(
          // A header without a body shares the next case's body (_consumeBlockStart in lexer.ts).
          seq(optional(seq('(', repeat(';'), ')')), optional(field('body', $.statement_block))),
          seq(
            alias('never', $.special_keyword),
            optional(
              seq(
                '(',
                optional($._default_never_parameter),
                repeat(seq(';', optional($._default_never_parameter))),
                ')',
              ),
            ),
            ';',
          ),
        ),
      ),

    _default_never_parameter: ($) =>
      choice(
        seq(field('value', $._any_expression), optional(alias($._block_parameter_comment, $.comment))),
        alias($._block_parameter_comment, $.comment),
      ),

    // ---------- Defer Statement ----------

    defer_statement: ($) =>
      prec.right(
        seq(
          alias($._control_flow_start, '@'),
          alias('defer', $.control_keyword),
          optional($.defer_trigger),
          field('body', $.statement_block),
        ),
      ),

    placeholder_statement: ($) =>
      prec.right(
        seq(
          alias($._control_flow_start, '@'),
          alias('placeholder', $.control_keyword),
          optional($.placeholder_minimum),
          field('body', $.statement_block),
        ),
      ),

    loading_statement: ($) =>
      prec.right(
        seq(
          alias($._control_flow_start, '@'),
          alias('loading', $.control_keyword),
          optional($.loading_condition),
          field('body', $.statement_block),
        ),
      ),

    error_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('error', $.control_keyword),
        optional($.error_parameters),
        field('body', $.statement_block),
      ),

    defer_trigger: ($) => {
      const parameter = choice(
        field('condition', $.defer_trigger_condition),
        seq(alias('name', $.special_keyword), field('name', $.identifier)),
      );
      return seq('(', optional(parameter), repeat(seq(';', optional(parameter))), ')');
    },

    placeholder_minimum: ($) => {
      const parameter = field('minimum', $.timed_expression);
      return seq('(', optional(parameter), repeat(seq(';', optional(parameter))), ')');
    },

    loading_condition: ($) => {
      const parameter = field('condition', $.timed_expression);
      return seq('(', optional(parameter), repeat(seq(';', optional(parameter))), ')');
    },

    defer_trigger_condition: ($) =>
      choice(
        seq(
          optional(
            choice(
              alias('prefetch', $.prefetch_keyword),
              alias('hydrate', $.hydrate_keyword),
            ),
          ),
          choice(
            seq(
              alias('when', $.special_keyword),
              field('trigger', $._any_expression),
              optional(alias($._block_parameter_comment, $.comment)),
            ),
            seq(
              alias('on', $.special_keyword),
              field('trigger', $._on_trigger),
              repeat(seq(',', field('trigger', $._on_trigger))),
            ),
          ),
        ),
        seq(alias('hydrate', $.hydrate_keyword), alias('never', $.special_keyword)),
      ),

    timed_expression: ($) =>
      seq(
        alias(choice('after', 'minimum'), $.special_keyword),
        field('value', $.number),
        optional($.unit),
      ),

    // ---------- Boundary Statement ----------

    boundary_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('boundary', $.control_keyword),
        field('body', $.statement_block),
      ),

    error_parameters: ($) =>
      seq(
        '(',
        optional($._error_parameter),
        repeat(seq(';', optional($._error_parameter))),
        ')',
      ),

    _error_parameter: ($) =>
      choice(
        seq(
          alias('when', $.special_keyword),
          field('condition', $._any_expression),
          optional(alias($._block_parameter_comment, $.comment)),
        ),
        seq(
          optional(alias('let', $.special_keyword)),
          field('alias', choice($.assignment_expression, $.identifier)),
          repeat(seq(',', field('alias', choice($.assignment_expression, $.identifier)))),
        ),
      ),

    // ---------- For Statement ----------
    for_statement: ($) =>
      prec.right(seq($._for_start_expression, $._for_body_expression)),

    _for_start_expression: ($) =>
      seq(alias($._control_flow_start, '@'), alias('for', $.control_keyword)),

    _for_body_expression: ($) =>
      prec.left(
        seq(
          '(',
          repeat(';'),
          field('declaration', $.for_declaration),
          ')',
          field('body', $.statement_block),
        ),
      ),

    empty_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('empty', $.control_keyword),
        field('body', $.statement_block),
      ),

    for_declaration: ($) =>
      seq(
        $._for_of,
        optional(alias($._block_parameter_comment, $.comment)),
        repeat(choice(';', field('reference', $.for_reference))),
        ';',
        alias('track', $.special_keyword),
        field('track', $._any_expression),
        optional(alias($._block_parameter_comment, $.comment)),
        repeat(choice(';', field('reference', $.for_reference))),
      ),

    for_reference: ($) =>
      seq(
        ';',
        alias('let', $.special_keyword),
        field('alias', $.assignment_expression),
        repeat(seq(',', field('alias', $.assignment_expression))),
      ),

    _for_of: ($) =>
      choice(
        seq(
          field('name', $.identifier),
          alias('of', $.special_keyword),
          field('value', $._any_expression),
        ),
        seq('(', $._for_of, ')'),
      ),

    // ---------- If Statement ----------
    if_statement: ($) => prec.right(seq($._if_start_expression, $._if_body_expression)),

    else_if_statement: ($) =>
      prec.right(seq($._else_if_start_expression, $._if_body_expression)),

    else_statement: ($) =>
      prec.right(
        seq(
          alias($._control_flow_start, '@'),
          alias('else', $.control_keyword),
          $.statement_block,
        ),
      ),

    _if_start_expression: ($) =>
      seq(alias($._control_flow_start, '@'), alias('if', $.control_keyword)),

    _else_if_start_expression: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('else', $.control_keyword),
        alias('if', $.control_keyword),
      ),

    _if_body_expression: ($) =>
      prec.left(
        seq(
          '(',
          repeat(';'),
          field('condition', $.if_condition),
          repeat(choice(';', field('reference', $.if_reference))),
          ')',
          field('consequence', $.statement_block),
        ),
      ),

    if_condition: ($) =>
      prec.right(
        PREC.CALL,
        seq($._any_expression, optional(alias($._block_parameter_comment, $.comment))),
      ),
    if_reference: ($) => seq(';', alias('as', $.special_keyword), $.identifier),

    // Angular ends a block parameter at a `;` or an unbalanced `)` outside quotes, and skips the
    // character after a backslash (_consumeBlockParameters). Its expression parser drops everything
    // after `//` (_stripComments), so a comment runs to the end of its parameter. Each parenthesis is
    // a token of its own, so the parser balances them at any depth. The tokens are hidden, so queries
    // for `(` and `)` don't reach inside the comment.
    _block_parameter_comment: ($) =>
      seq(
        $._block_parameter_comment_start,
        repeat(choice($._block_parameter_comment_text, $._block_parameter_comment_group)),
      ),
    _block_parameter_comment_group: ($) =>
      seq(
        $._block_parameter_comment_open,
        repeat(choice($._block_parameter_comment_text, $._block_parameter_comment_group)),
        $._block_parameter_comment_close,
      ),
    _block_parameter_comment_start: (_) =>
      token(new RegExp(`//(${BLOCK_PARAMETER_COMMENT_CHARACTER})*`)),
    _block_parameter_comment_open: (_) => token.immediate(/\(/),
    _block_parameter_comment_close: (_) => token.immediate(/\)/),
    _block_parameter_comment_text: (_) =>
      token.immediate(new RegExp(`(${BLOCK_PARAMETER_COMMENT_CHARACTER})+`)),

    // A `@let` value ends at the first `;` outside quotes, where a backslash in quotes skips the
    // character after it (_attemptUntilIgnoreQuotes in packages/compiler/src/ml_parser/lexer.ts),
    // so a comment runs to that `;`.
    _let_comment: (_) => token(new RegExp(`//(${LET_COMMENT_CHARACTER})*`)),
    // The switch value of an ICU ends at the first `,` (_consumeExpansionFormStart), so a comment
    // runs to that `,`.
    _icu_comment: (_) => token(/\/\/[^,]*/),

    // -------- ICU expressions ---------
    icu_expression: ($) =>
      seq(
        '{',
        $._any_expression,
        optional(alias($._icu_comment, $.comment)),
        ',',
        optional($.icu_clause),
        ',',
        repeat($.icu_case),
        '}',
      ),

    // Angular reads the type as all the text up to the next comma (_consumeExpansionFormStart in
    // lexer.ts), so selectordinal and any other word is a type. A brace ends the type here.
    icu_clause: () => /[^,{}\s]([^,{}]*[^,{}\s])?/,

    // Angular builds the nodes of each case with a new tree builder (_parseExpansionCase in
    // ml_parser/parser.ts), so the scanner marks where a case starts and ends.
    icu_case: ($) =>
      seq(
        $.icu_category,
        alias($._icu_case_start, '{'),
        repeat($._node),
        alias($._icu_case_end, '}'),
      ),

    icu_category: () => /[^{}\s]([^{}]*[^{}\s])?/i,

    // ---------- Interpolation ---------
    interpolation: ($) =>
      seq(
        alias($._interpolation_start, '{{'),
        $._any_expression,
        optional($._whitespace_references),
        optional(alias($._interpolation_comment, $.comment)),
        alias($._interpolation_end, '}}'),
      ),

    // An interpolation in the text of a style element in svg or math. Angular reads that text as
    // written and finds the interpolations in it (preparseElement in
    // template_parser/template_preparser.ts), so the expression reads references as written, as a
    // block parameter does (decodeReferences). The text keeps the control characters below a space,
    // NUL too, and the expression lexer skips them (_raw_expression_space). An expression of nothing
    // but such characters is empty, which Angular accepts (_raw_empty_expression).
    _raw_interpolation: ($) =>
      seq(
        alias($._raw_interpolation_start, '{{'),
        choice($._any_expression, $._raw_empty_expression),
        optional(alias($._interpolation_comment, $.comment)),
        alias($._interpolation_end, '}}'),
      ),

    // A "{{" that the binding parser finds no end for, with the rest of the text, which Angular keeps
    // as text (splitInterpolation in packages/compiler/src/expression_parser/parser.ts).
    _unclosed_interpolation: ($) =>
      prec.right(seq($._unclosed_interpolation_start, optional($._interpolation_text))),

    // A reference can write either '/' of a comment, and whitespace before a comment or the end of
    // an expression (WHITESPACE_PREFIX). An unquoted value's end takes such whitespace itself.
    _binding_comment: (_) => token(new RegExp(`(${WHITESPACE_PREFIX})?${spellingPattern('//', true)}[^"]*`)),
    _single_quoted_binding_comment: (_) =>
      token(new RegExp(`(${WHITESPACE_PREFIX})?${spellingPattern('//', true)}[^']*`)),
    // A comment holds any character up to the value's closing quote. The generated lexer reads a
    // NUL as the end of the input in a negated class such as [^"], so each NUL starts a token.
    _double_quoted_comment: ($) => seq($._binding_comment, repeat($._binding_comment_nul)),
    _single_quoted_comment: ($) => seq($._single_quoted_binding_comment, repeat($._single_quoted_binding_comment_nul)),
    _binding_comment_nul: (_) => token.immediate(/[\x00-\x08][^"]*/),
    _single_quoted_binding_comment_nul: (_) => token.immediate(/[\x00-\x08][^']*/),
    _whitespace_references: (_) => token(new RegExp(WHITESPACE_PREFIX)),
    // The quote that ends a binding value or a structural directive after such whitespace. A quote
    // of the value's own kind always ends it, so this wins over a string's opening quote after the
    // same whitespace, which a keyed binding or a new action could start.
    _spaced_double_quote: (_) => token(prec(1, new RegExp(`${WHITESPACE_PREFIX}"`))),
    _spaced_single_quote: (_) => token(prec(1, new RegExp(`${WHITESPACE_PREFIX}'`))),

    // ---------- Property Binding ---------
    attribute: ($) =>
      choice(
        prec(1, alias($._unquoted_structural_directive, $.structural_directive)),
        prec(1, $.property_binding),
        prec(1, $.two_way_binding),
        prec(1, $.animation_binding),
        prec(1, $.event_binding),
        prec(1, $.structural_directive),
        $._canonical_binding,
        $._normal_attribute, // <-- This needs to be hidden from syntax tree
      ),

    // Angular's BIND_NAME_REGEXP: bind-x is [x], on-x is (x), bindon-x is [(x)] and @x is [@x].
    _canonical_binding: ($) =>
      choice(
        alias($._canonical_property_binding, $.property_binding),
        alias($._canonical_event_binding, $.event_binding),
        alias($._canonical_two_way_binding, $.two_way_binding),
        alias($._canonical_animation_binding, $.animation_binding),
      ),
    _canonical_property_binding: ($) =>
      seq(
        token(prec(1, 'bind-')),
        choice(
          alias($._canonical_property_name, $.binding_name),
          alias($._canonical_class_binding, $.class_binding),
          alias($._canonical_class_colon_name, $.binding_name),
        ),
        optional($._binding_assignment),
      ),
    _canonical_event_binding: ($) =>
      seq(
        token(prec(1, 'on-')),
        alias($._canonical_event_name, $.binding_name),
        $._binding_assignment,
      ),
    _canonical_two_way_binding: ($) =>
      seq(
        token(prec(1, 'bindon-')),
        alias($._canonical_property_name, $.binding_name),
        $._binding_assignment,
      ),
    _canonical_animation_binding: ($) =>
      choice(
        seq(
          choice(token(prec(1, 'bind-@')), token(prec(1, '@'))),
          optional(alias($._canonical_dot, '.')),
          alias($._canonical_name, $.binding_name),
          optional(field('trigger', $._binding_assignment)),
        ),
        seq(token(prec(1, 'on-@')), alias($._canonical_name, $.binding_name), $._binding_assignment),
      ),

    // The prefix and the name are one HTML attribute name, which ends only where isNameEnd says, so
    // each part follows the one before it directly and ranks above an attribute name there. The
    // binding parser splits a name only at dots, so a colon stays in it (binding_parser.ts).
    _canonical_name: ($) =>
      seq(
        alias($._canonical_identifier, $.identifier),
        repeat(
          choice(
            alias($._canonical_dot, '.'),
            alias($._canonical_colon, ':'),
            alias($._canonical_identifier, $.identifier),
          ),
        ),
      ),
    _canonical_property_name: ($) => choice($._canonical_name, $._canonical_style_name),
    // In style.<name>.<unit>, the second part is the property and the third its unit, whatever it
    // is (createBoundElementProperty in binding_parser.ts).
    _canonical_style_name: ($) => {
      const dot = alias($._canonical_dot, '.');
      const colon = alias($._canonical_colon, ':');
      const identifier = alias($._canonical_identifier, $.identifier);
      const parts = repeat(choice(dot, colon, identifier));
      return seq(
        alias(token.immediate(prec(1, 'style')), $.identifier),
        optional(
          choice(
            seq(colon, parts),
            seq(
              dot,
              repeat(choice(colon, identifier)),
              optional(
                seq(
                  dot,
                  optional(field('unit', alias($._canonical_style_unit, $.style_unit))),
                  optional(seq(choice(dot, colon), parts)),
                ),
              ),
            ),
          ),
        ),
      );
    },
    // The event's target is the text before the first colon (splitAtColon in
    // parseEventListenerName, binding_parser.ts).
    _canonical_event_name: ($) =>
      choice(
        $._canonical_dotted_name,
        seq(
          optional(field('target', $._canonical_dotted_name)),
          alias($._canonical_colon, ':'),
          optional($._canonical_dotted_name),
          repeat(seq(alias($._canonical_colon, ':'), optional($._canonical_dotted_name))),
        ),
      ),
    _canonical_dotted_name: ($) =>
      seq(
        alias($._canonical_identifier, $.identifier),
        repeat(choice(alias($._canonical_dot, '.'), alias($._canonical_identifier, $.identifier))),
      ),
    // Outside square brackets the class name ends where the attribute name does (isNameEnd in
    // lexer.ts), and the binding parser keeps everything after `class.` (binding_parser.ts).
    _canonical_class_binding: ($) =>
      seq(
        alias(token.immediate(prec(1, 'class')), $.identifier),
        optional(
          seq(
            alias($._canonical_dot, '.'),
            optional(alias($._canonical_class_name, $.class_name)),
          ),
        ),
      ),
    // In bind-class:x the first part is class:x, so it is a property name and no class binding.
    _canonical_class_colon_name: ($) =>
      seq(
        alias(token.immediate(prec(1, 'class')), $.identifier),
        alias($._canonical_colon, ':'),
        repeat(
          choice(
            alias($._canonical_dot, '.'),
            alias($._canonical_colon, ':'),
            alias($._canonical_identifier, $.identifier),
          ),
        ),
      ),
    _canonical_class_name: (_) => token.immediate(prec(1, /[^<>"'=\/\t-\x20\xA0]+/)),
    _canonical_style_unit: (_) => token.immediate(prec(1, /[^<>"'=\/\t-\x20\xA0.]+/)),
    _canonical_identifier: (_) => token.immediate(prec(1, /[^<>"'=\/\t-\x20\xA0.:]+/)),
    _canonical_dot: (_) => token.immediate(prec(1, '.')),
    _canonical_colon: (_) => token.immediate(prec(1, ':')),
    // In bind-attr.x the dot continues the name, ahead of an attribute name that starts with one.
    _binding_name_dot: (_) => token(prec(1, '.')),

    // ---------- Structural Directives ---------
    structural_directive: ($) =>
      seq(
        '*',
        alias($.attribute_name, $.identifier),
        optional(
          choice(
            seq('=', alias($._empty_quoted_string, '""')),
            ...[
              [$._double_quote, $._spaced_double_quote],
              [$._single_quote, $._spaced_single_quote],
            ].map(([quote, spaced_quote]) =>
              seq(
                '=',
                quote,
                choice(
                  seq(
                    optional($._structural_colon),
                    choice($.structural_expression, $.structural_declaration),
                  ),
                  $._structural_colon,
                ),
                choice(quote, spaced_quote),
              ),
            ),
          ),
        ),
      ),

    // Angular decodes the quoted value before parseTemplateBindings reads it, so a reference can
    // write this `:` too.
    _structural_colon: (_) => ':',

    // Follows parseTemplateBindings: the directive's own binding, then `let` declarations,
    // `key as alias` variables and keyed expressions. The directive's binding is an optional `:`, an
    // expression unless `as`, `let` or the end comes next, and an optional `as` alias. One `;` or `,`
    // may follow it (consumeStatementTerminator), and two may follow every later binding, one from
    // the binding and one from the loop.
    structural_expression: ($) =>
      prec.left(
        seq(
          choice(seq($._any_expression, optional($._alias)), $._alias),
          optional($._binding_separator),
          repeat($._template_binding),
          optional(alias($._bare_key, $.structural_assignment)),
        ),
      ),

    structural_declaration: ($) =>
      prec.left(
        seq(
          alias('let', $.special_keyword),
          alias($._let_binding, $.structural_assignment),
          optional($._binding_separator),
          optional($._binding_separator),
          repeat($._template_binding),
          optional(alias($._bare_key, $.structural_assignment)),
        ),
      ),

    // A key takes no value only before `let`, `as` or the end, so a bare key comes last or before `let`.
    _template_binding: ($) =>
      seq(
        choice(
          $.structural_assignment,
          seq(
            alias($._bare_key, $.structural_assignment),
            alias($._let_declaration, $.structural_assignment),
          ),
        ),
        optional($._binding_separator),
        optional($._binding_separator),
      ),

    _binding_separator: (_) => choice(';', ','),

    structural_assignment: ($) =>
      choice(
        $._let_declaration,
        prec(1, seq(field('name', $._binding_key), ':', field('value', $.identifier))),
        seq(
          field('name', $._binding_key),
          optional(':'),
          field('value', $._any_expression),
          optional($._alias),
        ),
        seq(field('name', $._binding_key), optional(':'), $._alias),
      ),

    _bare_key: ($) => prec(1, seq(field('name', $._binding_key), optional(':'))),

    _let_declaration: ($) => seq(alias('let', $.special_keyword), $._let_binding),

    // parseLetBinding: a key, then `=` and a key as the value. Anything after it, `as` included, is
    // the next binding. A key that follows instead, as in `let item of items`, starts a keyed binding,
    // which this rule reads as an operator and its value.
    _let_binding: ($) =>
      choice(
        prec.left(
          PREC.ALIAS,
          seq(
            field('name', $._binding_key),
            field('operator', $._structural_operator),
            field('value', $._any_expression),
            optional($._alias),
          ),
        ),
        seq(field('name', $._binding_key), field('operator', '='), field('value', $._binding_key)),
        field('name', $._binding_key),
      ),

    // expectTemplateBindingKey: identifiers, keywords and strings joined by `-`. The token covers
    // keys made of names only, and the sequence covers keys with a string part, as in `'a'-b`.
    // A `-` after a key part always continues the key, so `key -1` is not a key and a negative value.
    _binding_key: ($) => prec.right(seq($._key_part, repeat(seq('-', $._key_part)))),
    _key_part: ($) =>
      choice(
        $.identifier,
        alias($._hyphenated_key, $.identifier),
        $.string,
        alias(choice('then', 'else', 'context'), $.special_keyword),
      ),
    _hyphenated_key: (_) => {
      const name = /[a-zA-Z_$][a-zA-Z0-9_$]*/.source;
      return token(new RegExp(`${name}(\\s*-\\s*${name})+`));
    },

    _structural_operator: ($) => prec(PREC.ALIAS, $.identifier),
    _alias: ($) => seq(alias('as', $.special_keyword), field('alias', $._binding_key)),

    // ---------- Bindings ----------
    property_binding: ($) =>
      seq(
        '[',
        choice($._property_name, $.class_binding, alias($._class_colon_name, $.binding_name)),
        ']',
        optional($._binding_assignment),
      ),
    event_binding: ($) =>
      seq('(', alias($._event_name, $.binding_name), ')', $._binding_assignment),
    two_way_binding: ($) => seq('[(', $._property_name, ')]', $._binding_assignment),
    animation_binding: ($) =>
      choice(
        seq(
          '[@',
          optional('.'),
          $.binding_name,
          ']',
          optional(field('trigger', $._binding_assignment)),
        ),
        seq('(@', $.binding_name, ')', $._binding_assignment),
      ),

    // An `=` with no value before `>`, `/` or another `=` gives an empty value. The scanner claims
    // any other character after `=` for an unquoted value or a quote.
    _binding_assignment: ($) =>
      choice(
        '=',
        seq('=', alias($._empty_quoted_string, '""')),
        ...[
          [$._double_quoted_binding_start, '"', $._double_quote, $._double_quoted_comment, $._spaced_double_quote],
          [$._single_quoted_binding_start, "'", $._single_quote, $._single_quoted_comment, $._spaced_single_quote],
        ].map(([start, quote_text, quote, comment, spaced_quote]) =>
          seq(
            '=',
            alias(start, quote_text),
            optional($._any_expression),
            repeat(seq($._chain_separator, optional($._any_expression))),
            optional(alias(comment, $.comment)),
            choice(quote, spaced_quote),
          ),
        ),
        // An unquoted value holds actions between `;` too, as in `(click)=a();b()`. Angular rejects
        // a leading `;`, so the first action is required.
        seq(
          '=',
          $._unquoted_value_start,
          $._any_expression,
          repeat(seq($._chain_separator, optional($._any_expression))),
          $._unquoted_value_end,
        ),
      ),
    // parseChain reads the decoded value, so a reference can write the `;` between actions.
    _chain_separator: (_) => ';',

    _unquoted_structural_directive: ($) =>
      seq(
        '*',
        alias($.attribute_name, $.identifier),
        '=',
        optional(
          seq(
            $._unquoted_value_start,
            alias($._unquoted_template_bindings, $.structural_expression),
            $._unquoted_value_end,
          ),
        ),
      ),

    // parseTemplateBindings without `let`, `as` or a key followed by whitespace, which an unquoted
    // value cannot hold: a first expression, then keys, each after an optional `;` or `,` and with
    // an optional `:` and value.
    _unquoted_template_bindings: ($) =>
      choice(
        ':',
        seq(
          optional(':'),
          $._any_expression,
          repeat(
            seq(
              optional(choice(';', ',')),
              alias($._unquoted_keyed_binding, $.structural_assignment),
            ),
          ),
          optional(
            choice(
              ';',
              ',',
              seq(
                optional(choice(';', ',')),
                alias($._unquoted_key_without_value, $.structural_assignment),
              ),
            ),
          ),
        ),
      ),
    // Keys and values take the shapes the quoted microsyntax gives them.
    _unquoted_keyed_binding: ($) =>
      prec.right(
        choice(
          prec(1, seq(field('name', $._unquoted_binding_key), ':', field('value', $.identifier))),
          seq(
            field('name', $._unquoted_binding_key),
            optional(seq(optional(':'), field('value', $._any_expression))),
          ),
        ),
      ),

    // A plain attribute value with interpolations in it, which Angular turns into a property
    // binding (_consumeAttributeValue in its lexer, then parsePropertyInterpolation). Neighboring
    // text tokens make one attribute_value, as in Angular's lexer (scan_attribute_value).
    quoted_attribute_value: ($) =>
      choice(
        seq(
          "'",
          repeat(
            choice(
              alias(prec.right(repeat1($._single_quoted_value_text)), $.attribute_value),
              $.entity,
              $.interpolation,
              $._brace_before_entity,
            ),
          ),
          "'",
        ),
        seq(
          '"',
          repeat(
            choice(
              alias(prec.right(repeat1($._double_quoted_value_text)), $.attribute_value),
              $.entity,
              $.interpolation,
              $._brace_before_entity,
            ),
          ),
          '"',
        ),
      ),

    _unquoted_attribute_value: ($) =>
      seq(
        repeat1(
          choice(
            alias(prec.right(repeat1($._unquoted_value_text)), $.attribute_value),
            $.entity,
            $.interpolation,
            $._brace_before_entity,
          ),
        ),
        $._unquoted_value_end,
      ),
    // getDirectiveBoundTarget gives no value at the end of the input, even after a `:`.
    _unquoted_key_without_value: ($) =>
      seq(field('name', $._unquoted_binding_key), ':'),
    _unquoted_binding_key: ($) =>
      choice(
        alias(choice('then', 'else', 'context'), $.special_keyword),
        alias($._template_binding_key, $.identifier),
      ),
    // expectTemplateBindingKey: identifiers joined by `-`.
    _template_binding_key: (_) =>
      token(/[a-zA-Z_$][a-zA-Z0-9_$]*(-[a-zA-Z_$][a-zA-Z0-9_$]*)*/),

    binding_identifier: () => /[-_$\p{L}\p{M}\p{N}]+/,
    // The binding parser splits a name only at dots, so a colon stays in it, as in
    // [attr.xlink:href] (createBoundElementProperty in binding_parser.ts).
    binding_name: ($) =>
      seq($._binding_primitive, repeat(seq(':', optional($._binding_primitive)))),
    // Every segment of a dotted name is a child of binding_name, so one query pattern selects each
    // segment of (keydown.control.alt.shift.enter) the same way.
    _binding_primitive: ($) =>
      seq(
        alias($.binding_identifier, $.identifier),
        repeat(seq(alias($._binding_name_dot, '.'), alias($.binding_identifier, $.identifier))),
        // [title.] names the property `title.`.
        optional(alias($._binding_name_dot, '.')),
      ),
    _property_name: ($) => choice($.binding_name, alias($._style_binding_name, $.binding_name)),
    // In [class:x] the first part is class:x, so it is a property name and no class binding
    // (createBoundElementProperty in binding_parser.ts).
    _class_colon_name: ($) =>
      seq(alias('class', $.identifier), repeat1(seq(':', optional($._binding_primitive)))),
    // In style.<name>.<unit>, the second part is the property and the third its unit, whatever
    // either is (createBoundElementProperty in binding_parser.ts).
    _style_binding_name: ($) => {
      const dot = alias($._binding_name_dot, '.');
      const identifier = alias($.binding_identifier, $.identifier);
      const property = alias($.style_unit, $.identifier);
      const parts = repeat(seq(choice(dot, ':'), optional(identifier)));
      return seq(
        alias('style', $.identifier),
        optional(
          choice(
            seq(':', optional(identifier), parts),
            seq(
              dot,
              optional(property),
              repeat(seq(':', optional(property))),
              optional(seq(dot, optional(field('unit', $.style_unit)), parts)),
            ),
          ),
        ),
      );
    },

    // The target is the text before the first colon, and the event name keeps any later colon
    // (splitAtColon in parseEventListenerName, binding_parser.ts).
    _event_name: ($) =>
      choice(
        $._binding_primitive,
        seq(
          optional(field('target', $._binding_primitive)),
          ':',
          optional($._binding_primitive),
          repeat(seq(':', optional($._binding_primitive))),
        ),
      ),

    class_binding: ($) =>
      seq(
        alias('class', $.identifier),
        optional(seq(alias($._binding_name_dot, '.'), optional($.class_name))),
      ),

    // Inside square brackets the attribute name ends only at the `]` that balances the first `[`, or
    // at a newline (_consumeAttributeName in lexer.ts), and the binding parser keeps everything after
    // `class.` (binding_parser.ts). Brackets nest up to five levels here.
    class_name: () => {
      let part = '[^\\[\\]\\r\\n]';
      for (let depth = 0; depth < 5; depth++) part = `(?:[^\\[\\]\\r\\n]|\\[${part}*\\])`;
      return token(new RegExp(`${part}+`));
    },

    _normal_attribute: ($) =>
      seq(
        choice($.attribute_name, alias($._unbound_attribute_name, $.attribute_name)),
        optional(seq('=', $._attribute_value)),
      ),

    // ---------- Expressions -----------
    // Follows _ParseAST in Angular's packages/compiler/src/expression_parser/parser.ts:
    // pipe < conditional < || < && < ?? < equality < relational < additive < multiplicative
    // < ** < prefix < postfix update < call chain < primary.
    _any_expression: ($) => choice($._expression, $.expression),

    // A piped expression, or a primary operand. Pipes bind loosest, except inside the branches
    // of a conditional.
    expression: ($) => prec.left(PREC.PIPE, seq($._expression, field('pipes', $.pipe_sequence))),

    _expression: ($) =>
      choice(
        alias($._primitive, $.expression),
        $.assignment_expression,
        $.arrow_function,
        $.ternary_expression,
        $.conditional_expression,
        $.nullish_coalescing_expression,
        $.binary_expression,
        $.unary_expression,
        $.update_expression,
      ),

    _primitive: ($) =>
      choice(
        $.identifier,
        $.number,
        $.string,
        $.template_string,
        $.regular_expression,
        $.object,
        $.array,
        $.group,
        $.member_expression,
        $.bracket_expression,
        $.call_expression,
        $.tagged_template,
        $.non_null_expression,
      ),

    // Angular reads an assignment where it reads a property or key, so `a + b = c` is `a + (b = c)`.
    assignment_expression: ($) =>
      prec.right(
        PREC.ASSIGN,
        seq(field('name', $._assignment_target), '=', field('value', $._any_expression)),
      ),

    // Only a property or key read takes an assignment (parseAccessMember, parseKeyedReadOrWrite).
    _assignment_target: ($) => choice($.identifier, $.member_expression, $.bracket_expression),

    // A `@let` name is an identifier (_getLetDeclarationName in Angular's lexer).
    _let_assignment: ($) =>
      seq(field('name', $.identifier), '=', field('value', $._any_expression)),

    arrow_function: ($) =>
      prec.right(
        PREC.ARROW,
        seq(
          field('parameters', choice($.identifier, $.arrow_function_parameters)),
          '=>',
          field('body', $._expression),
        ),
      ),

    arrow_function_parameters: ($) =>
      seq('(', optional(seq($.identifier, repeat(seq(',', $.identifier)))), ')'),

    ternary_expression: ($) =>
      prec.right(
        PREC.TERNARY,
        seq(
          field('condition', $._expression),
          alias('?', $.ternary_operator),
          field('consequence', $._any_expression),
          alias(':', $.ternary_operator),
          field('alternative', $._any_expression),
        ),
      ),

    conditional_expression: ($) =>
      choice(
        ...[
          [PREC.OR, '||'],
          [PREC.AND, '&&'],
        ].map(([precedence, operator]) =>
          prec.left(
            precedence,
            seq(
              field('left', $._expression),
              alias(operator, $.conditional_operator),
              field('right', $._expression),
            ),
          ),
        ),
      ),

    nullish_coalescing_expression: ($) =>
      prec.left(
        PREC.NULLISH,
        seq(
          field('condition', $._expression),
          alias('??', $.coalescing_operator),
          field('default', $._expression),
        ),
      ),

    binary_expression: ($) =>
      choice(
        ...[
          [prec.left, PREC.EQUALITY, choice('==', '===', '!=', '!==')],
          [prec.left, PREC.RELATIONAL, choice('<', '<=', '>', '>=')],
          [prec.left, PREC.ADDITIVE, choice('+', '-')],
          [prec.left, PREC.MULTIPLICATIVE, choice('*', '/', '%')],
          [prec.right, PREC.EXPONENT, '**'],
        ].map(([associativity, precedence, operator]) =>
          associativity(
            precedence,
            seq(
              field('left', $._expression),
              field('operator', operator),
              field('right', $._expression),
            ),
          ),
        ),
        prec.right(
          PREC.ASSIGN,
          seq(
            field('left', $._assignment_target),
            field('operator', $._compound_assignment_operator),
            field('right', $._expression),
          ),
        ),
        prec.left(
          PREC.RELATIONAL,
          seq(
            field('left', $._expression),
            field('operator', choice('in', 'instanceof')),
            field('right', $._word_operand),
          ),
        ),
      ),

    _compound_assignment_operator: () =>
      choice('+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??='),

    unary_expression: ($) =>
      choice(
        prec(PREC.UNARY, seq(field('operator', $.unary_operator), field('value', $._expression))),
        prec(
          PREC.UNARY,
          seq(
            field('operator', alias($._word_unary_operator, $.unary_operator)),
            field('value', $._word_operand),
          ),
        ),
      ),

    unary_operator: () => choice('!', '+', '-'),
    _word_unary_operator: () => choice('typeof', 'void'),

    update_expression: ($) => {
      const operator = field('operator', choice('++', '--'));
      return choice(
        prec.left(PREC.POSTFIX, seq(field('argument', $._primitive), operator)),
        prec(PREC.UNARY, seq(operator, field('argument', $._expression))),
      );
    },

    // The operand of `in`, `instanceof`, `typeof` and `void`. These are keyword tokens, and Angular's
    // lexer reads a `/` after a keyword as division (isStartOfRegex), so the operand can't start with
    // a regular expression. Operators that bind looser than `in` always end the operand, so these
    // rules repeat only the tighter ones: assignment, `+`, `-`, `*`, `/`, `%`, `**`, the update
    // operators and the call chain.
    _word_operand: ($) =>
      choice(
        alias($._word_operand_primitive, $.expression),
        alias($._word_operand_assignment, $.assignment_expression),
        $.arrow_function,
        alias($._word_operand_binary, $.binary_expression),
        $.unary_expression,
        alias($._word_operand_update, $.update_expression),
      ),

    _word_operand_primitive: ($) =>
      choice(
        $.identifier,
        $.number,
        $.string,
        $.template_string,
        $.object,
        $.array,
        $.group,
        alias($._word_operand_member, $.member_expression),
        alias($._word_operand_bracket, $.bracket_expression),
        alias($._word_operand_call, $.call_expression),
        alias($._word_operand_tagged_template, $.tagged_template),
        alias($._word_operand_non_null, $.non_null_expression),
      ),

    _word_operand_target: ($) =>
      choice(
        $.identifier,
        alias($._word_operand_member, $.member_expression),
        alias($._word_operand_bracket, $.bracket_expression),
      ),

    _word_operand_assignment: ($) =>
      prec.right(
        PREC.ASSIGN,
        seq(field('name', $._word_operand_target), '=', field('value', $._any_expression)),
      ),

    _word_operand_binary: ($) =>
      choice(
        ...[
          [prec.left, PREC.ADDITIVE, choice('+', '-')],
          [prec.left, PREC.MULTIPLICATIVE, choice('*', '/', '%')],
          [prec.right, PREC.EXPONENT, '**'],
        ].map(([associativity, precedence, operator]) =>
          associativity(
            precedence,
            seq(
              field('left', $._word_operand),
              field('operator', operator),
              field('right', $._expression),
            ),
          ),
        ),
        prec.right(
          PREC.ASSIGN,
          seq(
            field('left', $._word_operand_target),
            field('operator', $._compound_assignment_operator),
            field('right', $._expression),
          ),
        ),
      ),

    _word_operand_update: ($) => {
      const operator = field('operator', choice('++', '--'));
      return choice(
        prec.left(PREC.POSTFIX, seq(field('argument', $._word_operand_primitive), operator)),
        prec(PREC.UNARY, seq(operator, field('argument', $._expression))),
      );
    },

    _word_operand_member: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('object', $._word_operand_primitive),
          choice('.', '?.'),
          field('property', $.identifier),
        ),
      ),

    _word_operand_bracket: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('object', $._word_operand_primitive),
          optional('?.'),
          '[',
          field('property', $._any_expression),
          ']',
        ),
      ),

    _word_operand_call: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('function', $._word_operand_primitive),
          optional('?.'),
          '(',
          optional(field('arguments', $.arguments)),
          ')',
        ),
      ),

    _word_operand_tagged_template: ($) =>
      prec(
        PREC.MEMBER,
        seq(field('tag', $._word_operand_primitive), field('template', $.template_string)),
      ),

    _word_operand_non_null: ($) => prec(PREC.MEMBER, seq($._word_operand_primitive, '!')),

    // ---------- Call chain ----------
    member_expression: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('object', $._primitive),
          choice('.', '?.'),
          field('property', $.identifier),
        ),
      ),

    bracket_expression: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('object', $._primitive),
          optional('?.'),
          '[',
          field('property', $._any_expression),
          ']',
        ),
      ),

    call_expression: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('function', $._primitive),
          optional('?.'),
          '(',
          optional(field('arguments', $.arguments)),
          ')',
        ),
      ),

    // A tag function applied to a template literal: TaggedTemplateLiteral in Angular's parseCallChain.
    tagged_template: ($) =>
      prec(PREC.MEMBER, seq(field('tag', $._primitive), field('template', $.template_string))),

    non_null_expression: ($) => prec(PREC.MEMBER, seq($._primitive, '!')),

    arguments: ($) => seq($._argument, repeat(seq(',', $._argument))),

    _argument: ($) => choice($._any_expression, $.spread),

    _timed_argument: ($) => seq($.number, $.unit),

    // Only a trigger takes a duration, as in `on timer(100ms)` (createTimerTrigger in Angular).
    _on_trigger: ($) => choice($._primitive, alias($._timed_call, $.call_expression)),
    _timed_call: ($) =>
      prec(
        PREC.MEMBER,
        seq(
          field('function', $._primitive),
          '(',
          field('arguments', alias($._timed_argument, $.arguments)),
          ')',
        ),
      ),

    spread: ($) => seq('...', $._any_expression),

    // ---------- Pipes ---------
    pipe_sequence: ($) => prec.right(repeat1(seq(alias('|', $.pipe_operator), $.pipe_call))),

    pipe_call: ($) =>
      prec.right(seq(field('name', $.identifier), optional(field('arguments', $.pipe_arguments)))),

    pipe_arguments: ($) => prec.right(repeat1($._pipe_argument)),
    _pipe_argument: ($) => prec(PREC.PIPE_ARGUMENT, seq(':', $._expression)),

    // ---------- Literals ----------
    // In an interpolation that reads references as written, the scanner reads the pattern, which a
    // `;` doesn't end there and which can't hold the "}}" that ends the interpolation.
    regular_expression: ($) =>
      seq(
        '/',
        field(
          'pattern',
          choice(
            $.regular_expression_pattern,
            alias($._raw_regular_expression_pattern, $.regular_expression_pattern),
          ),
        ),
        token.immediate(prec(1, '/')),
        optional(field('flags', $.regular_expression_flags)),
      ),

    // Angular ends a block parameter and a `@let` value at a `;` outside quotes
    // (_consumeBlockParameters and _attemptUntilIgnoreQuotes in packages/compiler/src/ml_parser/lexer.ts),
    // and a regular expression doesn't count as quotes. The copy that decodes references reads
    // the scanner's `_decoded_regular_expression_pattern` instead (decodeReferences).
    regular_expression_pattern: () => regexPattern(';'),

    regular_expression_flags: () => token.immediate(/[dgimsuvy]+/),

    // The scanner reads template_chars and escapes up to a backtick or `${`. In the copy that
    // decodes references (decodeReferences), references can write these too. A closing backtick
    // that a reference writes comes from the scanner, which knows where the parser decodes it
    // (scan_template_piece).
    template_string: ($) =>
      seq(
        $._backtick,
        repeat(
          choice(
            alias($._raw_template_chars, $.template_chars),
            alias($._raw_escape, $.escape_sequence),
            $.template_substitution,
          ),
        ),
        choice($._backtick, alias($._reference_template_end, '`')),
      ),

    // A `${` that a reference writes comes from the scanner, which reads the template literal's
    // characters around it (scan_template_piece).
    template_substitution: ($) =>
      seq(choice('${', alias($._template_substitution_start, '${')), $._any_expression, '}'),

    object: ($) =>
      seq(
        '{',
        optional(
          seq($._object_member, repeat(seq(',', $._object_member)), optional(',')),
        ),
        '}',
      ),

    _object_member: ($) => choice($.pair, $.identifier, $.spread),

    pair: ($) =>
      seq(field('key', choice($.identifier, $.string)), ':', field('value', $._any_expression)),

    array: ($) =>
      seq(
        '[',
        optional(
          seq($._array_element, repeat(seq(',', $._array_element)), optional(',')),
        ),
        ']',
      ),

    _array_element: ($) => choice($._any_expression, $.spread),

    identifier: () => /[a-zA-Z_\$][a-zA-Z0-9_\$]*/,

    // A string in an interpolation that holds a '&' comes from the scanner piece by piece, because
    // the parser may decode none of its references (interpolation.h). The scanner reads every
    // escape, because in the copy that decodes references they can write its backslash, its `u`
    // and its hex digits.
    string: ($) =>
      choice(
        seq(
          $._reference_string_start,
          repeat(choice($._reference_string_chars, alias($._escape, $.escape_sequence))),
          $._reference_string_end,
        ),
        seq(
          $._double_quote,
          repeat(choice(token.immediate(/[^"\\]/), alias($._raw_escape, $.escape_sequence))),
          $._double_quote,
        ),
        seq(
          $._single_quote,
          repeat(choice(token.immediate(/[^'\\]/), alias($._raw_escape, $.escape_sequence))),
          $._single_quote,
        ),
      ),

    // Digits, `.` and exponents in any order, as Angular's scanNumber reads them. A `_` separator
    // needs a digit on both sides.
    number: () => /(\d+(_\d+)*|\.\d+(_\d+)*)(\.(\d+(_\d+)*)?|[eE][+-]?\d+(_\d+)*)*/,

    group: ($) => seq('(', $._any_expression, ')'),

    style_unit: () => /[-_$%\p{L}\p{M}\p{N}]+/,

    // ---------- Base ----------
    unit: () => choice('ms', 's'),

    _closing_bracket: (_) => token(prec(-1, '}')),
    _backtick: () => '`',
    // eslint-disable-next-line quotes
    _single_quote: () => "'",
    _double_quote: () => '"',
  },
});

decodeReferences(module.exports);
