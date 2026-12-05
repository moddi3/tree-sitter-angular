/**
 * @file Angular Grammar for tree-sitter
 * @author Dennis van den Berg <dennis@vdberg.dev>
 * @license MIT
 */

/* eslint-disable-next-line spaced-comment */
/// <reference types="tree-sitter-cli/dsl" />

const HTML = require('tree-sitter-html/grammar');

// Angular decodes character references in an attribute value and in an interpolation before it
// parses the expression, so `&`, `<` and `>` in an operator can be raw or a named, decimal or hex
// reference (_consumeEntity and decodeEntity in Angular's ml_parser).
const SPELLINGS = {
  '&': '&|&(amp|AMP);|&#0*38;|&#[xX]0*26;',
  '<': '<|&(lt|LT);|&#0*60;|&#[xX]0*3[cC];',
  '>': '>|&(gt|GT);|&#0*62;|&#[xX]0*3[eE];',
};

// One token for an operator in any mix of those spellings.
const anySpelling = (operator) =>
  token(new RegExp([...operator].map((c) => (SPELLINGS[c] ? `(${SPELLINGS[c]})` : c)).join('')));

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

module.exports = grammar(HTML, {
  name: 'angular',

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
      $._unquoted_value_start,
      $._unquoted_value_end,
      $._double_quoted_value_text,
      $._single_quoted_value_text,
      $._unquoted_value_text,
    ]),

  rules: {
    // ---------- Root ---------
    _node: ($, original) =>
      choice(
        prec(1, $.icu_expression),
        prec(1, $.interpolation),
        alias($._interpolation_text, $.text),
        prec(1, $._any_statement),
        original,
      ),

    // Angular makes an entity only when `;` ends it (_consumeEntity), so `&amp` without one is text.
    entity: (_) => /&(#[xX][0-9a-fA-F]+|#[0-9][0-9a-fA-F]*|[A-Za-z][A-Za-z0-9]*);/,

    // ---------- Overrides ----------
    attribute_name: (_) => /[^<>\*\[\]\(\)"'=\s\/][^<>"'=\s\/]*/,
    text: (_) => /[^<>@{}&\s]([^<>@{}&]*[^<>@{}&\s])?|&|@/,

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
    _unnamed_attribute: ($) =>
      seq(alias(token(prec(-1, '=')), '='), choice($.attribute_value, $.quoted_attribute_value)),
    attribute_value: (_) => /[^<>"'=\s\/]+/,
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
          $.assignment_expression,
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
        seq('(', repeat(';'), field('value', $._any_expression), repeat(';'), ')', field('body', $.switch_body)),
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
        repeat(';'),
        ')',
        optional(field('body', $.statement_block)),
      ),

    default_statement: ($) =>
      seq(
        alias($._control_flow_start, '@'),
        alias('default', $.control_keyword),
        choice(
          seq(optional(seq('(', repeat(';'), ')')), field('body', $.statement_block)),
          seq(
            alias('never', $.special_keyword),
            optional(
              seq(
                '(',
                optional(field('value', $._any_expression)),
                repeat(seq(';', optional(field('value', $._any_expression)))),
                ')',
              ),
            ),
            ';',
          ),
        ),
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
            seq(alias('when', $.special_keyword), field('trigger', $._any_expression)),
            seq(
              alias('on', $.special_keyword),
              field('trigger', $._primitive),
              repeat(seq(',', field('trigger', $._primitive))),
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
        seq(alias('when', $.special_keyword), field('condition', $._any_expression)),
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

    // Angular strips a comment up to the end of its block parameter: the next `;` or unbalanced `)`.
    _block_parameter_comment: (_) => token(seq('//', /([^;()]|\([^()]*\))*/)),

    // -------- ICU expressions ---------
    icu_expression: ($) =>
      seq(
        '{',
        $._any_expression,
        ',',
        $.icu_clause,
        ',',
        repeat($.icu_case),
        '}',
      ),

    icu_clause: () => choice('plural', 'select'),

    icu_case: ($) => seq($.icu_category, '{', repeat($._node), '}'),

    icu_category: () => /[^{}\s]([^{}]*[^{}\s])?/i,

    // ---------- Interpolation ---------
    interpolation: ($) =>
      seq(
        alias($._interpolation_start, '{{'),
        $._any_expression,
        optional(alias($._interpolation_comment, $.comment)),
        alias($._interpolation_end, '}}'),
      ),

    _binding_comment: (_) => token(seq('//', /[^"]*/)),
    _single_quoted_binding_comment: (_) => token(seq('//', /[^']*/)),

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

    // Angular's BIND_NAME_REGEXP: bind-x is [x], on-x is (x) and bindon-x is [(x)].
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
        choice($.binding_name, $.class_binding),
        optional($._binding_assignment),
      ),
    _canonical_event_binding: ($) =>
      seq(token(prec(1, 'on-')), alias($._event_name, $.binding_name), $._binding_assignment),
    _canonical_two_way_binding: ($) =>
      seq(token(prec(1, 'bindon-')), $.binding_name, $._binding_assignment),
    _canonical_animation_binding: ($) =>
      choice(
        seq(
          token(prec(1, 'bind-@')),
          optional('.'),
          $.binding_name,
          optional(field('trigger', $._binding_assignment)),
        ),
        seq(token(prec(1, 'on-@')), $.binding_name, $._binding_assignment),
      ),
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
            ...[$._double_quote, $._single_quote].map((quote) =>
              seq('=', quote, choice($.structural_expression, $.structural_declaration), quote),
            ),
          ),
        ),
      ),

    // Follows parseTemplateBindings: a first expression, then bindings in any order, each with an
    // optional `;` or `,` before it.
    structural_expression: ($) =>
      seq(
        $._any_expression,
        optional($._alias),
        repeat(
          seq(
            optional(choice(';', ',')),
            choice(
              $._then_template_expression,
              $._else_template_expression,
              $._context_expression,
              $.structural_assignment,
            ),
          ),
        ),
        optional($._structural_end),
      ),

    structural_declaration: ($) =>
      seq(
        alias('let', $.special_keyword),
        alias($._let_binding, $.structural_assignment),
        repeat(seq(optional(choice(';', ',')), $.structural_assignment)),
        optional($._structural_end),
      ),

    // A key with no value ends the bindings: Angular reads the next token as its value otherwise.
    _structural_end: ($) =>
      choice(';', ',', seq(optional(choice(';', ',')), alias($._bare_key, $.structural_assignment))),
    _bare_key: ($) => prec(1, field('name', $.identifier)),

    // A binding after the first. Only the binding right after the leading `let` takes an operator.
    structural_assignment: ($) =>
      choice(
        seq(alias('let', $.special_keyword), $._let_binding),
        prec(1, seq(field('name', $.identifier), ':', field('value', $.identifier))),
        seq(
          field('name', $.identifier),
          optional(':'),
          field('value', $._any_expression),
          optional($._alias),
        ),
        seq(field('name', $.identifier), $._alias),
      ),

    _let_binding: ($) =>
      choice(
        prec.left(
          PREC.ALIAS,
          seq(
            field('name', $.identifier),
            field('operator', choice($._structural_operator, '=')),
            field('value', $._any_expression),
            optional($._alias),
          ),
        ),
        seq(field('name', $.identifier), optional($._alias)),
      ),

    _structural_operator: ($) => prec(PREC.ALIAS, $.identifier),
    _alias: ($) => seq(alias('as', $.special_keyword), field('alias', $.identifier)),
    _then_template_expression: ($) =>
      seq(
        alias('then', $.special_keyword),
        optional(':'),
        $._template_reference,
        optional($._alias),
      ),
    _else_template_expression: ($) =>
      seq(
        alias('else', $.special_keyword),
        optional(':'),
        $._template_reference,
        optional($._alias),
      ),
    _template_reference: ($) => choice(prec(1, $.identifier), $._any_expression),
    _context_expression: ($) =>
      seq(alias('context', $.special_keyword), optional(':'), $._any_expression),

    // ---------- Bindings ----------
    property_binding: ($) =>
      seq('[', choice($.binding_name, $.class_binding), ']', optional($._binding_assignment)),
    event_binding: ($) =>
      seq('(', alias($._event_name, $.binding_name), ')', $._binding_assignment),
    two_way_binding: ($) => seq('[(', $.binding_name, ')]', $._binding_assignment),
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

    _binding_assignment: ($) =>
      choice(
        seq('=', alias($._empty_quoted_string, '""')),
        ...[
          [$._double_quote, $._binding_comment],
          [$._single_quote, $._single_quoted_binding_comment],
        ].map(([quote, comment]) =>
          seq(
            '=',
            quote,
            optional($._any_expression),
            repeat(seq(';', optional($._any_expression))),
            optional(alias(comment, $.comment)),
            quote,
          ),
        ),
        seq('=', $._unquoted_value_start, $._any_expression, $._unquoted_value_end),
      ),

    _unquoted_structural_directive: ($) =>
      seq(
        '*',
        alias($.attribute_name, $.identifier),
        '=',
        $._unquoted_value_start,
        alias($._any_expression, $.structural_expression),
        $._unquoted_value_end,
      ),

    binding_identifier: () => /[-a-zA-Z_\$][-a-zA-Z0-9_\$]*/,
    binding_name: ($) => $._binding_primitive,
    _binding_primitive: ($) =>
      choice(
        alias($.binding_identifier, $.identifier),
        alias($.binding_member_expression, $.member_expression),
      ),
    binding_member_expression: ($) =>
      seq(
        field('object', $._binding_primitive),
        alias($._binding_name_dot, '.'),
        choice(
          field('property', alias($.binding_identifier, $.identifier)),
          field('unit', $.style_unit),
        ),
      ),

    _event_name: ($) =>
      seq(
        optional(seq(field('target', alias($.binding_identifier, $.identifier)), ':')),
        $._binding_primitive,
      ),

    class_binding: ($) =>
      seq(
        alias('class', $.identifier),
        optional(seq(alias($._binding_name_dot, '.'), $.class_name)),
      ),

    class_name: () =>
      token(
        repeat1(
          choice(
            /[\!a-zA-Z0-9_\-\/:'"().]+/, // regular characters (no brackets)
            /\[[^\]]+\]/, // bracket pairs for arbitrary variants like [size='large']
          ),
        ),
      ),

    _normal_attribute: ($) =>
      seq(
        $.attribute_name,
        optional(seq('=', choice($._unquoted_attribute_value, $.quoted_attribute_value))),
      ),

    // A plain attribute value with interpolations in it, which Angular turns into a property
    // binding (_consumeAttributeValue in its lexer, then parsePropertyInterpolation).
    quoted_attribute_value: ($) =>
      choice(
        seq(
          "'",
          repeat(choice(alias($._single_quoted_value_text, $.attribute_value), $.interpolation)),
          "'",
        ),
        seq(
          '"',
          repeat(choice(alias($._double_quoted_value_text, $.attribute_value), $.interpolation)),
          '"',
        ),
      ),

    _unquoted_attribute_value: ($) =>
      seq(
        repeat1(choice(alias($._unquoted_value_text, $.attribute_value), $.interpolation)),
        $._unquoted_value_end,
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
        alias($._tagged_template, $.call_expression),
        $.non_null_expression,
      ),

    // Angular reads an assignment where it reads a property or key, so `a + b = c` is `a + (b = c)`.
    assignment_expression: ($) =>
      prec.right(
        PREC.ASSIGN,
        seq(field('name', $._primitive), '=', field('value', $._any_expression)),
      ),

    arrow_function: ($) =>
      prec.right(
        PREC.ARROW,
        seq(
          field('parameters', choice($.identifier, $.arrow_function_parameters)),
          alias(anySpelling('=>'), '=>'),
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
          [PREC.AND, anySpelling('&&')],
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
          [
            prec.left,
            PREC.RELATIONAL,
            choice(
              alias(anySpelling('<'), '<'),
              alias(anySpelling('<='), '<='),
              alias(anySpelling('>'), '>'),
              alias(anySpelling('>='), '>='),
              'in',
              'instanceof',
            ),
          ],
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
            field('left', $._primitive),
            field(
              'operator',
              choice(
                '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', alias(anySpelling('&&='), '&&='), '||=', '??=',
              ),
            ),
            field('right', $._expression),
          ),
        ),
      ),

    unary_expression: ($) =>
      prec(PREC.UNARY, seq(field('operator', $.unary_operator), field('value', $._expression))),

    unary_operator: () => choice('!', '+', '-', 'typeof', 'void'),

    update_expression: ($) => {
      const operator = field('operator', choice('++', '--'));
      return choice(
        prec.left(PREC.POSTFIX, seq(field('argument', $._primitive), operator)),
        prec(PREC.UNARY, seq(operator, field('argument', $._expression))),
      );
    },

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

    _tagged_template: ($) =>
      prec(
        PREC.MEMBER,
        seq(field('function', $._primitive), field('arguments', $.template_string)),
      ),

    non_null_expression: ($) => prec(PREC.MEMBER, seq($._primitive, '!')),

    arguments: ($) => seq($._argument, repeat(seq(',', $._argument))),

    _argument: ($) => choice($._any_expression, $.spread, $._timed_argument),

    _timed_argument: ($) => seq($.number, $.unit),

    spread: ($) => seq('...', $._any_expression),

    // ---------- Pipes ---------
    pipe_sequence: ($) => prec.right(repeat1(seq(alias('|', $.pipe_operator), $.pipe_call))),

    pipe_call: ($) =>
      prec.right(seq(field('name', $.identifier), optional(field('arguments', $.pipe_arguments)))),

    pipe_arguments: ($) => prec.right(repeat1($._pipe_argument)),
    _pipe_argument: ($) => prec(PREC.PIPE_ARGUMENT, seq(':', $._expression)),

    // ---------- Literals ----------
    regular_expression: ($) =>
      seq(
        '/',
        field('pattern', $.regular_expression_pattern),
        token.immediate(prec(1, '/')),
        optional(field('flags', $.regular_expression_flags)),
      ),

    regular_expression_pattern: (_) =>
      token.immediate(
        prec(
          -1,
          repeat1(
            choice(
              seq(
                '[',
                repeat(
                  choice(
                    /\\./, // escaped character
                    /[^\]\n\\]/, // any character besides ']', '\' or '\n'
                  ),
                ),
                ']',
              ),
              /\\./, // escaped character
              /[^/\\\[\n]/, // any character besides '[', '\', '/', '\n'
            ),
          ),
        ),
      ),

    regular_expression_flags: () => token.immediate(/[dgimsuvy]+/),

    template_string: ($) =>
      seq(
        $._backtick,
        repeat(
          choice(
            $.template_chars,
            alias($._template_dollar, $.template_chars),
            $.template_substitution,
          ),
        ),
        $._backtick,
      ),

    // A `$` that does not start `${` is a plain character.
    template_chars: (_) => token.immediate(prec(1, /(?:[^$`\\]|\\.|\$[^{`\\$])+/)),
    _template_dollar: (_) => token.immediate('$'),

    template_substitution: ($) => seq('${', $._any_expression, '}'),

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

    string: ($) =>
      choice(
        seq(
          $._double_quote,
          repeat(choice(token.immediate(/[^"]/), $._escape_sequence)),
          $._double_quote,
        ),
        seq(
          $._single_quote,
          repeat(choice(token.immediate(/[^']/), $._escape_sequence)),
          $._single_quote,
        ),
        seq(
          alias(token(choice('&quot;', '&#34;')), '"'),
          repeat(choice(token.immediate(/[^"]/), $._escape_sequence)),
          alias(token.immediate(choice('&quot;', '&#34;')), '"'),
        ),
        seq(
          alias(token(choice('&#39;', '&apos;')), "'"),
          repeat(choice(token.immediate(/[^']/), $._escape_sequence)),
          alias(token.immediate(choice('&#39;', '&apos;')), "'"),
        ),
      ),

    _escape_sequence: (_) =>
      token.immediate(
        seq(
          '\\',
          choice(
            /[^xu0-7]/,
            /[0-7]{1,3}/,
            /x[0-9a-fA-F]{2}/,
            /u[0-9a-fA-F]{4}/,
            /u\{[0-9a-fA-F]+\}/,
            /[\r?][\n\u2028\u2029]/,
          ),
        ),
      ),

    // Digits with `_` separators, an optional fraction, and an optional exponent, as Angular's lexer scans them.
    number: () =>
      /(\d+(_\d+)*(\.(\d+(_\d+)*)?)?|\.\d+(_\d+)*)([eE][+-]?\d+)?/,

    group: ($) => seq('(', $._any_expression, ')'),

    style_unit: () => choice('px', '%'),

    // ---------- Base ----------
    unit: () => choice('ms', 's'),

    _closing_bracket: (_) => token(prec(-1, '}')),
    _backtick: () => '`',
    // eslint-disable-next-line quotes
    _single_quote: () => "'",
    _double_quote: () => '"',
  },
});
