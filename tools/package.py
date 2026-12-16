"""Zip the extension (road-trip-planner/) into dist/road-trip-planner-v<version>.zip.

The zip is for sharing or uploading to the Chrome Web Store. To use it yourself,
load the road-trip-planner/ folder (or the zip, unzipped) with "Load unpacked".
"""
import json, os, zipfile

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ext = os.path.join(root, "road-trip-planner")
version = json.load(open(os.path.join(ext, "manifest.json"), encoding="utf-8"))["version"]
os.makedirs(os.path.join(root, "dist"), exist_ok=True)
out = os.path.join(root, "dist", f"road-trip-planner-v{version}.zip")
n = 0
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for d, _, files in os.walk(ext):
        for f in sorted(files):
            p = os.path.join(d, f)
            z.write(p, os.path.relpath(p, ext).replace(os.sep, "/"))  # manifest.json at the top
            n += 1
print(f"{out} ({n} files, {os.path.getsize(out) // 1024} KB)")
