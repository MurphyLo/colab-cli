"""Runs a command on a pseudo-terminal, relaying it to stdin and stdout."""
import fcntl, os, pty, select, struct, sys, termios

cols, rows, command = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.execvp("bash", ["bash", "-c", command])
try:
    while True:
        for ready in select.select([0, fd], [], [])[0]:
            data = os.read(ready, 65536)
            if not data:
                raise OSError
            os.write(fd if ready == 0 else 1, data)
except OSError:
    pass
os.close(fd)  # hangs up, as sshd does when a channel closes
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
