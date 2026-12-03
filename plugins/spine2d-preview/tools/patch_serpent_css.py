"""Give Serpent's inspector plugin views a real height.

Serpent (0.3.x) renders plugin views in the inspector inside a flex host with
`flex:1; min-height:0` in an auto-height column, so the host collapses to 0px
and the plugin iframe is clipped. This adds one CSS rule to the renderer
stylesheet inside resources/app.asar.

Usage (close Serpent first):
  python patch_serpent_css.py                 # patch D:/mytools/Serpent
  python patch_serpent_css.py --restore       # put the original app.asar back
  python patch_serpent_css.py --asar <path>   # another install / a test copy

The original is kept next to it as app.asar.orig-<size> the first time.
Re-run after every Serpent update (an update replaces app.asar).
"""
import argparse
import hashlib
import json
import os
import shutil
import struct
import sys

MARK = b"/*serpent-inspector-plugin-height*/"
RULE = (MARK + b".plugin-inspector-views .plugin-view-host{flex:none;height:380px;"
        b"min-height:160px;max-height:80vh;resize:vertical}")
CSS_DIR = (".vite", "renderer", "main_window", "assets")
BLOCK = 4 * 1024 * 1024


def read_header(f):
    f.seek(0)
    size_pickle = f.read(8)
    _, header_size = struct.unpack("<II", size_pickle)
    header_pickle = f.read(header_size)
    _, str_len = struct.unpack("<II", header_pickle[:8])
    header = json.loads(header_pickle[8:8 + str_len].decode("utf8"))
    return header, 8 + header_size


def write_header(header):
    s = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf8")
    pad = (4 - len(s) % 4) % 4
    payload = struct.pack("<I", len(s)) + s + b"\0" * pad
    pickle = struct.pack("<I", len(payload)) + payload
    return struct.pack("<II", 4, len(pickle)) + pickle


def integrity(data):
    return {
        "algorithm": "SHA256",
        "hash": hashlib.sha256(data).hexdigest(),
        "blockSize": BLOCK,
        "blocks": [hashlib.sha256(data[i:i + BLOCK]).hexdigest() for i in range(0, max(len(data), 1), BLOCK)],
    }


def find_css(header):
    node = header
    for part in CSS_DIR:
        node = node["files"][part]
    names = [n for n in node["files"] if n.startswith("main_window") and n.endswith(".css")]
    if len(names) != 1:
        sys.exit(f"Expected one main_window*.css, found: {names}")
    return names[0], node["files"][names[0]]


def patch(path):
    with open(path, "rb") as f:
        header, data_start = read_header(f)
        name, entry = find_css(header)
        if entry.get("unpacked"):
            sys.exit("Stylesheet is unpacked; not supported.")
        f.seek(data_start + int(entry["offset"]))
        css = f.read(entry["size"])
        if MARK in css:
            print("Already patched:", name)
            return
        f.seek(0, os.SEEK_END)
        end = f.tell()
    backup = f"{path}.orig-{end}"
    if not os.path.exists(backup):
        shutil.copy2(path, backup)
        print("Backup:", backup)
    new_css = css.rstrip(b"\n") + b"\n" + RULE + b"\n"
    # Append the new stylesheet after the existing file data and point the
    # entry at it; every other offset stays valid.
    entry["offset"] = str(end - data_start)
    entry["size"] = len(new_css)
    entry["integrity"] = integrity(new_css)
    new_header = write_header(header)
    tmp = path + ".patching"
    with open(path, "rb") as src, open(tmp, "wb") as dst:
        dst.write(new_header)
        src.seek(data_start)
        shutil.copyfileobj(src, dst, 16 * 1024 * 1024)
        dst.write(new_css)
    os.replace(tmp, path)
    print("Patched:", name, "in", path)


def restore(path):
    folder, base = os.path.split(path)
    backups = sorted(n for n in os.listdir(folder) if n.startswith(base + ".orig-"))
    if not backups:
        sys.exit("No backup found.")
    shutil.copy2(os.path.join(folder, backups[-1]), path)
    print("Restored", path, "from", backups[-1])


def verify(path):
    with open(path, "rb") as f:
        header, data_start = read_header(f)
        name, entry = find_css(header)
        f.seek(data_start + int(entry["offset"]))
        css = f.read(entry["size"])
    ok = MARK in css and css.lstrip().startswith(b"@") or MARK in css
    print("Verify:", name, entry["size"], "bytes,", "rule present" if MARK in css else "rule MISSING")
    return ok


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--asar", default=r"D:\mytools\Serpent\resources\app.asar")
    ap.add_argument("--restore", action="store_true")
    a = ap.parse_args()
    if a.restore:
        restore(a.asar)
    else:
        patch(a.asar)
        verify(a.asar)
