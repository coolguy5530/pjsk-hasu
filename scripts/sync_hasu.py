#!/usr/bin/env python3
"""Copy the Hasu costume code this site shares with hasu-web-reader into src/vendor/hasu/.

The files keep their paths relative to hasu-web-reader's src/, so their imports work unchanged, and are
read with `git show <ref>:<path>` (the checkout's working tree is left alone). Also copies the costume
catalog (public/data/live_costumes.json) and writes src/vendor/hasu/assetVersions.ts with only the
bucket directories this site loads (live/costume, live/face, ...), so the signer hands out the same
stable versioned links as on hasu-web-reader.

    uv run scripts/sync_hasu.py [--repo ../hasu-web-reader] [--ref origin/main]

Don't edit the vendored files here: change them in hasu-web-reader and sync.
"""
from __future__ import annotations

import argparse
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "src" / "vendor" / "hasu"

# entry points; their relative imports are followed
ENTRIES = [
    "src/live/memberToon.ts",
    "src/live/face.ts",
    "src/live/humanoid.ts",
    "src/live/wardrobe.ts",
    "src/live/textureCap.ts",
    "src/live/memberColors.ts",
    "src/live/costumePreview.ts",
    "src/engine/cloth.ts",
    "src/engine/storyMotion.ts",
    "src/engine/subBoneController.ts",
    "src/engine/faceBonesCopier.ts",
    "src/engine/astcSupport.ts",
    "src/remoteAssets.ts",
]
# imported only for types and provided here by a hand-written shim (src/vendor/hasu/live/LiveStage.ts: the
# slice of LiveStage the costume preview uses, which MvStage implements), so not copied or followed
SHIMS = {"src/live/LiveStage.ts"}
# bucket directories (prefixes) whose versions this site needs
VERSION_PREFIXES = ("live/costume/", "live/face", "live/cloth", "live/costume-thumb", "live/icons", "live/ui")
IMPORT_RE = re.compile(r"""from\s+["'](\.[^"']+)["']""")


def show(repo: Path, ref: str, path: str) -> str | None:
    r = subprocess.run(["git", "-C", str(repo), "show", f"{ref}:{path}"], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else None


def resolve(repo: Path, ref: str, path: str) -> tuple[str, str] | None:
    for cand in (path, path + ".ts", path + ".tsx", path + "/index.ts"):
        src = show(repo, ref, cand)
        if src is not None:
            return cand, src
    return None


def norm(p: str) -> str:
    """Collapse `.` and `..` (git show doesn't take them)."""
    parts: list[str] = []
    for x in p.split("/"):
        if x == "..":
            parts.pop()
        elif x not in ("", "."):
            parts.append(x)
    return "/".join(parts)


def main_checkout() -> Path:
    """This repo's main checkout (a worktree sits elsewhere; hasu-web-reader is next to the main one)."""
    r = subprocess.run(["git", "-C", str(ROOT), "worktree", "list", "--porcelain"], capture_output=True, text=True)
    first = r.stdout.splitlines()[0] if r.returncode == 0 and r.stdout else ""
    return Path(first[len("worktree "):]) if first.startswith("worktree ") else ROOT


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", type=Path, default=None, help="default: hasu-web-reader next to this repo's main checkout")
    ap.add_argument("--ref", default="origin/main")
    args = ap.parse_args()
    if args.repo is None:
        args.repo = main_checkout().parent / "hasu-web-reader"
    commit = subprocess.run(
        ["git", "-C", str(args.repo), "rev-parse", "--short", args.ref], capture_output=True, text=True, check=True
    ).stdout.strip()

    files: dict[str, str] = {}
    todo = list(ENTRIES)
    while todo:
        p = todo.pop()
        if p in SHIMS or p + ".ts" in SHIMS:
            continue
        found = resolve(args.repo, args.ref, p)
        if not found:
            raise SystemExit(f"{p}: not in {args.ref}")
        path, src = found
        if path in files:
            continue
        files[path] = src
        for m in IMPORT_RE.finditer(src):
            todo.append(norm(f"{Path(path).parent.as_posix()}/{m.group(1)}"))

    files.pop("src/assetVersions.ts", None)  # written below, filtered

    for path, src in sorted(files.items()):
        dest = OUT / Path(path).relative_to("src")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(f"// Vendored from hasu-web-reader {commit}:{path} by scripts/sync_hasu.py; don't edit here.\n{src}")
        print(f"  {path}")

    # files the entries no longer reach (moved or dropped upstream) go, so no stale copy stays importable
    keep = {OUT / Path(p).relative_to("src") for p in files} | {OUT / Path(p).relative_to("src") for p in SHIMS}
    keep |= {OUT / "assetVersions.ts", OUT / "SOURCE"}
    for f in sorted(OUT.rglob("*")):
        if f.is_file() and f not in keep:
            f.unlink()
            print(f"  removed {f.relative_to(ROOT)}")

    versions = show(args.repo, args.ref, "src/assetVersions.ts") or ""
    lines = [ln for ln in versions.splitlines() if not re.match(r'\s*"', ln) or any(f'"{p}' in ln for p in VERSION_PREFIXES)]
    (OUT / "assetVersions.ts").write_text(
        f"// Filtered from hasu-web-reader {commit}:src/assetVersions.ts by scripts/sync_hasu.py "
        f"({', '.join(VERSION_PREFIXES)}); don't edit here.\n" + "\n".join(lines) + "\n"
    )
    kept = sum(1 for ln in lines if re.match(r'\s*"', ln))
    print(f"  src/assetVersions.ts ({kept} directories)")

    catalog = show(args.repo, args.ref, "public/data/live_costumes.json")
    if catalog is None:
        raise SystemExit("public/data/live_costumes.json: not found")
    (ROOT / "public" / "data").mkdir(parents=True, exist_ok=True)
    (ROOT / "public" / "data" / "live_costumes.json").write_text(catalog)
    print("  public/data/live_costumes.json")
    (OUT / "SOURCE").write_text(f"hasu-web-reader {args.ref} {commit}\n")


if __name__ == "__main__":
    main()
