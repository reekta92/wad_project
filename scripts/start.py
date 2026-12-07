#!/usr/bin/env python3
"""Set up and run the local development project until Ctrl+C."""

import os
import shutil
import signal
import subprocess
import sys
import time

from run import COMMANDS, ROOT, environment
from setup import create_environment


def start():
    for command in ("docker", "go", "npm"):
        if shutil.which(command) is None:
            raise ValueError(f"Missing {command}; install the prerequisites listed in README.md.")
    create_environment(ROOT)
    env = environment(ROOT, os.environ)
    print("Starting PostgreSQL and Keycloak...", flush=True)
    subprocess.run(["docker", "compose", "up", "-d", "--wait", "--wait-timeout", "240"], cwd=ROOT, env=env, check=True)
    for name in ("migrate", "seed", "provision"):
        directory, command = COMMANDS[name]
        print(f"Running {name}...", flush=True)
        subprocess.run(command, cwd=ROOT / directory, env=env, check=True)
    subprocess.run(["npm", "ci"], cwd=ROOT / "frontend", env=env, check=True)

    processes = []
    try:
        for name in ("server", "web"):
            directory, command = COMMANDS[name]
            process = subprocess.Popen(command, cwd=ROOT / directory, env=env, start_new_session=True)
            processes.append((name, process))
        print("Starting application at http://localhost:5173 (wait for Vite's ready message).", flush=True)
        print(f"API: http://{env.get('API_ADDRESS', '127.0.0.1:8080')}", flush=True)
        print("Login credentials: .local/demo-accounts.json. Press Ctrl+C to stop the API and frontend.", flush=True)
        while True:
            for name, process in processes:
                status = process.poll()
                if status is not None:
                    raise RuntimeError(f"{name} exited with status {status}; stopping the project.")
            time.sleep(0.25)
    finally:
        # Stop the whole group: go run and npm both launch child processes.
        for _, process in processes:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        for _, process in processes:
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
        print("API and frontend stopped. Docker services and database are preserved; use docker compose stop to stop them.", flush=True)


def interrupted(_signal, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    try:
        start()
    except KeyboardInterrupt:
        print("\nStopped. Docker services and database are preserved.")
        sys.exit(130)
    except (ValueError, OSError, subprocess.CalledProcessError, RuntimeError) as error:
        print(f"Startup failed: {error}", file=sys.stderr)
        sys.exit(1)
