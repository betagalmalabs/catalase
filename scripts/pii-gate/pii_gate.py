#!/usr/bin/env python3
"""Catalase PII gate: keep personal data out of commits.

Checks text files, images/GIFs (by OCR) and, with --authors, commit identities for:
  * Windows / macOS / Linux user-profile paths  (C:\\Users\\<name>, /Users/<name>, /home/<name>, 8.3 short names)
  * email addresses that are not on the allow list
  * your own names and identifiers ("owner terms"), which are NEVER stored in the repository
  * credentials (private keys, cloud and GitHub tokens, API keys)

Where the owner terms come from (merged): $PII_TERMS (comma or newline separated), the file $PII_TERMS_FILE,
~/.catalase-pii-terms (one per line, shared by every repo on this machine), <repo>/.pii-terms (git-ignored by
--install), and the account running the check (OS user name; git user.email). In CI set the secret PII_TERMS.

    python scripts/pii-gate/pii_gate.py --install          once per clone: pre-commit hook + local ignore
    python scripts/pii-gate/pii_gate.py --staged           what the hook runs
    python scripts/pii-gate/pii_gate.py --all              every tracked and untracked-but-not-ignored file
    python scripts/pii-gate/pii_gate.py --diff origin/main files changed against a revision (CI)
    python scripts/pii-gate/pii_gate.py --paths a.md b.gif specific files
    python scripts/pii-gate/pii_gate.py --all --fix        redact text findings, blur image findings
    python scripts/pii-gate/pii_gate.py --authors          commit author / committer identities

Images need Pillow and Tesseract (Windows: winget install UB-Mannheim.TesseractOCR; pip install pillow).
Without them an image is a failure, not a pass; PII_GATE_SKIP_IMAGES=1 overrides that on purpose.
Allow list: <repo>/.pii-allow, lines "email: x@y.z", "text: literal", "path: glob" (skip a file), "# comment".
Output never prints a finding in full: matches are masked, because CI logs of a public repo are public.
Exit code: 0 clean, 1 findings, 2 the gate could not run.
"""
import argparse
import fnmatch
import getpass
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

VERSION = 3  # bump when the rules change: it invalidates the image cache
MAX_TEXT = 5_000_000
MAX_FRAMES = 80
IMG_EXT = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'}
SKIP_DIRS = {'node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'dist-portable', 'dist-mac', 'win-unpacked', 'linux-unpacked'}
SKIP_NAMES = {'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'poetry.lock', 'Cargo.lock'}
SKIP_EXT = {'.exe', '.dll', '.so', '.node', '.zip', '.gz', '.7z', '.tar', '.woff', '.woff2', '.ttf', '.otf', '.ico', '.icns',
            '.mp4', '.webm', '.mp3', '.pyc', '.db', '.sqlite', '.blockmap', '.appimage', '.deb', '.rpm', '.dmg', '.whl', '.bin', '.pdf'}

PLACEHOLDER = re.compile(r'[<>{}$%*?\[\]|]|^\.+$|^…')
BENIGN_USERS = {'public', 'default', 'default user', 'all users', 'user', 'users', 'username', 'you', 'your-name', 'yourname', 'name',
                'me', 'test', 'tester', 'testuser', 'runner', 'runneradmin', 'administrator', 'admin', 'root', 'ubuntu', 'node', 'app',
                'example', 'someone', 'foo', 'bar', 'alice', 'bob', 'jane', 'john', 'dev', 'developer', 'claude', 'nobody', 'home', 'x'}
OK_DOMAINS = {'example.com', 'example.org', 'example.net', 'example.invalid', 'localhost', 'test', 'catalase.dev',
              'users.noreply.github.com', 'noreply.github.com'}
OK_EMAILS = {'noreply@anthropic.com', 'noreply@github.com', 'git@github.com', 'support@catalase.dev', 'security@catalase.dev'}

WIN_PATH = re.compile(r'(?i)(?<![A-Za-z])[A-Z][:;]?[\\/]{1,2}Users[\\/]{1,2}([^\\/\s\'"`<>|:*?,;)\]]+)')
WIN_PATH_OCR = re.compile(r'(?i)\bUsers\\+([A-Za-z0-9][^\\\s>]{2,})')
POSIX_HOME = re.compile(r'(?<![\w.-])/(?:home|Users)/([A-Za-z0-9._~-]+)')
EMAIL = re.compile(r'(?<![\w.+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![\w-])')
SECRETS = [
    (re.compile(r'-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY'), 'a private key'),
    (re.compile(r'\bAKIA[0-9A-Z]{16}\b'), 'an AWS access key'),
    (re.compile(r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b'), 'a GitHub token'),
    (re.compile(r'\bsk-ant-[A-Za-z0-9_-]{20,}'), 'an Anthropic API key'),
    (re.compile(r'\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}'), 'an API key'),
    (re.compile(r'\bAIza[0-9A-Za-z_-]{35}\b'), 'a Google API key'),
    (re.compile(r'\bxox[abprs]-[A-Za-z0-9-]{10,}'), 'a Slack token'),
]


RESERVED_TLD = {'local', 'test', 'invalid', 'example', 'localhost', 'internal', 'lan'}


def domain_ok(d):
    d = d.lower()
    return d.rsplit('.', 1)[-1] in RESERVED_TLD or any(d == x or d.endswith('.' + x) for x in OK_DOMAINS)


# Obvious stand-ins in tests and docs (sk-ant-test-key-abc123) are not credentials.
FAKE_KEY = re.compile(r'(?i)(test|fake|dummy|example|sample|placeholder|redacted|x{4,}|abc123|sweep|your[-_]?key|1234)')


def mask(s):
    s = s.strip()
    return s[:2] + '*' * min(max(len(s) - 2, 1), 8)


def git(args, root, text=True):
    return subprocess.run(['git'] + args, cwd=root, capture_output=True, text=text)


def repo_root():
    r = subprocess.run(['git', 'rev-parse', '--show-toplevel'], capture_output=True, text=True)
    if r.returncode:
        print('pii-gate: not inside a git repository', file=sys.stderr)
        sys.exit(2)
    return r.stdout.strip()


def _can_getuser():
    try:
        getpass.getuser()
        return True
    except Exception:
        return False


# ---------------------------------------------------------------- configuration
class Config:
    def __init__(self, root):
        self.root = root
        self.terms = self._terms()
        self.allow_emails = set(OK_EMAILS)
        self.allow_text = set()
        self.allow_paths = []
        p = os.path.join(root, '.pii-allow')
        if os.path.isfile(p):
            for ln in open(p, encoding='utf-8'):
                ln = ln.strip()
                if not ln or ln.startswith('#') or ':' not in ln:
                    continue
                k, v = ln.split(':', 1)
                k, v = k.strip().lower(), v.strip()
                if k == 'email':
                    self.allow_emails.add(v.lower())
                elif k == 'text':
                    self.allow_text.add(v.lower())
                elif k == 'path':
                    self.allow_paths.append(v)
        key = str(VERSION) + '|'.join(sorted(self.terms)) + '|'.join(sorted(self.allow_emails | self.allow_text))
        self.fingerprint = hashlib.sha256(key.encode()).hexdigest()[:16]

    def _terms(self):
        t = set()

        def add(x, minlen=3):
            x = (x or '').strip()
            if len(x) >= minlen and not x.startswith('#'):
                t.add(x)
        for x in re.split(r'[,\n;]', os.environ.get('PII_TERMS', '')):
            add(x)
        for f in (os.environ.get('PII_TERMS_FILE'), os.path.expanduser('~/.catalase-pii-terms'),
                  os.path.join(self.root, '.pii-terms'), os.path.join(self.root, '.privacy-terms')):
            if f and os.path.isfile(f):
                for ln in open(f, encoding='utf-8', errors='replace'):
                    add(ln)
        # The account running the check: its name (and parts of it) and its git e-mail are the usual leak.
        for u in {os.environ.get('USERNAME'), os.environ.get('USER'), getpass.getuser() if _can_getuser() else None}:
            if u and u.lower() not in BENIGN_USERS:
                add(u, 4)
                for part in re.split(r'[._\s-]+', u):
                    add(part, 5)
        e = subprocess.run(['git', 'config', 'user.email'], capture_output=True, text=True, cwd=self.root).stdout.strip()
        if e and not e.lower().endswith(tuple('@' + d for d in OK_DOMAINS)):
            add(e)
            add(e.split('@')[0], 5)
        for x in list(t):  # the 8.3 short form Windows prints for long names: first six letters + ~1
            if len(x) >= 7 and x.isalpha():
                t.add(x[:6] + '~1')
        return {x for x in t if x.lower() not in BENIGN_USERS}

    def path_allowed(self, rel):
        return any(fnmatch.fnmatch(rel, g) or fnmatch.fnmatch(os.path.basename(rel), g) for g in self.allow_paths)


# ---------------------------------------------------------------- detection
def norm(s):
    return re.sub(r'[^a-z0-9]', '', s.lower())


def detect(line, cfg, ocr=False):
    """Returns [(rule, matched_text)] for one line of text (or one OCR line)."""
    out = []
    low = line.lower()
    nline = norm(line) if ocr else None
    for t in cfg.terms:
        if t.lower() in low or (ocr and len(norm(t)) >= 6 and norm(t) in nline):
            out.append(('owner term', t))
    for rx in (WIN_PATH, WIN_PATH_OCR) if ocr else (WIN_PATH,):
        for m in rx.finditer(line):
            name = m.group(1)
            if name.lower() in BENIGN_USERS or PLACEHOLDER.search(name):
                continue
            out.append(('user-profile path', m.group(0)))
    for m in POSIX_HOME.finditer(line):
        name = m.group(1)
        if name.lower() in BENIGN_USERS or PLACEHOLDER.search(name) or name.startswith('~'):
            continue
        out.append(('user-profile path', m.group(0)))
    for m in EMAIL.finditer(line):
        full = m.group(0).lower()
        if full in cfg.allow_emails or domain_ok(m.group(2)) or re.search(r'\.(png|jpe?g|gif|svg|webp|css|js)$', full):
            continue
        out.append(('email address', m.group(0)))
    for rx, what in SECRETS:
        m = rx.search(line)
        if m and not FAKE_KEY.search(m.group(0)):
            out.append(('credential: ' + what, m.group(0)))
    return [(r, s) for r, s in out if s.lower().replace('\\\\', '\\') not in cfg.allow_text]


def scan_text(rel, data, cfg):
    if b'\0' in data[:8192] or len(data) > MAX_TEXT:
        return []
    text = data.decode('utf-8', errors='replace')
    res = []
    for i, ln in enumerate(text.splitlines(), 1):
        for rule, s in detect(ln[:20000], cfg):
            res.append((rel, 'line %d' % i, rule, s))
    return res


# ---------------------------------------------------------------- images (OCR)
def find_tesseract():
    t = shutil.which('tesseract')
    if t:
        return t
    for p in (r'C:\Program Files\Tesseract-OCR\tesseract.exe', r'C:\Program Files (x86)\Tesseract-OCR\tesseract.exe',
              '/opt/homebrew/bin/tesseract', '/usr/local/bin/tesseract'):
        if os.path.isfile(p):
            return p
    return None


def ocr_lines(img, tess):
    """[(text, (l, t, r, b))] in the image's own pixel coordinates."""
    scale = 2 if max(img.size) < 1800 else 1
    im = img.resize((img.width * scale, img.height * scale)) if scale > 1 else img
    fd, p = tempfile.mkstemp(suffix='.png')
    os.close(fd)
    try:
        im.save(p)
        r = subprocess.run([tess, p, 'stdout', '--psm', '11', 'tsv'], capture_output=True, text=True,
                           env=dict(os.environ, OMP_THREAD_LIMIT='1'))
    finally:
        os.remove(p)
    lines = {}
    for row in r.stdout.splitlines()[1:]:
        c = row.split('\t')
        if len(c) < 12 or not c[11].strip():
            continue
        key = tuple(c[2:5])
        x, y, w, h = (int(v) for v in c[6:10])
        e = lines.setdefault(key, [[], x, y, x + w, y + h])
        e[0].append(c[11])
        e[1], e[2], e[3], e[4] = min(e[1], x), min(e[2], y), max(e[3], x + w), max(e[4], y + h)
    return [(' '.join(w), (a // scale, b // scale, c2 // scale, d // scale)) for w, a, b, c2, d in lines.values()]


def frames_of(path):
    from PIL import Image, ImageSequence
    im = Image.open(path)
    seen, out = set(), []
    for idx, fr in enumerate(ImageSequence.Iterator(im)):
        rgb = fr.convert('RGB')
        h = hashlib.sha1(rgb.tobytes()).hexdigest()
        if h in seen:
            continue
        seen.add(h)
        out.append((idx, h, rgb))
        if len(out) >= MAX_FRAMES:
            break
    return im, out


def scan_image(rel, path, cfg, tess):
    """Returns (findings, {frame_hash: [boxes]}). Needs Pillow + Tesseract."""
    findings, boxes = [], {}
    im, frames = frames_of(path)
    for v in im.info.values():
        if isinstance(v, bytes) and len(v) < 4096:
            v = v.decode('latin1')
        if isinstance(v, str):
            for rule, s in detect(v, cfg):
                findings.append((rel, 'metadata', rule, s))
    # Tesseract runs single-threaded per process (OMP_THREAD_LIMIT=1), so frames go in parallel.
    with ThreadPoolExecutor(max_workers=max(1, min(8, os.cpu_count() or 1))) as pool:
        results = list(pool.map(lambda fr: ocr_lines(fr[2], tess), frames))
    for (idx, h, rgb), lines in zip(frames, results):
        for text, box in lines:
            for rule, s in detect(text, cfg, ocr=True):
                findings.append((rel, 'frame %d' % idx, rule, s))
                boxes.setdefault(h, []).append(box)
    return findings, boxes


def blur_image(path, boxes_by_hash):
    from PIL import Image, ImageFilter, ImageSequence
    im = Image.open(path)
    fmt = im.format or 'PNG'
    frames, durs, n = [], [], 0
    for fr in ImageSequence.Iterator(im):
        durs.append(fr.info.get('duration', 100))
        rgb = fr.convert('RGB')
        for (l, t, r, b) in boxes_by_hash.get(hashlib.sha1(rgb.tobytes()).hexdigest(), []):
            box = (max(l - 4, 0), max(t - 3, 0), min(r + 4, rgb.width), min(b + 3, rgb.height))
            patch = rgb.crop(box)
            w, h = patch.size
            small = patch.resize((max(1, w // 7), max(1, h // 7)), Image.BOX)
            rgb.paste(small.resize((w, h), Image.NEAREST).filter(ImageFilter.GaussianBlur(3)), box[:2])
            n += 1
        frames.append(rgb)
    if fmt == 'GIF' and len(frames) > 1:
        q = [f.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE) for f in frames]
        q[0].save(path, save_all=True, append_images=q[1:], duration=durs, loop=0, optimize=False, disposal=1)
    else:
        frames[0].save(path, format=fmt)
    return n


# ---------------------------------------------------------------- redaction of text
def redact_text(data, cfg):
    s = data.decode('utf-8', errors='surrogateescape')  # round-trips bytes that are not valid UTF-8

    def keep(name):
        return name.lower() in BENIGN_USERS or PLACEHOLDER.search(name)
    s = WIN_PATH.sub(lambda m: m.group(0) if keep(m.group(1)) else m.group(0).replace(m.group(1), '<user>'), s)
    s = POSIX_HOME.sub(lambda m: m.group(0) if keep(m.group(1)) else m.group(0).replace(m.group(1), '<user>'), s)
    s = EMAIL.sub(lambda m: m.group(0) if (m.group(0).lower() in cfg.allow_emails or domain_ok(m.group(2))) else '<email>', s)
    for t in sorted(cfg.terms, key=len, reverse=True):
        s = re.sub(re.escape(t), '<redacted>', s, flags=re.I)
    for rx, _what in SECRETS:
        s = rx.sub(lambda m: m.group(0) if FAKE_KEY.search(m.group(0)) else '<redacted-credential>', s)
    return s.encode('utf-8', errors='surrogateescape')


# ---------------------------------------------------------------- file selection
def list_files(mode, root, arg):
    def z(r):
        return [p for p in r.stdout.split('\0') if p]
    if mode == 'staged':
        return z(git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], root))
    if mode == 'all':
        return z(git(['ls-files', '-co', '--exclude-standard', '-z'], root))
    if mode == 'diff':
        r = git(['diff', '--name-only', '--diff-filter=ACMR', '-z', arg, 'HEAD'], root)
        if r.returncode:
            print('pii-gate: git diff %s failed (%s); scanning everything' % (arg, r.stderr.strip()), file=sys.stderr)
            return list_files('all', root, None)
        return z(r)
    return [os.path.relpath(os.path.abspath(p), root).replace('\\', '/') for p in arg]


def skip(rel, cfg):
    parts = rel.replace('\\', '/').split('/')
    if any(p in SKIP_DIRS for p in parts[:-1]) or parts[-1] in SKIP_NAMES:
        return True
    return os.path.splitext(rel)[1].lower() in SKIP_EXT or cfg.path_allowed(rel)


def read_blob(mode, root, rel):
    if mode == 'staged':
        r = git(['show', ':' + rel], root, text=False)
        return r.stdout if r.returncode == 0 else None
    p = os.path.join(root, rel)
    with open(p, 'rb') as f:
        return f.read() if os.path.isfile(p) else None


# ---------------------------------------------------------------- authors
def scan_authors(root, cfg):
    r = git(['log', '--all', '--format=%an <%ae>%n%cn <%ce>'], root)
    ids = sorted(set(ln for ln in r.stdout.splitlines() if ln.strip()))
    res = []
    for i in ids:
        for rule, s in detect(i, cfg):
            res.append(('git history', 'author/committer', rule, s))
    return ids, res


# ---------------------------------------------------------------- install
HOOK = """#!/bin/sh
# Catalase PII gate (installed by scripts/pii-gate/pii_gate.py --install). Bypass: git commit --no-verify (CI still checks).
root="$(git rev-parse --show-toplevel)"
PY=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >/dev/null 2>&1; then PY="$c"; break; fi
done
if [ -z "$PY" ] && command -v py >/dev/null 2>&1; then PY="py -3"; fi
if [ -z "$PY" ]; then echo "pii-gate: Python 3.8+ not found; install it or commit with --no-verify." >&2; exit 2; fi
$PY "$root/scripts/pii-gate/pii_gate.py" --staged || exit $?
[ -x "$(dirname "$0")/pre-commit.local" ] && exec "$(dirname "$0")/pre-commit.local" "$@"
exit 0
"""


def install(root):
    hooks = git(['config', 'core.hooksPath'], root).stdout.strip()
    gd = os.path.join(root, git(['rev-parse', '--git-dir'], root).stdout.strip())
    hdir = (hooks if os.path.isabs(hooks) else os.path.join(root, hooks)) if hooks else os.path.join(gd, 'hooks')
    os.makedirs(hdir, exist_ok=True)
    hp = os.path.join(hdir, 'pre-commit')
    if os.path.isfile(hp) and 'Catalase PII gate' not in open(hp, encoding='utf-8', errors='replace').read():
        os.replace(hp, os.path.join(hdir, 'pre-commit.local'))
        print('kept your existing pre-commit hook as pre-commit.local (it still runs after the gate)')
    with open(hp, 'w', encoding='utf-8', newline='\n') as f:
        f.write(HOOK)
    try:
        os.chmod(hp, 0o755)
    except OSError:
        pass
    ex = os.path.join(gd, 'info', 'exclude')
    os.makedirs(os.path.dirname(ex), exist_ok=True)
    cur = open(ex, encoding='utf-8').read() if os.path.isfile(ex) else ''
    if '.pii-terms' not in cur:
        with open(ex, 'a', encoding='utf-8', newline='\n') as f:
            f.write(('' if cur.endswith('\n') or not cur else '\n') + '.pii-terms\n')
    home = os.path.expanduser('~/.catalase-pii-terms')
    if not os.path.isfile(home):
        with open(home, 'w', encoding='utf-8', newline='\n') as f:
            f.write('# Your own names and identifiers, one per line (full name, nickname, Windows short name such as ABCDEF~1, work email,\n'
                    '# employer, ...). Shared by every Catalase repo on this machine. Never commit this file.\n')
        print('created %s: add your names to it, one per line' % home)
    print('pre-commit hook installed in %s' % hdir)
    n = len(Config(root).terms)
    print('owner terms in effect: %d%s' % (n, '' if n else '  (none yet: add yours to ' + home + ')'))
    try:
        import PIL  # noqa: F401
        pil = True
    except ImportError:
        pil = False
    if not (find_tesseract() and pil):
        print('NOTE: images cannot be checked yet. Windows: winget install UB-Mannheim.TesseractOCR ; pip install pillow')


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description='Catalase PII gate')
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument('--staged', action='store_true')
    g.add_argument('--all', action='store_true')
    g.add_argument('--diff', metavar='REV')
    g.add_argument('--paths', nargs='+')
    g.add_argument('--authors', action='store_true')
    g.add_argument('--install', action='store_true')
    ap.add_argument('--fix', action='store_true', help='redact text findings in the working tree and blur image findings')
    a = ap.parse_args()
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass
    root = repo_root()
    if a.install:
        install(root)
        return 0
    cfg = Config(root)
    if a.authors:
        ids, res = scan_authors(root, cfg)
        print('%d distinct author/committer identities in history' % len(ids))
        for r in res:
            print('  %s: %s (%s)' % (r[2], mask(r[3]), r[1]))
        if res:
            print('History rewriting (git filter-repo --mailmap) is the only fix; --fix does not touch history.')
        return 1 if res else 0
    mode = 'staged' if a.staged else 'all' if a.all else 'diff' if a.diff else 'paths'
    files = list_files(mode, root, a.diff or a.paths)
    tess = find_tesseract()
    try:
        import PIL  # noqa: F401
        have_pil = True
    except ImportError:
        have_pil = False
    cache_p = os.path.join(root, git(['rev-parse', '--git-dir'], root).stdout.strip(), 'pii-gate-cache.json')
    try:
        with open(cache_p) as f:
            cache = json.load(f)
    except Exception:
        cache = {}
    findings, skipped_imgs, scanned, bad_files = [], [], 0, {}
    for rel in files:
        if skip(rel, cfg):
            continue
        ext = os.path.splitext(rel)[1].lower()
        data = read_blob(mode, root, rel)
        if data is None:
            continue
        scanned += 1
        if ext in IMG_EXT:
            digest = hashlib.sha256(data).hexdigest() + cfg.fingerprint
            if os.environ.get('PII_GATE_SKIP_IMAGES') == '1' or (cache.get(digest) and not a.fix):
                continue
            if not (tess and have_pil):
                skipped_imgs.append(rel)
                continue
            fd, tmp = tempfile.mkstemp(suffix=ext)
            os.close(fd)
            try:
                with open(tmp, 'wb') as f:
                    f.write(data)
                f, boxes = scan_image(rel, tmp, cfg, tess)
            finally:
                os.remove(tmp)
            if f:
                findings += f
                bad_files[rel] = ('image', boxes)
            else:
                cache[digest] = 1
        else:
            f = scan_text(rel, data, cfg)
            if f:
                findings += f
                bad_files[rel] = ('text', None)
    try:
        with open(cache_p, 'w') as f:
            json.dump(cache, f)
    except OSError:
        pass
    print('pii-gate: %d file(s) checked, %d owner term(s) in effect' % (scanned, len(cfg.terms)))
    if not cfg.terms:
        print('  note: no owner terms found. Add your names to ~/.catalase-pii-terms (see --install); generic checks still ran.')
    if skipped_imgs:
        print('\nCannot check %d image(s): Tesseract and Pillow are required (winget install UB-Mannheim.TesseractOCR; pip install pillow).' % len(skipped_imgs))
        for r in skipped_imgs[:15]:
            print('  ' + r)
        print('Set PII_GATE_SKIP_IMAGES=1 to skip images on purpose.')
    if findings:
        print('\nPersonal or secret data found:')
        for rel, where, rule, s in findings:
            print('  %s [%s] %s: %s' % (rel, where, rule, mask(s)))
        if a.fix and mode != 'staged':
            fixed = 0
            for rel, (kind, boxes) in bad_files.items():
                p = os.path.join(root, rel)
                if kind == 'text':
                    with open(p, 'rb') as f:
                        old = f.read()
                    new = redact_text(old, cfg)
                    if new != old:
                        with open(p, 'wb') as f:
                            f.write(new)
                        fixed += 1
                elif boxes:
                    fixed += 1 if blur_image(p, boxes) else 0
            print('\n--fix changed %d file(s). Credentials are never auto-fixed: rotate them. Re-run, review `git diff`, and stage the files again.' % fixed)
        else:
            print('\nFix: python scripts/pii-gate/pii_gate.py --paths <file> --fix  (text is redacted, images are blurred), or')
            print('allow a legitimate value in .pii-allow. Credentials must be removed and rotated.')
    if findings or skipped_imgs:
        return 1
    print('pii-gate: clean')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except RuntimeError as e:
        print('pii-gate: %s' % e, file=sys.stderr)
        sys.exit(2)
