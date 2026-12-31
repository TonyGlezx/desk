# Desk

A local chat app. The browser talks to a Bun frontend. The frontend talks to a Rust middleware. The middleware talks to a Zig backend. The backend runs one binary per task folder.

The chat page uses a local model through llama.cpp. Model weights are not in this repository.

## Run

Build the three servers, then start them:

```sh
zig build-exe backend/backend.zig -OReleaseFast -femit-bin=backend/backend
rustc middleware/middleware.rs -O -o middleware/middleware
bun install
bun build frontend/entry.tsx --outfile=frontend/app.js --minify
./run.sh
```

The UI is `http://127.0.0.1:8789/chat`. Set `DESK_HOST=0.0.0.0` before `./run.sh` if another machine on the tailnet should open it.

## Models

Each model is a folder under `models/`. The folder holds `manifest.json`, the GGUF files, an optional Jinja template, and `settings.json`. The infer worker reads `DESK_MODELS` (default `models`) and `DESK_INFER_ACTIVE` (default `data/infer/active.json`).

llama.cpp is not vendored here. Point the infer build at your llama.cpp checkout.

## Bot computer

The `computer` task runs one shell command in a separate container. It does not call the host `podman` binary itself. It writes to the socket at `DESK_COMPUTER_SOCK`. The default work folder is `$HOME/desk-bot`, mounted in that container at `/work`. `door.py` is the host listener for that socket.

The computer image is `computer/Dockerfile`, based on `debian:latest`. Debian does not ship sudo, so the image installs it and allows root to run it without a password. Commands already run as root. Recreate the container from that image to keep sudo:

```sh
podman build -t desk-bot -f computer/Dockerfile computer
podman rm -f desk-bot
podman run -d --name desk-bot -v "$HOME/desk-bot:/work" desk-bot
```
