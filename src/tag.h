#include "tree_sitter/array.h"

#include <string.h>

// Angular's void elements come first (getHtmlTagDefinition in ml_parser/html_tags.ts).
typedef enum {
  AREA,
  BASE,
  BR,
  COL,
  EMBED,
  HR,
  IMG,
  INPUT,
  LINK,
  META,
  PARAM,
  SOURCE,
  TRACK,
  WBR,
  END_OF_VOID_TAGS,

  A,
  ABBR,
  ADDRESS,
  ARTICLE,
  ASIDE,
  AUDIO,
  B,
  BDI,
  BDO,
  BLOCKQUOTE,
  BODY,
  BUTTON,
  CANVAS,
  CAPTION,
  CITE,
  CODE,
  COLGROUP,
  DATA,
  DATALIST,
  DD,
  DEL,
  DETAILS,
  DFN,
  DIALOG,
  DIV,
  DL,
  DT,
  EM,
  FIELDSET,
  FIGCAPTION,
  FIGURE,
  FOOTER,
  FORM,
  H1,
  H2,
  H3,
  H4,
  H5,
  H6,
  HEAD,
  HEADER,
  HGROUP,
  HTML,
  I,
  IFRAME,
  INS,
  KBD,
  LABEL,
  LEGEND,
  LI,
  MAIN,
  MAP,
  MARK,
  MATH,
  MENU,
  METER,
  NAV,
  NOSCRIPT,
  OBJECT,
  OL,
  OPTGROUP,
  OPTION,
  OUTPUT,
  P,
  PICTURE,
  PRE,
  PROGRESS,
  Q,
  RB,
  RP,
  RT,
  RTC,
  RUBY,
  S,
  SAMP,
  SCRIPT,
  SECTION,
  SELECT,
  SLOT,
  SMALL,
  SPAN,
  STRONG,
  STYLE,
  SUB,
  SUMMARY,
  SUP,
  SVG,
  TABLE,
  TBODY,
  TD,
  TEMPLATE,
  TEXTAREA,
  TFOOT,
  TH,
  THEAD,
  TIME,
  TITLE,
  TR,
  U,
  UL,
  VAR,
  VIDEO,
  // Angular's interpolation syntax
  INTERPOLATION,
  // An interpolation in the text of a style element, which only svg or math has
  RAW_INTERPOLATION,
  CONTROL_FLOW,
  // The start of an ICU case, whose nodes have no parent outside it
  ICU_CASE,

  CUSTOM,

  END_,
} TagType;

typedef Array(char) String;

typedef struct {
  char tag_name[16];
  TagType tag_type;
} TagMapEntry;

typedef struct {
  TagType type;
  String custom_tag_name;
} Tag;

const TagMapEntry TAG_TYPES_BY_TAG_NAME[] = {
    {"AREA", AREA},
    {"BASE", BASE},
    {"BR", BR},
    {"COL", COL},
    {"EMBED", EMBED},
    {"HR", HR},
    {"IMG", IMG},
    {"INPUT", INPUT},
    {"LINK", LINK},
    {"META", META},
    {"PARAM", PARAM},
    {"SOURCE", SOURCE},
    {"TRACK", TRACK},
    {"WBR", WBR},
    {"A", A},
    {"ABBR", ABBR},
    {"ADDRESS", ADDRESS},
    {"ARTICLE", ARTICLE},
    {"ASIDE", ASIDE},
    {"AUDIO", AUDIO},
    {"B", B},
    {"BDI", BDI},
    {"BDO", BDO},
    {"BLOCKQUOTE", BLOCKQUOTE},
    {"BODY", BODY},
    {"BUTTON", BUTTON},
    {"CANVAS", CANVAS},
    {"CAPTION", CAPTION},
    {"CITE", CITE},
    {"CODE", CODE},
    {"COLGROUP", COLGROUP},
    {"DATA", DATA},
    {"DATALIST", DATALIST},
    {"DD", DD},
    {"DEL", DEL},
    {"DETAILS", DETAILS},
    {"DFN", DFN},
    {"DIALOG", DIALOG},
    {"DIV", DIV},
    {"DL", DL},
    {"DT", DT},
    {"EM", EM},
    {"FIELDSET", FIELDSET},
    {"FIGCAPTION", FIGCAPTION},
    {"FIGURE", FIGURE},
    {"FOOTER", FOOTER},
    {"FORM", FORM},
    {"H1", H1},
    {"H2", H2},
    {"H3", H3},
    {"H4", H4},
    {"H5", H5},
    {"H6", H6},
    {"HEAD", HEAD},
    {"HEADER", HEADER},
    {"HGROUP", HGROUP},
    {"HTML", HTML},
    {"I", I},
    {"IFRAME", IFRAME},
    {"INS", INS},
    {"KBD", KBD},
    {"LABEL", LABEL},
    {"LEGEND", LEGEND},
    {"LI", LI},
    {"MAIN", MAIN},
    {"MAP", MAP},
    {"MARK", MARK},
    {"MATH", MATH},
    {"MENU", MENU},
    {"METER", METER},
    {"NAV", NAV},
    {"NOSCRIPT", NOSCRIPT},
    {"OBJECT", OBJECT},
    {"OL", OL},
    {"OPTGROUP", OPTGROUP},
    {"OPTION", OPTION},
    {"OUTPUT", OUTPUT},
    {"P", P},
    {"PICTURE", PICTURE},
    {"PRE", PRE},
    {"PROGRESS", PROGRESS},
    {"Q", Q},
    {"RB", RB},
    {"RP", RP},
    {"RT", RT},
    {"RTC", RTC},
    {"RUBY", RUBY},
    {"S", S},
    {"SAMP", SAMP},
    {"SCRIPT", SCRIPT},
    {"SECTION", SECTION},
    {"SELECT", SELECT},
    {"SLOT", SLOT},
    {"SMALL", SMALL},
    {"SPAN", SPAN},
    {"STRONG", STRONG},
    {"STYLE", STYLE},
    {"SUB", SUB},
    {"SUMMARY", SUMMARY},
    {"SUP", SUP},
    {"SVG", SVG},
    {"TABLE", TABLE},
    {"TBODY", TBODY},
    {"TD", TD},
    {"TEMPLATE", TEMPLATE},
    {"TEXTAREA", TEXTAREA},
    {"TFOOT", TFOOT},
    {"TH", TH},
    {"THEAD", THEAD},
    {"TIME", TIME},
    {"TITLE", TITLE},
    {"TR", TR},
    {"U", U},
    {"UL", UL},
    {"VAR", VAR},
    {"VIDEO", VIDEO},
    {"CUSTOM", CUSTOM},
};

// The children that close an open p element (closedByChildren in ml_parser/html_tags.ts).
static const TagType TAG_TYPES_THAT_CLOSE_PARAGRAPHS[] = {
    ADDRESS, ARTICLE, ASIDE,  BLOCKQUOTE, DIV,     DL,   FIELDSET, FOOTER,  FORM,
    H1,      H2,      H3,     H4,         H5,      H6,   HEADER,   HGROUP,  HR,
    MAIN,    NAV,     OL,     P,          PRE,     SECTION, TABLE, UL,
};

// Angular looks up a tag definition by the name as written and then in lower case
// (getHtmlTagDefinition in ml_parser/html_tags.ts), so HTML names match in any case.
static TagType tag_type_for_name(const String *tag_name) {
  for (size_t i = 0; i < sizeof(TAG_TYPES_BY_TAG_NAME) / sizeof(TAG_TYPES_BY_TAG_NAME[0]); i++) {
    const TagMapEntry *entry = &TAG_TYPES_BY_TAG_NAME[i];
    if (strlen(entry->tag_name) != tag_name->size) {
      continue;
    }
    unsigned j = 0;
    while (j < tag_name->size &&
           (tag_name->contents[j] >= 'a' && tag_name->contents[j] <= 'z'
                ? tag_name->contents[j] - 'a' + 'A'
                : tag_name->contents[j]) == entry->tag_name[j]) {
      j++;
    }
    if (j == tag_name->size) {
      return entry->tag_type;
    }
  }
  return CUSTOM;
}

static inline Tag tag_new() {
  Tag tag;
  tag.type = END_;
  tag.custom_tag_name = (String) array_new();
  return tag;
}

static inline Tag tag_for_name(String name) {
  Tag tag = tag_new();
  tag.type = tag_type_for_name(&name);

  if (tag.type == CUSTOM) {
    tag.custom_tag_name = name;
  } else {
    array_delete(&name);
  }

  return tag;
}

static inline void tag_free(Tag *tag) {
  if (tag->type == CUSTOM) {
    array_delete(&tag->custom_tag_name);
  }
}

static inline bool tag_is_void(const Tag *self) {
  return self->type < END_OF_VOID_TAGS;
}

static bool tag_eq(const Tag *self, const Tag *other) {
  if (self->type != other->type) return false;

  if (self->type == CUSTOM) {
    if (self->custom_tag_name.size != other->custom_tag_name.size) {
      return false;
    }

    if (memcmp(
          self->custom_tag_name.contents,
          other->custom_tag_name.contents,
          self->custom_tag_name.size
          ) != 0) {
      return false;
    }
  }

  return true;
}

// Whether an open element stays open when a child starts in it: Angular closes it when its tag
// definition lists the child in closedByChildren (getHtmlTagDefinition in ml_parser/html_tags.ts).
static bool tag_can_contain(Tag *self, const Tag *other) {
  TagType child = other->type;

  switch (self->type) {
  case P:
    for (size_t i = 0; i < sizeof(TAG_TYPES_THAT_CLOSE_PARAGRAPHS) / sizeof(TagType); i++) {
      if (child == TAG_TYPES_THAT_CLOSE_PARAGRAPHS[i]) {
        return false;
      }
    }
    return true;

  case THEAD:
  case TBODY:
    return child != TBODY && child != TFOOT;

  case TFOOT:
    return child != TBODY;

  case TR:
    return child != TR;

  case TD:
  case TH:
    return child != TD && child != TH;

  case LI:
    return child != LI;

  case DT:
  case DD:
    return child != DT && child != DD;

  case RB:
  case RT:
  case RP:
    return child != RB && child != RT && child != RTC && child != RP;

  case RTC:
    return child != RB && child != RTC && child != RP;

  case OPTGROUP:
    return child != OPTGROUP;

  case OPTION:
    return child != OPTION && child != OPTGROUP;

  default:
    return true;
  }
}
