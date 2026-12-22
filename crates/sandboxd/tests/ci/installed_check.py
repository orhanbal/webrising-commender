"""Talks to an installed wecommander-sandboxd the way the agent will.

python3 installed_check.py SOCKET STORAGE_ROOT [--expect-refused]
"""
import json
import socket
import sys


def ask(path, request):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(900)
    s.connect(path)
    s.sendall((json.dumps(request) + "\n").encode())
    data = b""
    while not data.endswith(b"\n"):
        chunk = s.recv(65536)
        if not chunk:
            break
        data += chunk
    s.close()
    return json.loads(data) if data else None


def ok(path, request):
    answer = ask(path, request)
    assert answer and answer["ok"], f"{request['op']}: {answer}"
    return answer["data"]


def main():
    path, root = sys.argv[1], sys.argv[2]
    if "--expect-refused" in sys.argv:
        try:
            answer = ask(path, {"op": "hello"})
        except OSError as e:
            print(f"refused by the socket: {e}")
            return
        assert answer is None, f"an untrusted account got an answer: {answer}"
        print("refused by sandboxd")
        return
    print(ok(path, {"op": "hello"}))
    created = ok(path, {"op": "create", "name": "Installed check", "image": "generic-debian",
                        "storageRoot": root, "limits": {"cpus": 1, "memoryMb": 256, "diskGb": 1, "pids": 64}})
    sid = created["id"]
    ok(path, {"op": "start", "id": sid})
    run = ok(path, {"op": "exec", "id": sid, "command": "id -u; cat /sys/fs/cgroup/cpu.max; cat /sys/fs/cgroup/memory.max"})
    print(run)
    lines = run["stdout"].split()
    assert lines[0] == "1000", lines
    assert lines[1] == "100000", f"cpu limit not applied: {lines}"
    assert lines[3] == str(256 * 1024 * 1024), lines
    ok(path, {"op": "delete", "id": sid})
    assert ok(path, {"op": "list"})["sandboxes"] == []
    print("installed sandboxd works")


main()
