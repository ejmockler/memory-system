#!/usr/bin/env python3
"""Stable kernel ownership, inherited by repair, with parent-independent timeout."""
import fcntl
import os
import signal
import stat
import subprocess
import sys


def main():
    lock, seconds, command, *args = sys.argv[1:]
    timeout = float(seconds)
    if not 0 < timeout <= 86400:
        raise ValueError('invalid repair timeout')
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.getuid():
        raise ValueError('unsafe worker lock')
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return 75
    # Never unlink this inode. Both guard and actual worker retain the flock,
    # so even SIGKILL of either parent cannot authorize a concurrent repair.
    child = None
    stopping = False
    def stop(_signal, _frame):
        nonlocal stopping
        stopping = True
        if child is not None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        child = subprocess.Popen([command, *args], pass_fds=(fd,), start_new_session=True)
        if stopping:
            stop(None, None)
        try:
            code = child.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            stop(None, None)
            child.wait()
            return 124
        return 143 if stopping else (code if code >= 0 else 128 - code)
    finally:
        os.close(fd)


if __name__ == '__main__':
    sys.exit(main())
