"""Hold the Slack source's kernel lock until parent pipe EOF. No PID lock stealing."""
import fcntl
import os
import stat
import sys

# fd3 shares the parent's open file description. Killing this helper cannot
# unlock a still-running parent transaction. Parent closes it in finally.
fd = 3
s = os.fstat(fd)
if not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or s.st_nlink != 1:
    raise RuntimeError('unsafe_slack_lock')
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(73)
print('READY', flush=True)
while sys.stdin.buffer.read(4096):
    pass
os.close(fd)
