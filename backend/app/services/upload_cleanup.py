"""Call only while holding the AI root's exclusive owner lock."""
import logging
import os
import re


def remove_orphan_uploads(root):
    count = 0
    for folder in root.iterdir():
        if not re.fullmatch("[0-9a-f]{32}", folder.name) or folder.is_symlink() or not folder.is_dir():
            continue
        raw = folder / "upload.bin"
        if raw.is_file() or raw.is_symlink():
            stamp = folder.stat()
            raw.unlink()
            os.utime(folder, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
            count += 1
    logging.getLogger(__name__).info("Removed orphan uploads: %d", count)
    return count


def sweep_when_unowned(root):
    """A disabled inference service may still have remnants from an older run."""
    import fcntl
    if root.is_symlink() or not root.is_dir():
        return
    with (root / ".owner-lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        remove_orphan_uploads(root)
