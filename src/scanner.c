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
  ICU_CASE_START,
  ICU_CASE_END,
};

typedef struct {
  Array(Tag) tags;
  // Whether the last token closed an element before a `<`. A start tag closes at most one element
  // (_pushContainer in ml_parser/parser.ts), so the tag that follows closes no other.
  bool closed_before_tag;
} Scanner;

#define MAX(a, b) ((a) > (b) ? (a) : (b))

static inline void advance(TSLexer *lexer) { lexer->advance(lexer, false); }

static inline void skip(TSLexer *lexer) { lexer->advance(lexer, true); }

static unsigned serialize(Scanner *scanner, char *buffer) {
  uint16_t tag_count =
      scanner->tags.size > INT16_MAX ? INT16_MAX : scanner->tags.size;
  uint16_t serialized_tag_count = 0;

  // The top bit of the tag count holds closed_before_tag.
  uint16_t count_and_flag = tag_count | scanner->closed_before_tag << 15;
  unsigned size = sizeof(tag_count);
  memcpy(&buffer[size], &count_and_flag, sizeof(count_and_flag));
  size += sizeof(count_and_flag);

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

  memcpy(&buffer[0], &serialized_tag_count, sizeof(serialized_tag_count));
  return size;
}

static void deserialize(Scanner *scanner, const char *buffer, unsigned length) {
  for (unsigned i = 0; i < scanner->tags.size; i++) {
    tag_free(&scanner->tags.contents[i]);
  }

  array_clear(&scanner->tags);
  scanner->closed_before_tag = false;

  if (length > 0) {
    unsigned size = 0;
    uint16_t tag_count = 0;
    uint16_t serialized_tag_count = 0;

    memcpy(&serialized_tag_count, &buffer[size], sizeof(serialized_tag_count));
    size += sizeof(serialized_tag_count);

    memcpy(&tag_count, &buffer[size], sizeof(tag_count));
    size += sizeof(tag_count);
    scanner->closed_before_tag = tag_count >> 15;
    tag_count &= INT16_MAX;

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

// Keeps the name's case, as Angular does: only `foreignObject` in that case stops namespace
// inheritance, and Angular matches an end tag to its element by the exact name (_popContainer in
// ml_parser/parser.ts).
static String scan_tag_name(TSLexer *lexer) {
  String tag_name = array_new();

  while (iswalnum(lexer->lookahead) || lexer->lookahead == '-' ||
         lexer->lookahead == ':') {
    array_push(&tag_name, lexer->lookahead);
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

// Whether the tag's local name, the part after its prefix and colon (_consumePrefixAndName in
// ml_parser/lexer.ts), is `foreignObject`, the only name whose tag definition stops namespace
// inheritance (getHtmlTagDefinition in ml_parser/html_tags.ts).
static bool is_foreign_object(const Tag *tag) {
  if (tag->type != CUSTOM) {
    return false;
  }
  const char *name = tag->custom_tag_name.contents;
  const char *colon = memchr(name, ':', tag->custom_tag_name.size);
  const char *local = colon ? colon + 1 : name;
  unsigned length = tag->custom_tag_name.size - (unsigned)(local - name);
  return length == 13 && memcmp(local, "foreignObject", 13) == 0;
}

// Angular puts an element in a namespace when its name has a prefix, when it is svg, math or
// foreignObject, or when its parent is in one and is not foreignObject (_getPrefix in
// ml_parser/parser.ts). An element at the top of an ICU case has no parent (_parseExpansionCase).
// No HTML tag definition applies to an element in a namespace.
static bool in_namespace(const Scanner *scanner, unsigned index) {
  for (unsigned i = index + 1; i-- > 0;) {
    const Tag *tag = &scanner->tags.contents[i];
    if (tag->type == ICU_CASE || (i < index && is_foreign_object(tag))) {
      return false;
    }
    if (tag->type == SVG || tag->type == MATH || is_foreign_object(tag) ||
        (tag->type == CUSTOM && tag->custom_tag_name.size > 1 &&
         memchr(tag->custom_tag_name.contents + 1, ':', tag->custom_tag_name.size - 1))) {
      return true;
    }
  }
  return false;
}

static bool void_element_open(const Scanner *scanner) {
  return scanner->tags.size > 0 && tag_is_void(array_back(&scanner->tags)) &&
         !in_namespace(scanner, scanner->tags.size - 1);
}

static bool scan_implicit_end_tag(Scanner *scanner, TSLexer *lexer, bool closed_before_tag) {
  // A tag in an ICU case closes no element outside it (_parseExpansionCase in ml_parser/parser.ts).
  Tag *parent = scanner->tags.size == 0 || array_back(&scanner->tags)->type == ICU_CASE
                    ? NULL
                    : array_back(&scanner->tags);

  bool is_closing_tag = false;
  if (lexer->lookahead == '/') {
    is_closing_tag = true;
    advance(lexer);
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
    for (unsigned i = scanner->tags.size; i > 0 && scanner->tags.contents[i - 1].type != ICU_CASE;
         i--) {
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
        (!closed_before_tag && !tag_can_contain(parent, &next_tag) &&
         !in_namespace(scanner, scanner->tags.size - 1)) ||
        ((parent->type == HTML || parent->type == HEAD || parent->type == BODY) && lexer->eof(lexer))
      )
  ) {
    pop_tag(scanner);
    scanner->closed_before_tag = !lexer->eof(lexer);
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

static bool scan(Scanner *scanner, TSLexer *lexer, const bool *valid_symbols) {
  bool closed_before_tag = scanner->closed_before_tag;
  scanner->closed_before_tag = false;

  if (valid_symbols[RAW_TEXT] && !valid_symbols[START_TAG_NAME] &&
      !valid_symbols[END_TAG_NAME]) {
    return scan_raw_text(scanner, lexer);
  }

  // Angular closes a void element before anything that follows its start tag (_closeVoidElement and
  // isClosedByChild in ml_parser/parser.ts), except an ICU expansion, which it adds to the element,
  // and a doctype or a processing instruction, which its tree builder skips.
  if (valid_symbols[IMPLICIT_END_TAG] && !valid_symbols[RAW_TEXT] && void_element_open(scanner)) {
    lexer->mark_end(lexer);
    int32_t first = lexer->lookahead;
    if (first == '{' || first == '<') {
      advance(lexer);
      int32_t second = lexer->lookahead;
      if ((first == '{' && second != '{') || (first == '<' && second == '?')) {
        return false;
      }
      if (first == '<' && second == '!') {
        advance(lexer);
        if (lexer->lookahead != '-' && lexer->lookahead != '[') {
          return false;
        }
      }
      // A start tag, `<` and an ASCII letter (_consumeTagOpen in ml_parser/lexer.ts), closes the
      // element as its parent.
      scanner->closed_before_tag = first == '<' && (second | 0x20) >= 'a' && (second | 0x20) <= 'z';
    }
    pop_tag(scanner);
    lexer->result_symbol = IMPLICIT_END_TAG;
    return true;
  }

  while (iswspace(lexer->lookahead)) {
    skip(lexer);
  }

  if (valid_symbols[ICU_CASE_START] && !valid_symbols[RAW_TEXT] && lexer->lookahead == '{') {
    advance(lexer);
    array_push(&scanner->tags, ((Tag){ICU_CASE, {0}}));
    lexer->result_symbol = ICU_CASE_START;
    return true;
  }

  if (valid_symbols[ICU_CASE_END] && !valid_symbols[RAW_TEXT] && lexer->lookahead == '}' &&
      scanner->tags.size > 0 && array_back(&scanner->tags)->type == ICU_CASE) {
    advance(lexer);
    pop_tag(scanner);
    lexer->result_symbol = ICU_CASE_END;
    return true;
  }

  switch (lexer->lookahead) {
  case '<':
    lexer->mark_end(lexer);
    advance(lexer);

    if (lexer->lookahead == '!') {
      advance(lexer);
      return scan_comment(lexer);
    }

    if (valid_symbols[IMPLICIT_END_TAG]) {
      return scan_implicit_end_tag(scanner, lexer, closed_before_tag);
    }
    break;

  case '\0':
    if (valid_symbols[IMPLICIT_END_TAG]) {
      return scan_implicit_end_tag(scanner, lexer, closed_before_tag);
    }
    break;

  case '/':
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
        Tag tag = (Tag){INTERPOLATION, {0}};
        array_push(&scanner->tags, tag);
        lexer->result_symbol = INTERPOLATION_START;
        return true;
      }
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
      return true;
    }
    break;

  case '"':
    if (valid_symbols[EMPTY_QUOTED_STRING]) {
      lexer->mark_end(lexer);
      advance(lexer);
      if (lexer->lookahead == '"') {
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
