# SPDX-License-Identifier: GPL-3.0-only
"""Reviewed build-time translation transforms from Rotorflight EdgeTX Suite.

Derived from .vscode/scripts/precompile_i18n.py and resolve_i18n_tags.py
at https://github.com/rotorflight/rotorflight-lua-edgetx-suite/tree/d95e32f85103262f1daecca94bd1e0ef15f063b1
The precompiler is adapted to pure text input/output. CLI and file-write
functions are omitted; development archives supply data only.
"""
import json, re
from pathlib import Path
import shlex
import html
import re as _re

# --- replace your TAG_RE with this (note: IGNORECASE for transforms) ---
TAG_RE = re.compile(
    r'@i18n\(\s*([^)@,]+?)\s*(?:,\s*(upper|lower))?\s*\)'      # @i18n(key[, basic_mod])
    r'((?::[a-z_]+(?:\([^@]*?\))?)*)@',                        # :t1(...):t2 ...
    flags=re.IGNORECASE
)

def _coerce_atom(s: str):
    # try int -> float -> bareword -> string
    try:
        return int(s)
    except ValueError:
        try:
            return float(s)
        except ValueError:
            if s.lower() in ('true', 'false'):
                return s.lower() == 'true'
            return s  # leave as string

def _parse_chain(chain: str):
    """
    chain like ':truncate(10):suffix("…"):replace("x","y",1)'
    -> [('truncate',[10],{}), ('suffix',['…'],{}), ('replace',['x','y',1],{})]
    """
    if not chain:
        return []
    out = []
    # find all segments like :name(args?)
    for seg in filter(None, chain.split(':')):
        m = _re.match(r'([a-z_][a-z0-9_]*)\s*(?:\((.*)\))?$', seg, flags=_re.IGNORECASE)
        if not m:
            continue
        name, argstr = m.group(1).lower(), (m.group(2) or '').strip()
        args = []
        if argstr:
            # shlex handles quotes and commas inside quotes poorly by default;
            # split on commas at top level (no nested parens in our simple grammar).
            parts = []
            current = ''
            depth = 0
            for ch in argstr:
                if ch == '(':
                    depth += 1
                    current += ch
                elif ch == ')':
                    depth = max(0, depth - 1)
                    current += ch
                elif ch == ',' and depth == 0:
                    parts.append(current.strip())
                    current = ''
                else:
                    current += ch
            if current.strip():
                parts.append(current.strip())
            # now strip quotes with shlex (supports "…" or '…')
            for p in parts:
                parsed = shlex.split(p) if p else []
                if len(parsed) == 1:
                    args.append(_coerce_atom(parsed[0]))
                elif len(parsed) == 0:
                    args.append('')
                else:
                    # if someone wrote unescaped spaces not in quotes, join them
                    args.append(_coerce_atom(' '.join(parsed)))
        out.append((name, args, {}))
    return out

def _upperfirst(s: str) -> str:
    return s[:1].upper() + s[1:].lower() if s else s

def _truncate(s: str, n: int, ellipsis: str | None = None) -> str:
    if n < 0:
        return s
    if len(s) <= n:
        return s
    if ellipsis:
        if n <= len(ellipsis):
            return ellipsis[:n]
        return s[: n - len(ellipsis)] + ellipsis
    return s[:n]

def _collapse_ws(s: str) -> str:
    return _re.sub(r'\s+', ' ', s).strip()

def _slice(s: str, start: int, end: int | None = None) -> str:
    return s[start:end]  # Python slicing semantics

def _ensure_char(c: str) -> str:
    return c[0] if isinstance(c, str) and c else ' '

TRANSFORMS = {
    # case
    'upper': lambda s: s.upper(),
    'lower': lambda s: s.lower(),
    'upperfirst': _upperfirst,
    'capitalize': lambda s: s[:1].upper() + s[1:],
    'title': lambda s: s.title(),
    'swapcase': lambda s: s.swapcase(),

    # trim / spacing
    'trim': lambda s: s.strip(),
    'ltrim': lambda s: s.lstrip(),
    'rtrim': lambda s: s.rstrip(),
    'collapse_ws': _collapse_ws,

    # length / slicing / padding
    'truncate': lambda s, n, ellipsis=None: _truncate(s, int(n), ellipsis),
    'slice': _slice,
    'padleft': lambda s, width, char=' ': s.rjust(int(width), _ensure_char(char)),
    'padright': lambda s, width, char=' ': s.ljust(int(width), _ensure_char(char)),
    'center': lambda s, width, char=' ': s.center(int(width), _ensure_char(char)),

    # find / replace
    'replace': lambda s, old, new, count=None: s.replace(str(old), str(new), int(count) if count is not None else -1),
    'remove': lambda s, pattern: _re.sub(str(pattern), '', s),
    'keep': lambda s, pattern: ' '.join(_re.findall(str(pattern), s)),
    'strip_prefix': lambda s, p: s[len(p):] if s.startswith(str(p)) else s,
    'strip_suffix': lambda s, p: s[:-len(p)] if len(p) and s.endswith(str(p)) else s,
    'prefix': lambda s, p: str(p) + s,
    'suffix': lambda s, p: s + str(p),

    # escaping
    'escape_html': lambda s: html.escape(s, quote=True),
    'escape_json': lambda s: s.replace('\\', '\\\\').replace('"', r'\"'),
}

def apply_transform_pipeline(s: str, basic_mod: str | None, chain: str, stats: dict) -> str:
    # basic_mod from @i18n(key, upper|lower)
    if basic_mod:
        fn = TRANSFORMS.get(basic_mod.lower())
        if fn:
            s = fn(s)

    for name, args, _ in _parse_chain(chain):
        fn = TRANSFORMS.get(name)
        if not fn:
            stats.setdefault('unknown_transform', {}).setdefault(name, 0)
            stats['unknown_transform'][name] += 1
            continue
        try:
            s = fn(s, *args)
        except Exception as e:
            stats.setdefault('transform_errors', []).append(f"{name}({args}) -> {e}")
    return s


def _strip_lua_line_comment(line: str) -> str:
    """Strip a Lua line comment outside a short quoted string.

    The translation-table loader accepts single- and double-quoted strings on
    one line. Backslash parity decides whether a matching quote closes the
    string; long-bracket strings and block comments are outside that grammar.
    """
    quote = None
    backslashes = 0

    for index, char in enumerate(line):
        if quote is not None:
            if char == '\\':
                backslashes += 1
                continue
            if char == quote and backslashes % 2 == 0:
                quote = None
            backslashes = 0
            continue

        if char == '"' or char == "'":
            quote = char
        elif char == '-' and index + 1 < len(line) and line[index + 1] == '-':
            return line[:index]

    return line


def load_translations(path: Path) -> dict:
    if path.suffix.lower() == '.lua':
        with path.open('r', encoding='utf-8') as f:
            lines = f.readlines()

        json_str = ""
        for line in lines:
            line = _strip_lua_line_comment(line)
            stripped = line.strip()
            if not stripped:
                continue

            if stripped == "return {":
                json_str += "{\n"
                continue

            m = re.match(r'^(?:\[\s*["\']([a-zA-Z0-9_]+)["\']\s*\]|([a-zA-Z0-9_]+))\s*=\s*\{\s*$', stripped)
            if m:
                key = m.group(1) or m.group(2)
                json_str += f'"{key}": {{\n'
                continue

            m = re.match(r'^(?:\[\s*["\']([a-zA-Z0-9_]+)["\']\s*\]|([a-zA-Z0-9_]+))\s*=\s*(.*?),?$', stripped)
            if m:
                key = m.group(1) or m.group(2)
                val = m.group(3).strip()

                # If val is a table on a single line, e.g. { name = "Flight Tuning" }
                if val.startswith('{') and val.endswith('}'):
                    val_content = val[1:-1].strip()
                    int_m = re.match(r'^(?:\[\s*["\']([a-zA-Z0-9_]+)["\']\s*\]|([a-zA-Z0-9_]+))\s*=\s*["\'](.*?)["\']$', val_content)
                    if int_m:
                        int_key = int_m.group(1) or int_m.group(2)
                        val = f'{{"{int_key}": "{int_m.group(3)}"}}'
                # If val is a string literal, decode its escapes and dump as valid JSON string
                elif (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
                    inner = val[1:-1]
                    raw_bytes = inner.encode('utf-8', errors='replace')
                    try:
                        import codecs
                        decoded_bytes, _ = codecs.escape_decode(raw_bytes)
                        val_str = decoded_bytes.decode('utf-8', errors='replace')
                    except Exception:
                        val_str = inner
                    val = json.dumps(val_str, ensure_ascii=False)

                json_str += f'"{key}": {val},\n'
                continue

            if stripped == "}" or stripped == "}," or stripped == "};":
                json_str += "},\n"
                continue

            json_str += line

        json_str = re.sub(r',\s*([\]}])', r'\1', json_str)
        json_str = re.sub(r',\s*$', '', json_str)

        try:
            return json.loads(json_str)
        except Exception as e:
            print(f"Failed to parse Lua translation table {path} as JSON: {e}")
            raise

    with path.open('r', encoding='utf-8') as f:
        return json.load(f)



def resolve_key(tree: dict, dotted: str):
    """
    Walk dotted path. If the leaf is a dict like
    { english: "...", translation: "...", reverse_text: true/false },
    prefer 'translation', fall back to 'english'. Otherwise cast to str.
    """
    node = tree
    for part in dotted.split('.'):
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]

    # Leaf handling
    if isinstance(node, dict):
        reverse_flag = node.get('reverse_text') if isinstance(node.get('reverse_text'), bool) else None
        # common schema: english/translation/needs_translation
        if 'translation' in node and isinstance(node['translation'], (str, int, float)):
            return str(node['translation']), reverse_flag
        if 'english' in node and isinstance(node['english'], (str, int, float)):
            return str(node['english']), reverse_flag
        # if dict but not the expected shape, refuse
        return None

    if node is None:
        return None

    # Primitive leaf
    return str(node), None

def apply_modifier(s: str, mod: str | None):
    if not mod:
        return s
    if mod == 'upper':
        return s.upper()
    if mod == 'lower':
        return s.lower()
    return s  # unknown modifier, ignore

def _sanitize_for_insertion(s: str) -> str:
    """
    Ensure:
      - any CRLF/CR become LF,
      - literal backslash-n sequences are written for line breaks,
      - double quotes are escaped.
    """
    # Normalize all newlines to LF
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    # Turn actual LF characters into the two-character sequence \n
    s = s.replace("\n", r"\n")
    # Escape double quotes
    s = s.replace('"', r'\"')
    return s

def _reverse_text_for_hebrew_display(s: str) -> str:
    # Reverse each logical line to compensate for environments that render RTL text backwards.
    normalized = s.replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(line[::-1] for line in normalized.split("\n"))

def _contains_hebrew_chars(s: str) -> bool:
    return _re.search(r'[\u0590-\u05FF]', s) is not None

def _should_reverse_text(text: str, reverse_flag: bool | None) -> bool:
    if reverse_flag is True:
        return True
    if reverse_flag is False:
        return False
    return _contains_hebrew_chars(text)


def replace_tags_in_text(text: str, translations: dict, stats: dict, fallback_translations: dict = None):
    def _sub(m: re.Match):
        key = m.group(1).strip()
        basic_mod = m.group(2)  # upper|lower
        chain = m.group(3) or ''  # like ':truncate(10):suffix("…")'

        # Parse inline fallback if present
        inline_fallback = None
        if '|' in key:
            key, inline_fallback = key.split('|', 1)
            # Decode the inline fallback
            inline_fallback = (inline_fallback
                               .replace('__PIPE__', '|')
                               .replace('__RPAREN__', ')')
                               .replace('__LPAREN__', '(')
                               .replace('__COMMA__', ',')
                               .replace('__AT__', '@'))

        ALIASES = {
            "app.pages.setup_controls.": "app.modules.controls.",
            "app.modules.esc_tools.name": "app.modules.esc_motors.esc_tools",
            "widgets.governor.THR-OFF": "widgets.governor.THROFF",
        }
        for old, new in ALIASES.items():
            if key.startswith(old):
                key = new + key[len(old):]
                break

        resolved = resolve_key(translations, key)
        if resolved is None and fallback_translations is not None:
            resolved = resolve_key(fallback_translations, key)

        if resolved is None:
            if inline_fallback is not None:
                # The key is in neither bundle, so the pilot reads the call's own English
                # in every locale. The build still finishes; the key is counted so that the
                # run says which ones, instead of looking like a deliberate English default.
                stats.setdefault('fallback_only', {}).setdefault(key, 0)
                stats['fallback_only'][key] += 1
                resolved_text, reverse_flag = inline_fallback, False
            else:
                stats.setdefault('unresolved', {}).setdefault(key, 0)
                stats['unresolved'][key] += 1
                return m.group(0)  # leave tag untouched
        else:
            resolved_text, reverse_flag = resolved

        # apply pipeline then sanitize for insertion into code
        resolved_text = apply_transform_pipeline(str(resolved_text), basic_mod, chain, stats)
        if _should_reverse_text(resolved_text, reverse_flag):
            resolved_text = _reverse_text_for_hebrew_display(resolved_text)
        resolved_text = _sanitize_for_insertion(resolved_text)
        return resolved_text

    new_text, n = TAG_RE.subn(_sub, text)
    return new_text, n


def precompile_text(content, filename):

    def encode_fallback(s):
        return s.replace('|', '__PIPE__').replace(')', '__RPAREN__').replace('(', '__LPAREN__').replace(',', '__COMMA__').replace('@', '__AT__')

    # 1. Find pageT / Common.pageT prefix
    m_prefix = re.search(r'(?:pageT|Common\.pageT)\s*\(\s*["\']([^"\']+)["\']\s*\)', content)
    prefix = m_prefix.group(1) if m_prefix else None

    # 2. If it's a help file, let's also look for keyPrefix
    if not prefix:
        m_keyprefix = re.search(r'keyPrefix\s*=\s*["\']([^"\']+)["\']', content)
        if m_keyprefix:
            prefix = m_keyprefix.group(1)
            # Remove the "app.pages." from keyPrefix if it's there
            if prefix.startswith("app.pages."):
                prefix = prefix[10:]

    # 2b. A page built by Common.buildSimplePage names its own key as the second argument,
    # so it needs neither a pageT call nor a keyPrefix local to be resolvable. Without this
    # such a page produces no marker at all and ships its English fallbacks in every locale.
    if not prefix:
        m_simple = re.search(r'buildSimplePage\s*\(\s*[^,]+,\s*["\']([^"\']+)["\']', content)
        if m_simple:
            prefix = m_simple.group(1)

    if prefix:
        full_prefix = f"app.pages.{prefix}"

        # The cross-page form -- Common.t with a page key of its own, with or without a
        # fallback -- names the page whose block it borrows a key from. It is substituted
        # BEFORE the generic pageText/t pattern below, because both can match the same
        # call and only this one resolves the borrowed page key.
        def sub_commont(m):
            page_key = m.group(1)
            key = m.group(2)
            if m.group(4) is not None:
                fallback = encode_fallback(m.group(4))
                return f'"@i18n(app.pages.{page_key}.{key}|{fallback})@"'
            return f'"@i18n(app.pages.{page_key}.{key})@"'
        pattern_common = r'\bCommon\.t\s*\(\s*(?:(?:[a-zA-Z0-9_.]+\.)?i18n|nil)\s*,\s*["\']([^"\']+)["\']\s*,\s*["\']([^"\']+)["\'](?:\s*,\s*(["\'])(.*?)\3)?\s*\)'
        new_content, count = re.subn(pattern_common, sub_commont, content)
        if count > 0:
            content = new_content

        # Replace pageText(i18n, "key", "fallback") or pageText(ctx.i18n, "key", "fallback") or t(i18n, "key", "fallback") or t(ctx.i18n, "key")
        # The i18n argument may also be guarded, pageText(ctx and ctx.i18n, "key", "fallback"):
        # the marker never uses that argument, and without the guard form every such call
        # shipped as written and showed its English fallback in every locale.
        pattern = r'(?<![\w.])(?:pageText|t)\s*\(\s*(?:(?:[a-zA-Z0-9_.]+\s+and\s+)?(?:[a-zA-Z0-9_.]+\.)?i18n|nil)\s*,\s*["\']([^"\']+)["\'](?:\s*,\s*(["\'])(.*?)\2)?\s*\)'
        def sub_pagetext(m):
            key = m.group(1)
            # A fallback that is itself a marker is not carried inside this one: the resolver
            # makes a single pass, so it would reach the radio as marker text. Without it a key
            # that no bundle has stops the build, as the bare marker did.
            if m.group(3) is not None and not m.group(3).startswith("@i18n("):
                fallback = encode_fallback(m.group(3))
                return f'"@i18n({full_prefix}.{key}|{fallback})@"'
            return f'"@i18n({full_prefix}.{key})@"'
        new_content, count = re.subn(pattern, sub_pagetext, content)
        if count > 0:
            content = new_content

        # Support titleKey = "key", titleFallback = "fallback"
        pattern_title = r'\btitleKey\s*=\s*["\']([^"\']+)["\']\s*,\s*titleFallback\s*=\s*(["\'])(.*?)\2'
        def sub_title(m):
            key = m.group(1)
            fallback = encode_fallback(m.group(3))
            return f'titleKey = "{key}", titleFallback = "@i18n({full_prefix}.{key}|{fallback})@"'
        new_content, count = re.subn(pattern_title, sub_title, content)
        if count > 0:
            content = new_content

        # Support labelKey = "key", labelFallback = "fallback" or fallback = "fallback"
        pattern_label = r'\blabelKey\s*=\s*["\']([^"\']+)["\']\s*,\s*(labelFallback|fallback)\s*=\s*(["\'])(.*?)\3'
        def sub_label(m):
            key = m.group(1)
            prop = m.group(2)
            fallback = encode_fallback(m.group(4))
            return f'labelKey = "{key}", {prop} = "@i18n({full_prefix}.{key}|{fallback})@"'
        new_content, count = re.subn(pattern_label, sub_label, content)
        if count > 0:
            content = new_content

        # Support valueKey = "key", valueFallback = "fallback" -- the other half of the
        # row that labelKey/labelFallback above covers. A settings row carries both, and
        # resolving only the label leaves every value in English.
        pattern_value = r'\bvalueKey\s*=\s*["\']([^"\']+)["\']\s*,\s*(valueFallback|fallback)\s*=\s*(["\'])(.*?)\3'
        def sub_value(m):
            key = m.group(1)
            prop = m.group(2)
            fallback = encode_fallback(m.group(4))
            return f'valueKey = "{key}", {prop} = "@i18n({full_prefix}.{key}|{fallback})@"'
        new_content, count = re.subn(pattern_value, sub_value, content)
        if count > 0:
            content = new_content

        # 3. If it's a help file with fallback = { ... }
        m_fallback = re.search(r'fallback\s*=\s*\{(.*?)\}', content, re.DOTALL)
        if m_fallback:
            fallback_block = m_fallback.group(1)
            strings = re.findall(r'(["\'])(.*?)\1', fallback_block)
            new_block = fallback_block
            for idx, (quote, string) in enumerate(strings):
                fallback = encode_fallback(string)
                tag = f'"@i18n({full_prefix}.help_p{idx+1}|{fallback})@"'
                new_block = new_block.replace(f'{quote}{string}{quote}', tag, 1)
            content = content.replace(fallback_block, new_block, 1)

    # 3b. The section header of a simple settings page. It is passed POSITIONALLY --
    # buildSimplePage(ctx, "pageKey", "sectionKey", "Fallback", rows) -- so none of the
    # key = value patterns above can see it, and it stayed English in every locale.
    pattern_section = (r'(\bbuildSimplePage\s*\(\s*[^,]+,\s*)(["\'])([^"\']+)\2(\s*,\s*)'
                       r'(["\'])([^"\']+)\5(\s*,\s*)(["\'])(.*?)\8')
    def sub_section(m):
        page_key, section_key = m.group(3), m.group(6)
        fallback = encode_fallback(m.group(9))
        return (f'{m.group(1)}"{page_key}"{m.group(4)}"{section_key}"{m.group(7)}'
                f'"@i18n(app.pages.{page_key}.{section_key}|{fallback})@"')
    new_content, count = re.subn(pattern_section, sub_section, content)
    if count > 0:
        content = new_content

    # 4. Header buttons in header.lua
    if filename == "header.lua":
        pattern_header = r'\bt\s*\(\s*["\']([^"\']+)["\']\s*,\s*(["\'])(.*?)\2\s*\)'
        def sub_header(m):
            key = m.group(1)
            fallback = encode_fallback(m.group(3))
            return f'"@i18n(app.actions.{key}|{fallback})@"'
        new_content, count = re.subn(pattern_header, sub_header, content)
        if count > 0:
            content = new_content

    # 5. Widget dynamic translation in runtime.lua & fullscreen_menu.lua
    # Pattern: (t and t("widgets.dashboard.key")) or "fallback"
    pattern_widget_t_and_t = r'\(?\s*\(?\s*\bt\s+and\s+t\s*\(\s*["\']([^"\']+)["\']\s*\)\s*\)?\s*\)?\s*or\s*(["\'])(.*?)\2'
    def sub_widget_t_and_t(m):
        key = m.group(1)
        fallback = encode_fallback(m.group(3))
        return f'"@i18n({key}|{fallback})@"'
    new_content, count = re.subn(pattern_widget_t_and_t, sub_widget_t_and_t, content)
    if count > 0:
        content = new_content

    # Pattern: t("widgets.dashboard.key", "fallback")
    pattern_widget_t = r'\bt\s*\(\s*["\'](widgets\.dashboard\.[^"\']+)["\']\s*,\s*(["\'])(.*?)\2\s*\)'
    def sub_widget_t(m):
        key = m.group(1)
        fallback = encode_fallback(m.group(3))
        return f'"@i18n({key}|{fallback})@"'
    new_content, count = re.subn(pattern_widget_t, sub_widget_t, content)
    if count > 0:
        content = new_content

    # Pattern: state.i18n and state.i18n.t and state.i18n.t("key") or "fallback"
    pattern_i18n_full = r'\b(?:[a-zA-Z0-9_]+\.)?i18n\s+and\s+(?:[a-zA-Z0-9_]+\.)?i18n\.t\s+and\s+(?:[a-zA-Z0-9_]+\.)?i18n\.t\s*\(\s*["\']([^"\']+)["\']\s*\)\s*or\s*(["\'])(.*?)\2'
    def sub_i18n_full(m):
        key = m.group(1)
        fallback = encode_fallback(m.group(3))
        return f'"@i18n({key}|{fallback})@"'
    new_content, count = re.subn(pattern_i18n_full, sub_i18n_full, content)
    if count > 0:
        content = new_content

    # Pattern: tr and tr("key") or "fallback"
    pattern_tr_or = r'\btr\s+and\s+tr\s*\(\s*["\']([^"\']+)["\']\s*\)\s*or\s*(["\'])(.*?)\2'
    def sub_tr_or(m):
        key = m.group(1)
        fallback = encode_fallback(m.group(3))
        return f'"@i18n({key}|{fallback})@"'
    new_content, count = re.subn(pattern_tr_or, sub_tr_or, content)
    if count > 0:
        content = new_content

    # Pattern: tr("key", "fallback")
    pattern_tr_call = r'\btr\s*\(\s*["\']([a-zA-Z0-9_]+\.[a-zA-Z0-9_\.]+)["\']\s*,\s*(["\'])(.*?)\2\s*\)'
    def sub_tr_call(m):
        key = m.group(1)
        fallback = encode_fallback(m.group(3))
        return f'"@i18n({key}|{fallback})@"'
    new_content, count = re.subn(pattern_tr_call, sub_tr_call, content)
    if count > 0:
        content = new_content

    # Pattern: i18n.t("key")
    pattern_i18n_t = r'\b(?:[a-zA-Z0-9_]+\.)?i18n\.t\s*\(\s*["\']([^"\']+)["\']\s*\)'
    new_content, count = re.subn(pattern_i18n_t, lambda m: f'"@i18n({m.group(1)})@"', content)
    if count > 0:
        content = new_content

    # 6. Specific splash screen defaults in runtime.lua and splash.lua
    if filename == "splash.lua":
        new_content, count = re.subn(r'["\']Please wait for telemetry["\']', r'"@i18n(widgets.dashboard.please_wait_for_telemetry)@"', content)
        if count > 0:
            content = new_content

    if filename == "runtime.lua":
        new_content, count = re.subn(r'self\.statusLine\s+or\s+["\']Please wait\.\.\.["\']', r'self.statusLine or "@i18n(widgets.dashboard.please_wait_for_telemetry)@"', content)
        if count > 0:
            content = new_content
    return content
