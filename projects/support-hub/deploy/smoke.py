"""Smoke-test the local Linux image with two replicas and an ephemeral database."""
import http.client
import json
import os
import secrets
import subprocess
import time
from http.cookies import SimpleCookie


def docker(*args, env=None):
    return subprocess.check_output(["docker", *args], text=True, env=env).strip()


def wait_for(check, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if check():
                return
        except (OSError, http.client.HTTPException, subprocess.CalledProcessError):
            pass
        time.sleep(0.4)
    raise RuntimeError("Timed out waiting for the local container")


def request(port, path, jar, data=None, status=200, host="support.example.com"):
    headers = {"Host": host, "Origin": "https://" + host, "Content-Type": "application/json",
               "Cookie": "; ".join(k + "=" + v for k, v in jar.items())}
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
    try:
        body = json.dumps(data).encode() if data is not None else None
        conn.request("POST" if body else "GET", path, body, headers)
        response = conn.getresponse()
        payload = response.read()
        if response.status != status:
            raise RuntimeError(f"{path} expected {status}, received {response.status}")
        for name, value in response.getheaders():
            if name.lower() == "set-cookie":
                for key, cookie in SimpleCookie(value).items():
                    assert cookie["secure"] and cookie["httponly"] and cookie["samesite"] == "Strict"
                    jar[key] = cookie.value
        if "application/json" in response.getheader("Content-Type", ""):
            return json.loads(payload)
        return payload
    finally:
        conn.close()


def main():
    if not __debug__:
        raise RuntimeError("Do not run the smoke test with Python -O")
    network = "support-smoke-" + secrets.token_hex(5)
    db_name = network + "-db"
    password = secrets.token_hex(24)
    admin = secrets.token_hex(24)
    env = dict(os.environ, POSTGRES_PASSWORD=password, SUPPORT_ADMIN_PASSWORD=admin,
               SUPPORT_SESSION_SECRET=secrets.token_hex(32),
               SUPPORT_PUBLIC_ORIGIN="https://support.example.com",
               SUPPORT_DATABASE_URL=f"postgres://postgres:{password}@{db_name}:5432/postgres?sslmode=disable")
    containers = []
    ports = []
    docker("network", "create", network)
    try:
        run = ["run", "-d", "--pull=never", "--rm", "--network", network]
        containers.append(docker(*run, "--name", db_name, "--tmpfs", "/var/lib/postgresql/data",
                                 "-e", "POSTGRES_PASSWORD", "postgres:17", env=env))
        wait_for(lambda: "accepting connections" in docker(
            "exec", db_name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"))
        for _ in range(2):
            cid = docker(*run, "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                         "-p", "127.0.0.1::8080", "-e", "SUPPORT_DATABASE_URL",
                         "-e", "SUPPORT_ADMIN_PASSWORD", "-e", "SUPPORT_SESSION_SECRET",
                         "-e", "SUPPORT_PUBLIC_ORIGIN", "support-hub:1.0.0", env=env)
            containers.append(cid)
            ports.append(int(docker("port", cid, "8080/tcp").split(":")[-1]))
        for port in ports:
            wait_for(lambda: request(port, "/livez", {}) == b"")
            request(port, "/readyz", {})
            assert b"<!doctype html" in request(port, "/", {}).lower()
            request(port, "/api/home", {}, status=403, host="invalid.example.com")
            request(port, "/api/ops/state", {}, status=401)
        print("Both Linux replicas are ready. Public host and operator checks passed.", flush=True)
        a, b = ports
        user, ops = {}, {}
        home = request(a, "/api/home", user)
        assert len(home["faqs"]) == 24 and not home["admin"] and not home["demo"]
        question = {"clientId": "ask-1", "source": "wechat", "query": "记录没了"}
        turn = request(a, "/api/ask", user, question)
        assert turn["ambiguous"] and len(turn["choices"]) == 3
        assert request(b, "/api/ask", user, question)["id"] == turn["id"]
        assert not request(b, "/api/home", {})["turns"]
        choice = {"turnId": turn["id"], "id": turn["choices"][0]["id"]}
        reply = request(b, "/api/choose", user, choice)["replies"][0]
        request(a, "/api/feedback", user, {"turnId": turn["id"], "replyId": reply["id"],
                                          "stars": 2, "resolved": False})
        request(b, "/api/handoff", user, {"turnId": turn["id"]})
        request(a, "/api/login", ops, {"password": admin})
        state = request(b, "/api/ops/state", ops)
        assert len(state["turns"]) == 1
        saved = state["turns"][0]
        assert saved["source"] == "wechat" and saved["selected"] == choice["id"]
        assert saved["requestedAt"] and saved["replies"][0]["stars"] == 2
        assert saved["replies"][0]["score"] and saved["handoff"]
        request(b, "/api/ops/reply", ops, {"turnId": turn["id"], "answer": "请说明是在哪个设备上查看记录，我会继续帮您核对。"})
        human = request(a, "/api/home", user)["turns"][0]["replies"][-1]
        assert human["author"] == "human"
        request(a, "/api/feedback", user, {"turnId": turn["id"], "replyId": human["id"],
                                          "stars": 5, "resolved": True})
        saved = request(b, "/api/ops/state", ops)["turns"][0]
        assert saved["agentAt"] and saved["replies"][-1]["resolvedAt"]
        docker("kill", "--signal=TERM", containers[1])
        request(a, "/readyz", {}, status=503)
        assert request(b, "/api/home", user)["turns"][0]["id"] == turn["id"]
        print("Cross-replica sessions, retry, feedback, handoff, human reply and draining passed.", flush=True)
    finally:
        if containers:
            subprocess.run(["docker", "stop", "--time", "12", *reversed(containers)], stdout=subprocess.DEVNULL)
        docker("network", "rm", network)


if __name__ == "__main__":
    main()
