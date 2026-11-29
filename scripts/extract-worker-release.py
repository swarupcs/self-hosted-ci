"""Extract a verified release in a new, root-private staging directory."""
import shutil
import sys
import tarfile
from pathlib import Path, PurePosixPath


def extract(archive, directory):
    root = Path(directory).resolve(strict=True)
    root.chmod(0o755)
    if any(root.iterdir()):
        raise ValueError("Staging directory must be empty")
    seen = set()
    links = []
    total = 0
    with tarfile.open(archive, "r|gz") as artifact:
        for item in artifact:
            name = PurePosixPath(item.name)
            total += item.size
            if name.is_absolute() or ".." in name.parts or total > 512 * 1024**2:
                raise ValueError("Unsafe archive member")
            if not name.parts and item.isdir():
                continue
            if name in seen or len(seen) >= 50_000 or not name.parts:
                raise ValueError("Duplicate or excessive archive members")
            seen.add(name)
            target = root.joinpath(*name.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            for parent in target.parents:
                if parent == root:
                    break
                parent.chmod(0o755)
            if item.isdir():
                target.mkdir(exist_ok=True)
                target.chmod(0o755)
            elif item.isreg() and item.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                with target.open("xb") as output, artifact.extractfile(item) as source:
                    shutil.copyfileobj(source, output)
                target.chmod(0o755 if item.mode & 0o111 else 0o644)
            elif item.issym() and "node_modules" in name.parts[:-1]:
                link = PurePosixPath(item.linkname)
                if link.is_absolute() or not link.parts:
                    raise ValueError("Invalid dependency link")
                links.append((target, item.linkname))
            else:
                raise ValueError("Unsupported archive member")

    # Delaying links keeps extraction from traversing them. Resolve every link
    # after creation to reject chains that leave the package or are incomplete.
    for target, name in links:
        target.symlink_to(name)
    for target, _ in links:
        if not target.resolve(strict=True).is_relative_to(root):
            raise ValueError("Dependency link escapes package")


if __name__ == "__main__":
    extract(*sys.argv[1:])
