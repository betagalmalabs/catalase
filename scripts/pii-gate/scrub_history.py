#!/usr/bin/env python3
"""Rewrite a repository's history so it carries no personal data, into a NEW bare repository.

Run it in a clone whose work is committed. It never touches your repository: it fetches the branches that exist
on origin (plus all tags) into --out, rewrites that copy with git-filter-repo, verifies it, and prints the push
commands. Requires: pip install git-filter-repo   (and Pillow + Tesseract if old images need OCR).

    python scripts/pii-gate/scrub_history.py --out ../Catalase-clean.git [--drop-path TEST_TRACKER.md]

What is rewritten, everywhere in history (same rules as pii_gate.py; owner terms come from the same sources):
  * text files: user-profile paths -> <user>, e-mails -> <email>, owner terms -> <redacted>, credentials removed
  * commit and tag messages: the same
  * author / committer / tagger: an e-mail outside the allow list becomes the project identity
    (--identity "Name <email>", default "Betagalma Tech <support@catalase.dev>"); a name that is an owner term does too
  * images and GIFs: an old version of a picture that still exists at the branch tip is replaced by the tip version;
    a picture no longer at the tip is OCR-checked and the offending lines are blurred
  * --drop-path removes a file from every commit
Branch and tag names are kept; every commit hash changes. Afterwards the old history must be removed on GitHub
too: see scripts/pii-gate/README.md.
"""
import argparse
import os
import re
import subprocess
import sys
import tempfile
import collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pii_gate as g  # noqa: E402


def run(args, cwd=None, check=True, text=True):
    r = subprocess.run(args, cwd=cwd, capture_output=True, text=text)
    if check and r.returncode:
        raise SystemExit('%s failed: %s' % (' '.join(args[:4]), (r.stderr if text else r.stderr.decode('utf-8', 'replace')).strip()))
    return r.stdout


def refs_to_copy(root, branches):
    heads = run(['git', 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], root).split()
    if branches:
        chosen = [b for b in branches if b in heads]
    else:
        remote = {x.split('/', 1)[1] for x in run(['git', 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'], root).split() if '/' in x}
        chosen = [b for b in heads if b in remote] or heads
    if not chosen:
        raise SystemExit('no branches to copy')
    return chosen


def blob_pairs(repo):
    """{(path, blob_sha)} for every file version in any commit, from git log --raw."""
    out = run(['git', 'log', '--all', '--format=', '--raw', '--no-abbrev', '--no-renames', '-z'], repo, text=False).decode('utf-8', 'replace')
    pairs = set()
    parts = [p for p in out.split('\0') if p]
    i = 0
    while i + 1 < len(parts):
        meta = parts[i].lstrip('\n')
        if meta.startswith(':'):
            f = meta.split()
            if len(f) >= 5 and set(f[4]) - {'D'} and set(f[3]) != {'0'}:
                pairs.add((parts[i + 1], f[3]))
            i += 2
        else:
            i += 1
    return pairs


def cat(repo, sha):
    return subprocess.run(['git', 'cat-file', 'blob', sha], cwd=repo, capture_output=True).stdout


def plan_images(out, tip, cfg, skip_images):
    """Returns ({old_blob_hex: new_bytes}, report)."""
    tip_map = {}
    for line in run(['git', 'ls-tree', '-r', '-z', tip], out, text=False).decode('utf-8', 'replace').split('\0'):
        if '\t' in line:
            meta, path = line.split('\t', 1)
            tip_map[path] = meta.split()[2]
    replace, orphans, report = {}, {}, collections.Counter()
    for path, sha in blob_pairs(out):
        if os.path.splitext(path)[1].lower() not in g.IMG_EXT:
            continue
        if path in tip_map:
            if sha != tip_map[path] and sha not in replace:
                replace[sha] = cat(out, tip_map[path])
                report['old versions replaced by the tip version'] += 1
        else:
            orphans.setdefault(sha, path)
    tess = g.find_tesseract()
    try:
        import PIL  # noqa: F401
        pil = True
    except ImportError:
        pil = False
    for sha, path in orphans.items():
        if sha in replace:
            continue
        if skip_images or not (tess and pil):
            report['images no longer at the tip, NOT checked (Tesseract/Pillow missing)'] += 1
            continue
        # Results are kept next to the output so an interrupted run resumes where it stopped.
        cdir = out.rstrip('/\\') + '.imgcache'
        os.makedirs(cdir, exist_ok=True)
        hit, ok = os.path.join(cdir, sha + '.blurred'), os.path.join(cdir, sha + '.clean')
        if os.path.exists(hit):
            with open(hit, 'rb') as f:
                replace[sha] = f.read()
            report['old images blurred'] += 1
            continue
        if os.path.exists(ok):
            report['old images OCR-checked clean'] += 1
            continue
        fd, tmp = tempfile.mkstemp(suffix=os.path.splitext(path)[1])
        os.close(fd)
        try:
            with open(tmp, 'wb') as f:
                f.write(cat(out, sha))
            print('  OCR', path, sha[:8], flush=True)
            findings, boxes = g.scan_image(path, tmp, cfg, tess)
            if findings:
                g.blur_image(tmp, boxes)
                with open(tmp, 'rb') as f:
                    replace[sha] = f.read()
                with open(hit, 'wb') as f:
                    f.write(replace[sha])
                report['old images blurred'] += 1
            else:
                open(ok, 'w').close()
                report['old images OCR-checked clean'] += 1
        finally:
            os.remove(tmp)
    return replace, report


def verify(repo, cfg, label='history'):
    """Full-history scan of a repository (bare or not). Returns a list of finding strings."""
    import threading
    objs = run(['git', 'rev-list', '--objects', '--all'], repo, text=False).decode('utf-8', 'replace').splitlines()
    path_of = {}
    for ln in objs:
        p = ln.split(' ', 1)
        if len(p) == 2:
            path_of.setdefault(p[0], p[1])
    shas = list(dict.fromkeys(ln.split(' ', 1)[0] for ln in objs))
    proc = subprocess.Popen(['git', 'cat-file', '--batch'], cwd=repo, stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def feed():
        proc.stdin.write(('\n'.join(shas) + '\n').encode())
        proc.stdin.close()
    threading.Thread(target=feed, daemon=True).start()
    problems, seen = [], set()
    while True:
        h = proc.stdout.readline()
        if not h:
            break
        sha, typ, size = h.decode().split()
        data = proc.stdout.read(int(size))
        proc.stdout.read(1)
        if typ == 'blob':
            path = path_of.get(sha, '?')
            ext = os.path.splitext(path)[1].lower()
            if ext in g.IMG_EXT or ext in g.SKIP_EXT or path.rsplit('/', 1)[-1] in g.SKIP_NAMES:
                continue
            for f in g.scan_text(path, data, cfg):
                if (path, f[2]) not in seen:
                    seen.add((path, f[2]))
                    problems.append('%s: %s in %s (blob %s)' % (label, f[2], path, sha[:8]))
        elif typ in ('commit', 'tag'):
            head, _, msg = data.decode('utf-8', 'replace').partition('\n\n')
            for line in head.splitlines():
                if line.startswith(('author ', 'committer ', 'tagger ')):
                    for rule, s in g.detect(line.split(' ', 1)[1], cfg):
                        problems.append('%s: %s in a %s identity' % (label, rule, line.split(' ', 1)[0]))
            for rule, s in g.detect(msg, cfg):
                problems.append('%s: %s in a %s message' % (label, rule, typ))
    return sorted(set(problems))


def verify_images(repo, cfg, budget=None):
    """OCR every distinct picture in the full history of REPO. Returns (problems, pictures_left_unchecked).
    Pictures already checked are remembered in <repo>.imgcache, so a run cut short by `budget` seconds resumes."""
    import time
    tess = g.find_tesseract()
    try:
        import PIL  # noqa: F401
    except ImportError:
        tess = None
    objs = run(['git', 'rev-list', '--objects', '--all'], repo, text=False).decode('utf-8', 'replace').splitlines()
    pics = {}
    for ln in objs:
        p = ln.split(' ', 1)
        if len(p) == 2 and os.path.splitext(p[1])[1].lower() in g.IMG_EXT:
            pics.setdefault(p[0], p[1])
    if not tess:
        return ['pictures were NOT checked (Tesseract/Pillow missing)'], len(pics)
    cdir = repo.rstrip('/\\') + '.imgcache'
    os.makedirs(cdir, exist_ok=True)
    problems, left, t0 = [], 0, time.time()
    for sha, path in pics.items():
        mark = os.path.join(cdir, sha + '.verified')
        if os.path.exists(mark):
            continue
        if budget and time.time() - t0 > budget:
            left += 1
            continue
        fd, tmp = tempfile.mkstemp(suffix=os.path.splitext(path)[1])
        os.close(fd)
        try:
            with open(tmp, 'wb') as f:
                f.write(cat(repo, sha))
            findings, _ = g.scan_image(path, tmp, cfg, tess)
        finally:
            os.remove(tmp)
        if findings:
            problems.append('picture %s (blob %s): %s' % (path, sha[:8], ', '.join(sorted({f[2] for f in findings}))))
        else:
            open(mark, 'w').close()
    return problems, left


def main():
    ap = argparse.ArgumentParser(description='Rewrite git history without personal data, into a new bare repository')
    ap.add_argument('--out', required=True, help='new bare repository to create (must not exist)')
    ap.add_argument('--branches', nargs='*', help='branches to copy (default: local branches that also exist on origin)')
    ap.add_argument('--tip', help='branch whose pictures are the reference for old versions (default: current branch)')
    ap.add_argument('--drop-path', action='append', default=[], help='file to remove from every commit (repeatable)')
    ap.add_argument('--identity', default='Betagalma Tech <support@catalase.dev>')
    ap.add_argument('--skip-images', action='store_true', help='do not OCR pictures that are no longer at the tip')
    ap.add_argument('--verify-only', metavar='REPO', help='only scan REPO\'s full history and exit 1 on findings')
    ap.add_argument('--budget', type=int, help='with --verify-only: stop checking pictures after this many seconds (run again to resume)')
    a = ap.parse_args()
    try:
        import git_filter_repo as fr
    except ImportError:
        raise SystemExit('git-filter-repo is required: pip install git-filter-repo')
    root = g.repo_root()
    cfg = g.Config(root)
    if a.verify_only:
        bad = verify(a.verify_only, cfg)
        if not a.skip_images:
            pb, left = verify_images(os.path.abspath(a.verify_only), cfg, a.budget)
            bad += pb
            if left:
                print('%d picture(s) not checked yet: run the same command again to continue' % left)
        print('\n'.join(bad) or 'history clean')
        return 1 if bad else 0
    m = re.match(r'^(.*?)\s*<([^>]+)>$', a.identity)
    if not m:
        raise SystemExit('--identity must look like: Name <email>')
    new_name, new_email = m.group(1).encode(), m.group(2).encode()
    out = os.path.abspath(a.out)
    if os.path.exists(out) and os.listdir(out):
        raise SystemExit('%s already exists and is not empty' % out)
    if run(['git', 'status', '--porcelain'], root).strip():
        print('warning: uncommitted changes are NOT part of the rewrite; commit them first (they were scanned by the gate, not rewritten)')
    branches = refs_to_copy(root, a.branches)
    cur = run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], root).strip()
    tip = a.tip or (cur if cur in branches else branches[0])
    print('copying branches %s and all tags; tip = %s; %d owner term(s) in effect' % (', '.join(branches), tip, len(cfg.terms)))
    os.makedirs(out, exist_ok=True)
    run(['git', 'init', '--bare', '-q', out])
    specs = ['+refs/heads/%s:refs/heads/%s' % (b, b) for b in branches] + ['+refs/tags/*:refs/tags/*']
    run(['git', 'fetch', '-q', '--no-tags', root] + specs, out)
    run(['git', 'symbolic-ref', 'HEAD', 'refs/heads/' + tip], out)
    before = int(run(['git', 'rev-list', '--all', '--count'], out))

    print('checking pictures in old commits ...', flush=True)
    replace, report = plan_images(out, tip, cfg, a.skip_images)
    print('rewriting %d commits ...' % before, flush=True)
    stats = collections.Counter()

    def blob_cb(blob, _meta):
        new = replace.get(blob.original_id.decode())
        if new is not None:
            blob.data = new
            stats['pictures replaced'] += 1
        elif b'\0' not in blob.data[:8192] and len(blob.data) <= g.MAX_TEXT and g.scan_text('', blob.data, cfg):
            blob.data = g.redact_text(blob.data, cfg)
            stats['text files redacted'] += 1

    def message_cb(message):
        if g.detect(message.decode('utf-8', 'replace'), cfg):
            stats['messages redacted'] += 1
            return g.redact_text(message, cfg)
        return message

    def email_cb(email):
        e = email.decode('utf-8', 'replace')
        if g.detect(e, cfg) or not (e.lower() in cfg.allow_emails or g.domain_ok(e.rsplit('@', 1)[-1])):
            stats['identities rewritten'] += 1
            return new_email
        return email

    def name_cb(name):
        if g.detect(name.decode('utf-8', 'replace'), cfg):
            return new_name
        return name

    os.chdir(out)
    fargs = ['--force'] + (['--invert-paths'] + [x for p in a.drop_path for x in ('--path', p)] if a.drop_path else [])
    opts = fr.FilteringOptions.parse_args(fargs, error_on_empty=False)
    fr.RepoFilter(opts, blob_callback=blob_cb, message_callback=message_cb, email_callback=email_cb, name_callback=name_cb).run()

    after = int(run(['git', 'rev-list', '--all', '--count'], out))
    print('\nrewrite: %d commits -> %d commits' % (before, after))
    for k, v in sorted({**report, **stats}.items()):
        print('  %s: %d' % (k, v))
    print('verifying the rewritten history ...', flush=True)
    bad = verify(out, cfg, 'rewritten history')
    if not a.skip_images:
        print('checking every picture in the rewritten history ...', flush=True)
        pb, _ = verify_images(out, cfg)
        bad += pb
    if bad:
        print('\nSTILL FOUND in the rewritten history (do not push):')
        print('  ' + '\n  '.join(bad))
        return 1
    print('\nverified: no personal data left in text, pictures, messages or identities of the rewritten history')
    url = run(['git', 'remote', 'get-url', 'origin'], root, check=False).strip() or '<remote-url>'
    print('\nNext (review first: git -C "%s" log --oneline | head):' % out)
    print('  git -C "%s" push --force "%s" --all' % (out, url))
    print('  git -C "%s" push --force "%s" --tags' % (out, url))
    print('Then remove the old history on GitHub (README, "After rewriting") and re-clone; do not keep working in the old clone.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
