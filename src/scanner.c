#include "tag.h"
#include "tree_sitter/parser.h"

#include <wctype.h>

enum TokenType {
  START_TAG_NAME,
  SCRIPT_START_TAG_NAME,
  STYLE_START_TAG_NAME,
  END_TAG_NAME,
  ERRONEOUS_END_TAG_NAME,
  SELF_CLOSING_TAG_DELIMITER,
  IMPLICIT_END_TAG,
  RAW_TEXT,
  COMMENT,
  INTERPOLATION_START,
  INTERPOLATION_END,
  CONTROL_FLOW_START,
  EMPTY_QUOTED_STRING,
  INTERPOLATION_COMMENT,
  INTERPOLATION_TEXT,
  UNQUOTED_VALUE_START,
  UNQUOTED_VALUE_END,
  DOUBLE_QUOTED_VALUE_TEXT,
  SINGLE_QUOTED_VALUE_TEXT,
  UNQUOTED_VALUE_TEXT,
};

// Text that Angular's lexer still reads as part of the last interpolation.
typedef enum {
  NO_INTERPOLATION_TEXT,
  // The interpolation comment made the lexer consume the first '}' of the "}}" that ends the
  // expression, so the interpolation goes on as text after that "}}".
  TEXT_AFTER_COMMENT_BRACE,
  // The interpolation has no end, so the text goes on after its "{{".
  TEXT_AFTER_UNCLOSED_START,
} InterpolationText;

typedef struct {
  Array(Tag) tags;
  InterpolationText interpolation_text;
} Scanner;

#define MAX(a, b) ((a) > (b) ? (a) : (b))

static inline void advance(TSLexer *lexer) { lexer->advance(lexer, false); }

static inline void skip(TSLexer *lexer) { lexer->advance(lexer, true); }

static unsigned serialize(Scanner *scanner, char *buffer) {
  uint16_t tag_count =
      scanner->tags.size > UINT16_MAX ? UINT16_MAX : scanner->tags.size;
  uint16_t serialized_tag_count = 0;

  buffer[0] = (char)scanner->interpolation_text;
  unsigned size = 1 + sizeof(serialized_tag_count);
  memcpy(&buffer[size], &tag_count, sizeof(tag_count));
  size += sizeof(tag_count);

  for (; serialized_tag_count < tag_count; serialized_tag_count++) {
    Tag tag = scanner->tags.contents[serialized_tag_count];

    if (tag.type == CUSTOM) {
      unsigned name_length = tag.custom_tag_name.size;
      if (name_length > UINT8_MAX) {
        name_length = UINT8_MAX;
      }

      if (size + 2 + name_length >= TREE_SITTER_SERIALIZATION_BUFFER_SIZE) {
        break;
      }

      // TODO try to cast to char
      buffer[size++] =
          (unsigned char)tag.type; // <-- This is because otherwise it is read
                                   // as a negative value
      buffer[size++] = (unsigned char)name_length;
      strncpy(&buffer[size], tag.custom_tag_name.contents, name_length);
      size += name_length;
    } else {
      if (size + 1 >= TREE_SITTER_SERIALIZATION_BUFFER_SIZE) {
        break;
      }
      buffer[size++] = (char)tag.type;
    }
  }

  memcpy(&buffer[1], &serialized_tag_count, sizeof(serialized_tag_count));
  return size;
}

static void deserialize(Scanner *scanner, const char *buffer, unsigned length) {
  for (unsigned i = 0; i < scanner->tags.size; i++) {
    tag_free(&scanner->tags.contents[i]);
  }

  array_clear(&scanner->tags);
  scanner->interpolation_text = NO_INTERPOLATION_TEXT;

  if (length > 0) {
    scanner->interpolation_text = (InterpolationText)buffer[0];
    unsigned size = 1;
    uint16_t tag_count = 0;
    uint16_t serialized_tag_count = 0;

    memcpy(&serialized_tag_count, &buffer[size], sizeof(serialized_tag_count));
    size += sizeof(serialized_tag_count);

    memcpy(&tag_count, &buffer[size], sizeof(tag_count));
    size += sizeof(tag_count);

    array_reserve(&scanner->tags, tag_count);

    if (tag_count > 0) {
      unsigned iter = 0;

      for (iter = 0; iter < serialized_tag_count; iter++) {
        Tag tag = tag_new();

        // Try to cast to char
        tag.type =
            (unsigned char)buffer[size++]; // <-- This is because otherwise it
                                           // is read as a negative value
        if (tag.type == CUSTOM) {
          uint16_t name_length = (uint8_t)buffer[size++];
          array_reserve(&tag.custom_tag_name, name_length);
          tag.custom_tag_name.size = name_length;
          memcpy(tag.custom_tag_name.contents, &buffer[size], name_length);
          size += name_length;
        }
        array_push(&scanner->tags, tag);
      }
      // add zero tags if we didn't read enough, this is because the
      // buffer had no more room but we held more tags.
      for (; iter < tag_count; iter++) {
        array_push(&scanner->tags, tag_new());
      }
    }
  }
}

static String scan_tag_name(TSLexer *lexer) {
  String tag_name = array_new();

  while (iswalnum(lexer->lookahead) || lexer->lookahead == '-' ||
         lexer->lookahead == ':') {
    array_push(&tag_name, towupper(lexer->lookahead));
    advance(lexer);
  }

  return tag_name;
}

static bool scan_comment(TSLexer *lexer) {
  if (lexer->lookahead != '-') {
    return false;
  }
  advance(lexer);

  if (lexer->lookahead != '-') {
    return false;
  }
  advance(lexer);

  unsigned dashes = 0;
  while (lexer->lookahead) {
    switch (lexer->lookahead) {
    case '-':
      ++dashes;
      break;
    case '>':
      if (dashes >= 2) {
        lexer->result_symbol = COMMENT;
        advance(lexer);
        lexer->mark_end(lexer);
        return true;
      }
    default:
      dashes = 0;
    }
    advance(lexer);
  }
  return false;
}

static bool scan_raw_text(Scanner *scanner, TSLexer *lexer) {
  if (scanner->tags.size == 0) {
    return false;
  }

  lexer->mark_end(lexer);

  const char *end_delimiter = array_back(&scanner->tags)->type == SCRIPT ? "</SCRIPT" : "</STYLE";

  unsigned delimiter_index = 0;
  while (lexer->lookahead) {
    if (towupper(lexer->lookahead) == end_delimiter[delimiter_index]) {
      delimiter_index++;
      if (delimiter_index == strlen(end_delimiter)) {
        break;
      }
      advance(lexer);
    } else {
      delimiter_index = 0;
      advance(lexer);
      lexer->mark_end(lexer);
    }
  }

  lexer->result_symbol = RAW_TEXT;
  return true;
}

static void pop_tag(Scanner *scanner) {
  Tag popped_tag = array_pop(&scanner->tags);
  tag_free(&popped_tag);
}

static bool scan_implicit_end_tag(Scanner *scanner, TSLexer *lexer) {
  Tag *parent = scanner->tags.size == 0 ? NULL : array_back(&scanner->tags);

  bool is_closing_tag = false;
  if (lexer->lookahead == '/') {
    is_closing_tag = true;
    advance(lexer);
  } else {
    if (parent && tag_is_void(parent)) {
      pop_tag(scanner);
      lexer->result_symbol = IMPLICIT_END_TAG;
      return true;
    }
  }

  String tag_name = scan_tag_name(lexer);
  if (tag_name.size == 0 && !lexer->eof(lexer)) {
    array_delete(&tag_name);
    return false;
  }

  Tag next_tag = tag_for_name(tag_name);

  if (is_closing_tag) {
    // The tag correctly closes the topmost element on the stack
    if (scanner->tags.size > 0 && tag_eq(array_back(&scanner->tags), &next_tag)) {
      tag_free(&next_tag);
      return false;
    }

    // Otherwise, dig deeper and queue implicit end tags (to be nice in
    // the case of malformed HTML)
    for (unsigned i = scanner->tags.size; i > 0; i--) {
      if (scanner->tags.contents[i - 1].type == next_tag.type) {
        pop_tag(scanner);
        lexer->result_symbol = IMPLICIT_END_TAG;
        tag_free(&next_tag);
        return true;
      }
    }
  } else if (
      parent &&
      (
        !tag_can_contain(parent, &next_tag) ||
        ((parent->type == HTML || parent->type == HEAD || parent->type == BODY) && lexer->eof(lexer))
      )
  ) {
    pop_tag(scanner);
    lexer->result_symbol = IMPLICIT_END_TAG;
    tag_free(&next_tag);
    return true;
  }

  tag_free(&next_tag);
  return false;
}

static bool scan_start_tag_name(Scanner *scanner, TSLexer *lexer) {
  String tag_name = scan_tag_name(lexer);
  if (tag_name.size == 0) {
    array_delete(&tag_name);
    return false;
  }

  Tag tag = tag_for_name(tag_name);
  array_push(&scanner->tags, tag);

  switch (tag.type) {
  case SCRIPT:
    lexer->result_symbol = SCRIPT_START_TAG_NAME;
    break;
  case STYLE:
    lexer->result_symbol = STYLE_START_TAG_NAME;
    break;
  default:
    lexer->result_symbol = START_TAG_NAME;
    break;
  }
  return true;
}

static bool scan_end_tag_name(Scanner *scanner, TSLexer *lexer) {
  String tag_name = scan_tag_name(lexer);

  if (tag_name.size == 0) {
    array_delete(&tag_name);
    return false;
  }

  Tag tag = tag_for_name(tag_name);
  if (scanner->tags.size > 0 && tag_eq(array_back(&scanner->tags), &tag)) {
    pop_tag(scanner);
    lexer->result_symbol = END_TAG_NAME;
  } else {
    lexer->result_symbol = ERRONEOUS_END_TAG_NAME;
  }

  tag_free(&tag);
  return true;
}

static bool scan_self_closing_tag_delimiter(Scanner *scanner, TSLexer *lexer) {
  advance(lexer);
  if (lexer->lookahead == '>') {
    advance(lexer);
    if (scanner->tags.size > 0) {
      pop_tag(scanner);
      lexer->result_symbol = SELF_CLOSING_TAG_DELIMITER;
    }
    return true;
  }
  return false;
}

// How Angular's template lexer reads an interpolation (_consumeInterpolation in
// packages/compiler/src/ml_parser/lexer.ts). Each step starts by checking for a tag start or "}}",
// which end the interpolation, and for "//". It then consumes one character, and one more after a
// backslash. After "//" that character is consumed without the checks, so "//}}" does not end the
// interpolation. Inside quotes, only the check for a tag start remains, and after "//" no quote
// opens.
enum InterpolationStep { CHECKED, SECOND_SLASH, AFTER_COMMENT, AFTER_BACKSLASH };

static bool is_tag_start(int32_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '/' || c == '!' || c == '?';
}

static bool is_quote(int32_t c) { return c == '"' || c == '\'' || c == '`'; }

static enum InterpolationStep next_step(enum InterpolationStep step, int32_t c) {
  return step != AFTER_BACKSLASH && c == '\\' ? AFTER_BACKSLASH : CHECKED;
}

typedef struct {
  enum InterpolationStep step;
  int32_t quote;
  bool comment;
} InterpolationLexer;

// Reads one character, given the character after it, and says whether the lexer ends the
// interpolation at a tag start there. The lexer also ends it at a "}}" it checks, but the
// expression parser always finds an end at or before that "}}" (expression_ends_at).
static bool tag_starts_at(InterpolationLexer *state, int32_t c, int32_t next) {
  enum InterpolationStep step = state->step;
  if (step == CHECKED && c == '<' && is_tag_start(next)) {
    return true;
  }
  if (step == CHECKED && !state->quote && c == '/' && next == '/') {
    state->comment = true;
    state->step = SECOND_SLASH;
    return false;
  }
  if (step == SECOND_SLASH) {
    state->step = AFTER_COMMENT;
    return false;
  }
  if (step != AFTER_BACKSLASH && c == state->quote) {
    state->quote = 0;
  } else if (step != AFTER_BACKSLASH && !state->comment && !state->quote && is_quote(c)) {
    state->quote = c;
  }
  state->step = next_step(step, c);
  return false;
}

// How Angular's expression parser finds the end of an interpolation (splitInterpolation,
// _getInterpolationEndIndex and _forEachUnquotedChar in
// packages/compiler/src/expression_parser/parser.ts). It ends at the first "}}" outside quotes, or
// after a "//" outside quotes, at the next "}}". A quote after an odd number of backslashes neither
// opens nor closes a string.
typedef struct {
  int32_t quote;
  unsigned backslashes;
  bool comment;
} ExpressionEnd;

// Reads one character, given the character after it, and says whether the expression ends there.
static bool expression_ends_at(ExpressionEnd *end, int32_t c, int32_t next) {
  if (end->comment) {
    return c == '}' && next == '}';
  }
  bool toggles_quote =
      is_quote(c) && (!end->quote || end->quote == c) && end->backslashes % 2 == 0;
  end->backslashes = c == '\\' ? end->backslashes + 1 : 0;
  if (toggles_quote) {
    end->quote = end->quote ? 0 : c;
    return false;
  }
  if (end->quote) {
    return false;
  }
  end->comment = c == '/' && next == '/';
  return c == '}' && next == '}';
}

// Whether the "{{" just read starts an interpolation in text. The expression parser looks for the
// end of the expression up to where the lexer ends the interpolation. Without an end, the "{{" stays
// text.
static bool interpolation_closes_in_text(TSLexer *lexer) {
  ExpressionEnd end = {0};
  InterpolationLexer state = {CHECKED, 0, false};
  while (!lexer->eof(lexer)) {
    int32_t c = lexer->lookahead;
    advance(lexer);
    if (expression_ends_at(&end, c, lexer->lookahead)) {
      return true;
    }
    if (tag_starts_at(&state, c, lexer->lookahead)) {
      return false;
    }
  }
  return false;
}

// The rest of an interpolation without an end, after its "{{". Angular reads it as text up to the
// tag start or the end of input where the lexer ends the interpolation. The text so far ends at the
// last character that is not whitespace.
static bool scan_unclosed_interpolation(TSLexer *lexer) {
  lexer->result_symbol = INTERPOLATION_TEXT;
  InterpolationLexer state = {CHECKED, 0, false};
  while (!lexer->eof(lexer)) {
    int32_t c = lexer->lookahead;
    advance(lexer);
    if (tag_starts_at(&state, c, lexer->lookahead)) {
      return true;
    }
    if (!iswspace(c)) {
      lexer->mark_end(lexer);
    }
  }
  return true;
}

// A comment in an interpolation, starting at "//". Angular's expression parser ends the
// expression at the first "}}" after "//", so the comment ends there too.
static bool scan_interpolation_comment(Scanner *scanner, TSLexer *lexer) {
  advance(lexer);
  if (lexer->lookahead != '/') {
    return false;
  }
  advance(lexer);

  enum InterpolationStep step = AFTER_COMMENT;
  while (!lexer->eof(lexer)) {
    int32_t c = lexer->lookahead;
    if (c == '}') {
      lexer->mark_end(lexer);
    }
    advance(lexer);

    if (c == '}' && lexer->lookahead == '}') {
      if (step != CHECKED) {
        scanner->interpolation_text = TEXT_AFTER_COMMENT_BRACE;
      }
      lexer->result_symbol = INTERPOLATION_COMMENT;
      return true;
    }
    if (step == CHECKED && c == '/' && lexer->lookahead == '/') {
      advance(lexer);
      step = AFTER_COMMENT;
    } else {
      step = next_step(step, c);
    }
  }
  return false;
}

// The text after "}}" that Angular's lexer still reads as part of the interpolation, when a
// comment consumed the first '}' of that "}}". It runs to the next "}}" that the lexer checks, a tag
// start or the end of input, and stops before a "{{", where the expression parser starts the next
// interpolation. The text so far ends at the last character the lexer has checked.
static bool scan_interpolation_text(TSLexer *lexer) {
  lexer->result_symbol = INTERPOLATION_TEXT;
  enum InterpolationStep step = CHECKED;
  while (!lexer->eof(lexer)) {
    int32_t c = lexer->lookahead;
    advance(lexer);

    if (c == '{' && lexer->lookahead == '{') {
      return true;
    }
    if (step == CHECKED) {
      if (c == '<' && is_tag_start(lexer->lookahead)) {
        return true;
      }
      if (c == '}' && lexer->lookahead == '}') {
        advance(lexer);
        lexer->mark_end(lexer);
        return true;
      }
      if (c == '/' && lexer->lookahead == '/') {
        advance(lexer);
        lexer->mark_end(lexer);
        step = AFTER_COMMENT;
        continue;
      }
    }
    if (!iswspace(c)) {
      lexer->mark_end(lexer);
    }
    step = next_step(step, c);
  }
  return true;
}

static bool is_unquoted_value_end(int32_t c) {
  return iswspace(c) || c == '>' || c == '<' || c == '/' || c == '\'' || c == '"' ||
         c == '=' || c == '\0';
}

static const char *const SUPPORTED_BLOCKS[] = {
    "if",    "else",        "for",     "switch",   "case",  "default", "empty",
    "defer", "placeholder", "loading", "boundary", "error", "content", "let",
};

static bool block_name_follows(TSLexer *lexer) {
  char name[12];
  unsigned length = 0;
  while (length < sizeof(name) && lexer->lookahead >= 'a' &&
         lexer->lookahead <= 'z') {
    name[length++] = (char)lexer->lookahead;
    advance(lexer);
  }

  for (unsigned i = 0; i < sizeof(SUPPORTED_BLOCKS) / sizeof(SUPPORTED_BLOCKS[0]); i++) {
    size_t block_length = strlen(SUPPORTED_BLOCKS[i]);
    if (block_length <= length &&
        strncmp(name, SUPPORTED_BLOCKS[i], block_length) == 0) {
      return true;
    }
  }
  return false;
}

// Whether the lexer is at the end of an attribute value: its closing quote, or for a value without
// quotes, a character that ends a name (isNameEnd in packages/compiler/src/ml_parser/lexer.ts).
static bool at_value_end(TSLexer *lexer, int32_t quote) {
  return lexer->eof(lexer) ||
         (quote ? lexer->lookahead == quote : is_unquoted_value_end(lexer->lookahead));
}

// Whether the "{{" just read starts an interpolation in an attribute value. Angular's expression
// parser looks for the end of the expression in the rest of the value.
static bool interpolation_closes_in_value(TSLexer *lexer, int32_t quote) {
  ExpressionEnd end = {0};
  while (!at_value_end(lexer, quote)) {
    int32_t c = lexer->lookahead;
    advance(lexer);
    if (expression_ends_at(&end, c, lexer->lookahead)) {
      return true;
    }
  }
  return false;
}

// A part of an attribute value. Angular's lexer reads the value up to its end with interpolations in
// it (_consumeAttributeValue and _consumeWithInterpolation in
// packages/compiler/src/ml_parser/lexer.ts). Text ends before a "{{" that starts an interpolation.
// After a "{{" without an end, the rest of the value is text.
static bool scan_attribute_value(Scanner *scanner, TSLexer *lexer, int32_t quote,
                                 enum TokenType text_symbol) {
  lexer->result_symbol = text_symbol;
  bool text = false;
  while (!at_value_end(lexer, quote)) {
    bool brace = lexer->lookahead == '{';
    if (brace) {
      lexer->mark_end(lexer);
    }
    advance(lexer);
    if (!brace || lexer->lookahead != '{') {
      text = true;
      continue;
    }
    advance(lexer);
    if (!text) {
      lexer->mark_end(lexer);
    }
    if (interpolation_closes_in_value(lexer, quote)) {
      if (!text) {
        Tag tag = (Tag){INTERPOLATION, {0}};
        array_push(&scanner->tags, tag);
        lexer->result_symbol = INTERPOLATION_START;
      }
      return true;
    }
    text = true;
  }
  lexer->mark_end(lexer);
  return text;
}

static bool scan(Scanner *scanner, TSLexer *lexer, const bool *valid_symbols) {
  InterpolationText pending_text = scanner->interpolation_text;
  scanner->interpolation_text = NO_INTERPOLATION_TEXT;

  if (valid_symbols[RAW_TEXT] && !valid_symbols[START_TAG_NAME] &&
      !valid_symbols[END_TAG_NAME]) {
    return scan_raw_text(scanner, lexer);
  }

  bool interpolation_text =
      pending_text == TEXT_AFTER_COMMENT_BRACE && valid_symbols[INTERPOLATION_TEXT];
  if (interpolation_text && lexer->lookahead == '}') {
    // Angular's lexer checks the second '}' of the "}}" before this text with the next character.
    advance(lexer);
    lexer->mark_end(lexer);
    lexer->result_symbol = INTERPOLATION_TEXT;
    return true;
  }

  if (valid_symbols[UNQUOTED_VALUE_END] && !valid_symbols[RAW_TEXT] &&
      is_unquoted_value_end(lexer->lookahead)) {
    lexer->result_symbol = UNQUOTED_VALUE_END;
    return true;
  }

  if (valid_symbols[DOUBLE_QUOTED_VALUE_TEXT] && !valid_symbols[RAW_TEXT]) {
    return scan_attribute_value(scanner, lexer, '"', DOUBLE_QUOTED_VALUE_TEXT);
  }

  if (valid_symbols[SINGLE_QUOTED_VALUE_TEXT] && !valid_symbols[RAW_TEXT]) {
    return scan_attribute_value(scanner, lexer, '\'', SINGLE_QUOTED_VALUE_TEXT);
  }

  while (iswspace(lexer->lookahead)) {
    skip(lexer);
  }

  // A '<' or '{' can start a tag or an interpolation, so the cases below look past it first.
  bool unclosed_text =
      pending_text == TEXT_AFTER_UNCLOSED_START && valid_symbols[INTERPOLATION_TEXT];
  if (unclosed_text && !lexer->eof(lexer) && lexer->lookahead != '<') {
    return scan_unclosed_interpolation(lexer);
  }
  if (interpolation_text && !lexer->eof(lexer) && lexer->lookahead != '<' &&
      lexer->lookahead != '{') {
    return scan_interpolation_text(lexer);
  }

  if (valid_symbols[UNQUOTED_VALUE_START] && !valid_symbols[RAW_TEXT] &&
      !is_unquoted_value_end(lexer->lookahead)) {
    lexer->result_symbol = UNQUOTED_VALUE_START;
    return true;
  }

  if (valid_symbols[UNQUOTED_VALUE_TEXT] && !valid_symbols[RAW_TEXT]) {
    return scan_attribute_value(scanner, lexer, 0, UNQUOTED_VALUE_TEXT);
  }

  switch (lexer->lookahead) {
  case '<':
    lexer->mark_end(lexer);
    advance(lexer);

    if (interpolation_text && !is_tag_start(lexer->lookahead)) {
      lexer->mark_end(lexer);
      return scan_interpolation_text(lexer);
    }

    if (unclosed_text && !is_tag_start(lexer->lookahead)) {
      lexer->mark_end(lexer);
      return scan_unclosed_interpolation(lexer);
    }

    if (lexer->lookahead == '!') {
      advance(lexer);
      return scan_comment(lexer);
    }

    if (valid_symbols[IMPLICIT_END_TAG]) {
      return scan_implicit_end_tag(scanner, lexer);
    }
    break;

  case '\0':
    if (valid_symbols[IMPLICIT_END_TAG]) {
      return scan_implicit_end_tag(scanner, lexer);
    }
    break;

  case '/':
    if (valid_symbols[INTERPOLATION_COMMENT] && !valid_symbols[INTERPOLATION_START]) {
      return scan_interpolation_comment(scanner, lexer);
    }
    if (valid_symbols[SELF_CLOSING_TAG_DELIMITER]) {
      return scan_self_closing_tag_delimiter(scanner, lexer);
    }
    break;

  case '{':
    if (valid_symbols[INTERPOLATION_START]) {
      lexer->mark_end(lexer);
      advance(lexer);

      if (lexer->lookahead == '{') {
        advance(lexer);
        lexer->mark_end(lexer);
        if (!interpolation_closes_in_text(lexer)) {
          scanner->interpolation_text = TEXT_AFTER_UNCLOSED_START;
          lexer->result_symbol = INTERPOLATION_TEXT;
          return valid_symbols[INTERPOLATION_TEXT];
        }
        Tag tag = (Tag){INTERPOLATION, {0}};
        array_push(&scanner->tags, tag);
        lexer->result_symbol = INTERPOLATION_START;
        return true;
      }
    } else if (interpolation_text) {
      advance(lexer);
    }
    if (interpolation_text) {
      lexer->mark_end(lexer);
      return scan_interpolation_text(lexer);
    }
    break;

  case '}':
    if (valid_symbols[INTERPOLATION_END]) {
      lexer->mark_end(lexer);
      advance(lexer);

    if (lexer->lookahead == '}' &&
        scanner->tags.size > 0 &&
        array_back(&scanner->tags)->type == INTERPOLATION) {
        advance(lexer);
        lexer->mark_end(lexer);
        // VEC_POP(scanner->tags);
        pop_tag(scanner);
        scanner->interpolation_text = pending_text;
        lexer->result_symbol = INTERPOLATION_END;
        return true;
      }
    }

    break;

  case '@':
    if (valid_symbols[CONTROL_FLOW_START]) {
      advance(lexer);
      lexer->mark_end(lexer);
      lexer->result_symbol = CONTROL_FLOW_START;
      return block_name_follows(lexer);
    }
    break;

  case '"':
  case '\'':
    if (valid_symbols[EMPTY_QUOTED_STRING]) {
      int32_t quote = lexer->lookahead;
      lexer->mark_end(lexer);
      advance(lexer);
      if (lexer->lookahead == quote) {
        advance(lexer);
        lexer->mark_end(lexer);
        lexer->result_symbol = EMPTY_QUOTED_STRING;
        return true;
      }
    }
    break;

  default:
    if ((valid_symbols[START_TAG_NAME] || valid_symbols[END_TAG_NAME]) &&
        !valid_symbols[RAW_TEXT]) {
      return valid_symbols[START_TAG_NAME] ? scan_start_tag_name(scanner, lexer)
                                           : scan_end_tag_name(scanner, lexer);
    }
  }

  return false;
}

void *tree_sitter_angular_external_scanner_create() {
  Scanner *scanner = (Scanner *)ts_calloc(1, sizeof(Scanner));
  return scanner;
}

bool tree_sitter_angular_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
  Scanner *scanner = (Scanner *)payload;
  return scan(scanner, lexer, valid_symbols);
}

unsigned tree_sitter_angular_external_scanner_serialize(void *payload, char *buffer) {
  Scanner *scanner = (Scanner *)payload;
  return serialize(scanner, buffer);
}

void tree_sitter_angular_external_scanner_deserialize(void *payload, const char *buffer, unsigned length) {
  Scanner *scanner = (Scanner *)payload;
  deserialize(scanner, buffer, length);
}

void tree_sitter_angular_external_scanner_destroy(void *payload) {
  Scanner *scanner = (Scanner *)payload;
  for (unsigned i = 0; i < scanner->tags.size; i++) {
    tag_free(&scanner->tags.contents[i]);
  }
  array_delete(&scanner->tags);
  ts_free(scanner);
}
