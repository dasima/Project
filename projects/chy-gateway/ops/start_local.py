"""Start the isolated chy-console Compose stack, then the loopback-only console."""
import argparse
import http.client
import os
import subprocess
import time
import webbrowser

from console import ROOT, serve


def ready(port, path, marker=b""):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        return response.status == 200 and marker in response.read(32768)
    except (OSError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--stop", action="store_true", help="Stop the demo stack, preserving database volumes")
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args()
    if not 0 < args.port < 65536:
        parser.error("Invalid port")
    os.environ.update(COMPOSE_PROJECT_NAME="chy-console", CHY_LOCAL_IMAGE="chy-gateway:console-local")
    if args.stop:
        subprocess.run(["docker", "compose", "down"], cwd=ROOT, check=True)
        return
    base = f"http://127.0.0.1:{args.port}"
    existing = ready(args.port, "/", b'content="width=device-width') and ready(args.port, "/", b'chy-session')
    if not existing:
        server = serve(args.port, False)
    if not existing or not ready(int(os.getenv("CHY_API_METRICS_PORT", "19090")), "/readyz"):
        subprocess.run(["docker", "compose", "up", "--build", "-d"], cwd=ROOT, check=True)
    for suffix, default in (("API",19090), ("ADMIN",19091), ("WORKER",19093)):
        for _ in range(45):
            if ready(int(os.getenv("CHY_" + suffix + "_METRICS_PORT", default)), "/readyz"):
                break
            time.sleep(1)
        else:
            raise SystemExit(f"{suffix} is not ready. Check docker compose -p chy-console ps -a")
    print("chy console  " + base, flush=True)
    if not args.no_browser:
        webbrowser.open(base)
    if existing:
        print("A console is already running. Check its environment label before testing.")
        return
    print("Press Ctrl+C to stop the UI. Use python -B ops/start_local.py --stop to stop the containers.")
    with server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as exc:
        raise SystemExit("Check Docker Desktop, Compose and local ports. " + str(exc))
