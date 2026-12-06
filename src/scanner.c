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
} Scanner;

#define MAX(a, b) ((a) > (b) ? (a) : (b))

static inline void advance(TSLexer *lexer) { lexer->advance(lexer, false); }

static inline void skip(TSLexer *lexer) { lexer->advance(lexer, true); }

static unsigned serialize(Scanner *scanner, char *buffer) {
  uint16_t tag_count =
      scanner->tags.size > UINT16_MAX ? UINT16_MAX : scanner->tags.size;
  uint16_t serialized_tag_count = 0;

  unsigned size = sizeof(tag_count);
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

  memcpy(&buffer[0], &serialized_tag_count, sizeof(serialized_tag_count));
  return size;
}

static void deserialize(Scanner *scanner, const char *buffer, unsigned length) {
  for (unsigned i = 0; i < scanner->tags.size; i++) {
    tag_free(&scanner->tags.contents[i]);
  }

  array_clear(&scanner->tags);

  if (length > 0) {
    unsigned size = 0;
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

// A tag's name splits at its first `:` into a prefix and a local name, unless the name starts with
// the `:` (_consumePrefixAndName in ml_parser/lexer.ts). Only a custom tag can have a prefix.
static const char *prefix_colon(const Tag *tag) {
  if (tag->type != CUSTOM || tag->custom_tag_name.size < 2) {
    return NULL;
  }
  return memchr(tag->custom_tag_name.contents + 1, ':', tag->custom_tag_name.size - 1);
}

// The local name of a custom tag, as a view into its name.
static String local_name(const Tag *tag) {
  const char *colon = prefix_colon(tag);
  char *start = colon ? (char *)colon + 1 : tag->custom_tag_name.contents;
  uint32_t size = tag->custom_tag_name.size - (uint32_t)(start - tag->custom_tag_name.contents);
  return (String){.contents = start, .size = size, .capacity = size};
}

// Whether the tag's local name is `foreignObject`, the only name whose tag definition stops
// namespace inheritance (getHtmlTagDefinition in ml_parser/html_tags.ts).
static bool is_foreign_object(const Tag *tag) {
  if (tag->type != CUSTOM) {
    return false;
  }
  String local = local_name(tag);
  return local.size == 13 && memcmp(local.contents, "foreignObject", 13) == 0;
}

// The local name's tag type, which tag_type_for_name finds in any case.
static TagType local_type(const Tag *tag) {
  if (tag->type != CUSTOM) {
    return tag->type;
  }
  String local = local_name(tag);
  return tag_type_for_name(&local);
}

// Whether two tags have the same local name: a custom one as written, and an HTML one by its type.
static bool same_local_name(const Tag *a, const Tag *b) {
  if (a->type == CUSTOM && b->type == CUSTOM) {
    String x = local_name(a);
    String y = local_name(b);
    return x.size == y.size && memcmp(x.contents, y.contents, x.size) == 0;
  }
  return local_type(a) == local_type(b);
}

typedef struct {
  const char *contents;
  unsigned size;
} Prefix;

// The prefix that a tag's name gives it: the one written before its colon, or the implicit one of
// svg, math and foreignObject (implicitNamespacePrefix in ml_parser/html_tags.ts).
static Prefix own_prefix(const Tag *tag) {
  const char *colon = prefix_colon(tag);
  if (colon) {
    return (Prefix){tag->custom_tag_name.contents,
                    (unsigned)(colon - tag->custom_tag_name.contents)};
  }
  if (tag->type == SVG || is_foreign_object(tag)) {
    return (Prefix){"svg", 3};
  }
  if (tag->type == MATH) {
    return (Prefix){"math", 4};
  }
  return (Prefix){NULL, 0};
}

// The namespace prefix Angular gives a tag whose closest element is the one below `below` on the
// stack: its own, or else that element's, unless that element is foreignObject (_getPrefix in
// ml_parser/parser.ts). An element at the top of an ICU case has no parent (_parseExpansionCase).
static Prefix resolve_prefix(const Scanner *scanner, const Tag *tag, unsigned below) {
  for (;;) {
    Prefix prefix = own_prefix(tag);
    if (prefix.size > 0 || below == 0) {
      return prefix;
    }
    tag = &scanner->tags.contents[--below];
    if (tag->type == ICU_CASE || is_foreign_object(tag)) {
      return (Prefix){NULL, 0};
    }
  }
}

// Whether the element at `index` is in a namespace, where no HTML tag definition applies.
static bool in_namespace(const Scanner *scanner, unsigned index) {
  return resolve_prefix(scanner, &scanner->tags.contents[index], index).size > 0;
}

// Whether an end tag closes the element at `index`. Angular resolves the end tag's prefix as a
// start tag's in the same place, and closes the element with the same prefix and local name
// (_consumeElementEndTag, _getElementFullName and _popContainer in ml_parser/parser.ts). So
// `</g>` closes `<svg:g>` in svg, and `</foreignObject>` closes `<svg:foreignObject>`.
static bool end_tag_closes(const Scanner *scanner, const Tag *end_tag, unsigned index) {
  const Tag *tag = &scanner->tags.contents[index];
  if (!same_local_name(tag, end_tag)) {
    return false;
  }
  Prefix element = resolve_prefix(scanner, tag, index);
  Prefix end = resolve_prefix(scanner, end_tag, scanner->tags.size);
  return element.size == end.size &&
         (end.size == 0 || memcmp(element.contents, end.contents, end.size) == 0);
}

static bool void_element_open(const Scanner *scanner) {
  return scanner->tags.size > 0 && tag_is_void(array_back(&scanner->tags)) &&
         !in_namespace(scanner, scanner->tags.size - 1);
}

static bool scan_implicit_end_tag(Scanner *scanner, TSLexer *lexer) {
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
    if (scanner->tags.size > 0 && end_tag_closes(scanner, &next_tag, scanner->tags.size - 1)) {
      tag_free(&next_tag);
      return false;
    }

    // Otherwise, dig deeper and queue implicit end tags (to be nice in
    // the case of malformed HTML)
    for (unsigned i = scanner->tags.size; i > 0 && scanner->tags.contents[i - 1].type != ICU_CASE;
         i--) {
      if (end_tag_closes(scanner, &next_tag, i - 1)) {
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
  if (scanner->tags.size > 0 && end_tag_closes(scanner, &tag, scanner->tags.size - 1)) {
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
  if (valid_symbols[RAW_TEXT] && !valid_symbols[START_TAG_NAME] &&
      !valid_symbols[END_TAG_NAME]) {
    return scan_raw_text(scanner, lexer);
  }

  // Angular closes a void element before anything that follows its start tag (_closeVoidElement and
  // isClosedByChild in ml_parser/parser.ts), except an ICU expansion, which it adds to the element.
  if (valid_symbols[IMPLICIT_END_TAG] && !valid_symbols[RAW_TEXT] && void_element_open(scanner)) {
    lexer->mark_end(lexer);
    if (lexer->lookahead == '{') {
      advance(lexer);
      if (lexer->lookahead != '{') {
        return false;
      }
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
      return scan_implicit_end_tag(scanner, lexer);
    }
    break;

  case '\0':
    if (valid_symbols[IMPLICIT_END_TAG]) {
      return scan_implicit_end_tag(scanner, lexer);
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
