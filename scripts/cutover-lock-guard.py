#!/usr/bin/env python3
"""Permanent kernel flock, exec-inherited by the entire finite controller run."""
import os, sys, stat, fcntl

def main():
    root, executable, *args = sys.argv[1:]
    os.makedirs(root, mode=0o700, exist_ok=True)
    directory = os.lstat(root)
    if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.getuid():
        raise RuntimeError('unsafe controller directory')
    os.chmod(root, 0o700)
    fd = os.open(os.path.join(root, 'controller.flock'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
        raise RuntimeError('unsafe controller lock')
    os.fchmod(fd, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 73
    os.set_inheritable(fd, True)
    env = dict(os.environ, MEMORY_CUTOVER_LOCK_FD=str(fd))
    os.execve(executable, [executable, *args], env)

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        print('controller lock refused', file=sys.stderr)
        sys.exit(74)
