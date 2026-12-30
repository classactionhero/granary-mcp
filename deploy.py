#!/usr/bin/env python3
"""Deploy the granary-mcp worker: uploads worker.js as the
`granary-mcp` script on workers.dev, enables the workers.dev
subdomain route, and sets the ADMIN_SECRET worker secret from
~/.config/granary-mcp-admin-secret (the same secret value cah-mcp
uses for its /admin/tool-stats gate; the value is never printed,
only its length).

No custom domain: the account's zone list (checked 2026-12-28) has
no granarydata.* zone, so workers.dev is the serving route:
  https://granary-mcp.jzeichner.workers.dev

Auth: registered custom.cloudflare surrogate credential, sent
exactly as returned (same pattern as cah-mcp/deploy.py).

Verify after deploy:
  curl https://granary-mcp.jzeichner.workers.dev/health
"""
import io
import json
import os
import sys
import urllib.request
import uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT_ID = "e8ad89a2576096f90b76be3f8f562dbf"
SCRIPT_NAME = "granary-mcp"
HERE = os.path.dirname(os.path.abspath(__file__))
ADMIN_SECRET_FILE = os.path.expanduser("~/.config/granary-mcp-admin-secret")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def api(method, path, data=None, content_type="application/json"):
    url = BASE + path
    if isinstance(data, (bytes, bytearray)):
        body = bytes(data)
    elif data is not None:
        body = json.dumps(data).encode()
    else:
        body = None
    req = urllib.request.Request(url, data=body, method=method)
    if body is not None and content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, "custom.cloudflare",
                             allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        payload = e.read()
        try:
            return e.code, json.loads(payload.decode())
        except Exception:
            return e.code, {"raw": payload[:500].decode("utf-8", "replace")}


def build_multipart(metadata, script_text, embeddings_text):
    boundary = "----granarymcp" + uuid.uuid4().hex
    buf = io.BytesIO()

    def part(name, filename, ctype, content):
        buf.write(f"--{boundary}\r\n".encode())
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        buf.write(disp.encode() + b"\r\n")
        buf.write(f"Content-Type: {ctype}\r\n\r\n".encode())
        buf.write(content)
        buf.write(b"\r\n")

    part("metadata", None, "application/json", json.dumps(metadata).encode())
    part("worker.js", "worker.js", "application/javascript+module",
         script_text.encode())
    # Second module: precomputed catalog embeddings imported by
    # worker.js as ./embeddings.js (semantic search).
    part("embeddings.js", "embeddings.js", "application/javascript+module",
         embeddings_text.encode())
    buf.write(f"--{boundary}--\r\n".encode())
    return buf.getvalue(), f"multipart/form-data; boundary={boundary}"


def step(msg):
    print("==", msg, flush=True)


def main():
    # 1. Upload the worker script (first deploy carries the ToolStats
    # DO class migration; later uploads are steady-state and the
    # migration block is accepted as already applied).
    step("worker upload")
    with open(os.path.join(HERE, "worker.js")) as f:
        script_text = f.read()
    with open(os.path.join(HERE, "embeddings.js")) as f:
        embeddings_text = f.read()
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2025-01-01",
        "bindings": [
            {"type": "plain_text", "name": "CATALOG_URL",
             "text": "https://granarydata.pages.dev/catalog.json"},
            {"type": "durable_object_namespace", "name": "TOOL_STATS",
             "class_name": "ToolStats"},
            # Workers AI binding: live query embeddings for semantic
            # search (catalog vectors are precomputed in embeddings.js).
            {"type": "ai", "name": "AI"},
        ],
        "migrations": {"new_sqlite_classes": ["ToolStats"]},
    }
    body, ctype = build_multipart(metadata, script_text, embeddings_text)
    s, r = api("PUT", f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}",
               data=body, content_type=ctype)
    print("upload status", s, json.dumps(r)[:400])
    if not r.get("success"):
        # Error 10074: the ToolStats new-sqlite-class migration is
        # already applied and the class is depended on by existing
        # Durable Objects, so the API refuses to re-apply it. Retry
        # the identical upload without the migrations block
        # (steady-state redeploy).
        codes = [e.get("code") for e in r.get("errors", [])]
        if 10074 not in codes:
            sys.exit("worker upload failed")
        print("migration already applied (10074); retrying without migrations")
        metadata.pop("migrations", None)
        body, ctype = build_multipart(metadata, script_text, embeddings_text)
        s, r = api("PUT",
                   f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}",
                   data=body, content_type=ctype)
        print("upload retry status", s, json.dumps(r)[:400])
        if not r.get("success"):
            sys.exit("worker upload failed on steady-state retry")

    # 2. Enable the workers.dev route for this script.
    step("workers.dev subdomain")
    s, r = api("POST",
               f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/subdomain",
               data={"enabled": True, "previews_enabled": False})
    print("subdomain status", s, json.dumps(r)[:400])
    if not r.get("success"):
        sys.exit("workers.dev enable failed")

    # 3. ADMIN_SECRET worker secret (same value as cah-mcp's gate,
    # read from the local mode-600 file; never printed).
    step("admin secret")
    with open(ADMIN_SECRET_FILE) as f:
        secret_value = f.read().strip()
    assert len(secret_value) >= 32, "admin secret file looks wrong"
    s, r = api("PUT",
               f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/secrets",
               data={"name": "ADMIN_SECRET", "text": secret_value,
                     "type": "secret_text"})
    print("secret status", s, "name ADMIN_SECRET len", len(secret_value),
          "success", r.get("success"))
    if not r.get("success"):
        sys.exit("secret set failed")
    print("done — verify: curl https://granary-mcp.jzeichner.workers.dev/health")


if __name__ == "__main__":
    main()
