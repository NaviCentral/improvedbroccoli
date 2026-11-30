"""Check the relative links and #anchors in the repo's Markdown files.

Usage, from anywhere:
    python tools/docs/check-links.py               every Markdown file in the repo
    python tools/docs/check-links.py docs/a.md     only these (paths from the repo's root)

"In the repo" means a file git tracks, or a new one git doesn't ignore, matched with
its exact case. So a link that works only on Windows (which ignores case), or that
points at an ignored file, fails here as it would in CI.

Web links (https:, mailto: and the like) aren't fetched. An anchor must match one of
the target file's headings, slugged and numbered the way GitHub does. Links inside
code (fenced blocks or `inline`) are examples, not links, and are skipped. Exits 1 if
any link is broken or there is nothing to check; in GitHub Actions each broken link
is also reported as an error on its line.

Not handled, since the docs don't use them: links with a title ([a](b.md "t")),
<...> targets, reference-style links ([a][r] with [r]: b.md), HTML links and ids,
setext headings (underlined with === or ---), indented code blocks and ~~~ fences.
A link written one of these ways is skipped or misread.
"""
import html
import os
import posixpath
import re
import subprocess
import sys
import unicodedata
from urllib.parse import unquote

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LINK = re.compile(r'\[[^\]]*\]\(([^)\s]+)\)')
SCHEME = re.compile(r'^[a-z][a-z0-9+.-]*:', re.I)
UNDERSCORE_EMPHASIS = re.compile(r'(?<!\w)(_{1,3})(?=\S)(.+?)(?<=\S)\1(?!\w)')


def repo_files():
    """The files git tracks plus new ones it doesn't ignore, as paths from the root."""
    listed = subprocess.run(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
                            cwd=ROOT, check=True, capture_output=True, text=True).stdout
    return {f for f in listed.split('\0') if f and os.path.isfile(os.path.join(ROOT, f))}


def with_folders(files):
    known = set(files) | {'.'}
    for f in files:
        parts = f.split('/')
        for i in range(1, len(parts)):
            known.add('/'.join(parts[:i]))
    return known


def slugify(text):
    # GitHub's heading slugs: lower case; letters, marks, numbers, spaces, hyphens and
    # underscores kept, everything else (punctuation, symbols, en and em dashes) dropped;
    # then each space becomes a hyphen.
    kept = [ch for ch in text.strip().lower()
            if ch in ' -_' or unicodedata.category(ch)[0] in 'LNM']
    return ''.join(kept).replace(' ', '-')


def heading_text(line):
    """A heading's text as GitHub shows it: markup gone, code spans and snake_case kept."""
    t = re.sub(r'^#+\s*', '', line).strip()
    t = re.sub(r'\s+#+$', '', t)                       # closing hashes
    t = re.sub(r'\[([^\]]*)\]\([^)]*\)', r'\1', t)     # links: their text
    out = []
    for i, part in enumerate(re.split(r'(`[^`]*`)', t)):
        if i % 2:                                      # a code span: its text as written
            out.append(part[1:-1])
        else:
            part = re.sub(r'<[^>]+>', '', part)        # HTML tags
            part = UNDERSCORE_EMPHASIS.sub(r'\2', part)  # _emphasis_, not snake_case
            out.append(html.unescape(part))            # &amp; and the like
    return ''.join(out)


def lines_outside_code(path):
    """Yield (line number, line) for each line outside fenced code blocks."""
    in_code = False
    with open(path, encoding='utf-8') as f:
        for n, line in enumerate(f, 1):
            if line.lstrip().startswith('```'):
                in_code = not in_code
            elif not in_code:
                yield n, line


_slugs = {}


def slugs_for(path):
    if path not in _slugs:
        taken = {}
        for _, line in lines_outside_code(path):
            if re.match(r'^#{1,6}\s', line):
                base = slugify(heading_text(line))
                slug = base
                while slug in taken:                   # GitHub numbers a repeat with the next free -N
                    taken[base] += 1
                    slug = f'{base}-{taken[base]}'
                taken[slug] = 0
        _slugs[path] = set(taken)
    return _slugs[path]


def check(rel, known):
    """Return (line number, problem, target) for each broken link in one file."""
    problems = []
    for n, line in lines_outside_code(os.path.join(ROOT, rel)):
        for target in LINK.findall(re.sub(r'`[^`]*`', '', line)):
            if SCHEME.match(target):
                continue
            file_part, _, anchor = target.partition('#')
            file_part, anchor = unquote(file_part), unquote(anchor)
            if file_part == '':
                trel = rel
            elif file_part.startswith('/'):
                trel = file_part.lstrip('/')
            else:
                trel = posixpath.join(posixpath.dirname(rel), file_part)
            trel = posixpath.normpath(trel)
            if trel not in known:
                problems.append((n, 'no such file in the repo', target))
            elif anchor and trel.endswith('.md') and anchor not in slugs_for(os.path.join(ROOT, trel)):
                problems.append((n, 'no such heading', target))
    return problems


def escape_data(s):
    return s.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')


def escape_property(s):
    return escape_data(s).replace(':', '%3A').replace(',', '%2C')


def main(args):
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(errors='backslashreplace')  # a Windows console can't print every character
    files_in_repo = repo_files()
    known = with_folders(files_in_repo)
    files = [a.replace('\\', '/') for a in args] if args else sorted(f for f in files_in_repo if f.endswith('.md'))
    if not files:
        print('No Markdown files to check.')
        return 1
    in_actions = os.environ.get('GITHUB_ACTIONS') == 'true'
    total = 0
    for rel in files:
        found = check(rel, known) if rel in files_in_repo else [(0, 'not a file in the repo', rel)]
        for n, problem, target in found:
            total += 1
            text = f'{rel}:{n}: {problem}: {target}'
            if in_actions:
                print(f'::error file={escape_property(rel)},line={n}::{escape_data(text)}')
            else:
                print(text)
    print(f'{total} broken link(s) in {len(files)} file(s)')
    return 1 if total else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
