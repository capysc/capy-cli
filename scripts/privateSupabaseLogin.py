"""Private macOS and Linux adapter for the pinned Supabase CLI. No terminal logging."""
import errno, fcntl, os, pty, re, select, signal, struct, subprocess, sys, termios, time
from pathlib import Path

def login():
    binary = Path(sys.argv[1])
    if not binary.is_absolute() or sys.platform not in ("darwin", "linux") or os.environ.get("SUPABASE_NO_KEYRING") != "1":
        return 3
    if subprocess.check_output([binary,"--version"],stderr=subprocess.DEVNULL,timeout=10).strip() != b"3.6.0":
        return 3
    os.umask(0o077)
    pid, fd = pty.fork()
    if pid == 0:
        # The pinned CLI cannot render its prompt in a zero-column launchd PTY.
        fcntl.ioctl(0,termios.TIOCSWINSZ,struct.pack("HHHH",40,160,0,0))
        os.execv(binary,[str(binary),"login","--name","Capy","--no-browser"])
    def stop(*_):
        raise SystemExit(2)
    signal.signal(signal.SIGTERM,stop)
    deadline=time.monotonic()+900
    opened=False
    window=b""
    attempts=0
    try:
        while time.monotonic() < deadline:
            if not select.select([fd],[],[],1)[0]:
                continue
            try:
                part=os.read(fd,4096)
            except OSError as error:
                if error.errno!=errno.EIO:
                    raise
                part=b""
            if not part:
                _,status=os.waitpid(pid,0)
                return 0 if opened and os.waitstatus_to_exitcode(status)==0 else 1
            window=(window+part)[-8192:]
            plain=re.sub(rb"\x1b\[[0-9;?]*[a-zA-Z]",b"",window)
            if not opened:
                found=re.search(rb"https://supabase\.com/dashboard/cli/login\?[^\s\x1b]+(?=\s)",plain)
                if not found:
                    continue
                print(found.group().decode("ascii"),flush=True)
                mode=sys.stdin.readline().strip()
                if mode not in ("ready","tailnet","sealed") or (sys.platform == "linux" and mode != "sealed"):
                    return 3
                opened=True
            # A redraw while typing is not a fresh challenge.
            retry=f"Retry ({attempts}/2):".encode("ascii")
            if attempts and retry not in plain:
                continue
            prompt_text=plain.partition(retry)[2] if attempts else plain
            if b"Enter your verification code:" not in prompt_text:
                continue
            attempts+=1
            if attempts>3:
                return 1
            print("waiting",flush=True)
            window=b""
            if mode in ("tailnet","sealed"):
                # Only the customer CLI’s private pipe. Never read the user's terminal.
                if sys.stdin.isatty() or not select.select([sys.stdin],[],[],max(0,deadline-time.monotonic()))[0]:
                    return 2
                response=sys.stdin.buffer.readline(34)
                if not re.fullmatch(rb"[a-zA-Z0-9-]{4,32}\n",response):
                    return 2
                os.write(fd,response[:-1]+b"\r")
                del response
                continue
            prefix="Open Supabase in the Keep flow and sign in there." if attempts==1 else "Supabase could not verify that response. Check the code on the Supabase page."
            script='activate\ntext returned of (display dialog "'+prefix+' Enter the verification code from Supabase here. Only the local Supabase CLI receives it." default answer "" with hidden answer buttons {"Cancel", "Verify"} default button "Verify" cancel button "Cancel" with title "Capy Keep · Supabase")'
            while True:
                with subprocess.Popen(["/usr/bin/osascript","-e",script],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as prompt:
                    try:
                        out,_=prompt.communicate(timeout=max(1,deadline-time.monotonic()))
                    finally:
                        if prompt.poll() is None:
                            prompt.kill()
                if prompt.returncode:
                    return 2
                code=out.strip()
                if re.fullmatch(rb"[a-zA-Z0-9-]{4,32}",code):
                    os.write(fd,code+b"\r")
                    del code,out
                    break
        return 1
    finally:
        os.close(fd)
        try:
            if not os.waitpid(pid,os.WNOHANG)[0]:
                os.kill(pid,signal.SIGTERM)
                os.waitpid(pid,0)
        except (ChildProcessError,ProcessLookupError):
            pass

if __name__=="__main__":
    try:
        sys.exit(login())
    except Exception:
        sys.exit(3)
