"""Bounded protocol on private inherited pipes; no arbitrary paths or payloads."""
import os
import selectors
import time


def drive_pointer_child(child, *, mode, guard, authorized, read, record=None, timeout=30):
    if mode not in ("switch","rollback") or not 0 < timeout <= 180:
        raise ValueError("pointer bridge configuration")
    if (mode == "switch") != callable(record):
        raise ValueError("pointer journal mode")
    fi, fo = child.stdin.fileno(), child.stdout.fileno()
    deadline=time.monotonic()+timeout
    ops={b"guard":guard,b"authorize":authorized,b"read":read}
    committed=False
    try:
        os.set_blocking(fo,False)
        with selectors.DefaultSelector() as poll:
            poll.register(fo,selectors.EVENT_READ)
            for _ in range(32):
                frame=bytearray()
                while not frame.endswith(b"\n"):
                    remaining=deadline-time.monotonic()
                    if remaining<=0 or not poll.select(remaining):
                        raise ValueError("pointer child deadline")
                    chunk=os.read(fo,64)
                    if not chunk:
                        raise ValueError("pointer child ended without acknowledgement")
                    frame.extend(chunk)
                    if len(frame)>64 or (b"\n" in frame and not frame.endswith(b"\n")) or frame.count(b"\n")>1:
                        raise ValueError("pointer child frame bounds")
                msg=bytes(frame[:-1])
                if ((mode=="switch" and msg==b"done:switched" and committed) or
                    (mode=="rollback" and msg in (b"done:rolled_back",b"done:already_previous"))):
                    if child.wait(timeout=max(0,deadline-time.monotonic()))!=0 or os.read(fo,1)!=b"":
                        raise ValueError("pointer child result is uncertain")
                    return msg.decode("ascii").removeprefix("done:")
                if msg==b"record" and mode=="switch" and not committed:
                    ok=record() is True
                    committed=ok
                    if not ok: raise ValueError("intent was not recorded")
                elif msg in ops:
                    ok=ops[msg]() is True
                else:
                    raise ValueError("unsupported pointer child operation")
                if os.write(fi,b"1\n" if ok else b"0\n")!=2:
                    raise ValueError("pointer child write failed")
        raise ValueError("too many pointer child messages")
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=2)
