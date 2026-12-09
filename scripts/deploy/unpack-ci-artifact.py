#!/usr/bin/env python3
"""Unpack the exact artifact payload after its GitHub ZIP digest was verified."""
import base64
import hashlib
import json
import pathlib
import re
import runpy
import shutil
import stat
import sys
import tarfile
import zipfile

MAX_ZIP_CONTENT = 64 * 1024 * 1024
ALIYUN_FILES = {"aliyun.tar.gz", "aliyun.tar.gz.sha256"}


def unpack_exact(zip_path, destination, expected):
    with zipfile.ZipFile(zip_path) as archive:
        files = []
        directories = {parent.as_posix() + "/" for name in expected
                       for parent in pathlib.PurePosixPath(name).parents if parent.parts}
        seen = set()
        total = 0
        for item in archive.infolist():
            name = item.filename
            if name != item.orig_filename or name in seen or name not in expected | directories:
                raise ValueError("Artifact ZIP must contain exactly the expected file paths")
            seen.add(name)
            mode = stat.S_IFMT(item.external_attr >> 16)
            if name in directories:
                if not item.is_dir() or mode not in (0, stat.S_IFDIR) or item.file_size:
                    raise ValueError("Invalid ZIP directory")
                continue
            if mode not in (0, stat.S_IFREG) or item.flag_bits & 1:
                raise ValueError("Unsupported ZIP member")
            total += item.file_size
            if total > MAX_ZIP_CONTENT or name == "aliyun.tar.gz.sha256" and item.file_size > 4096:
                raise ValueError("Artifact exceeds extraction limits")
            files.append(item)

        if {item.filename for item in files} != expected:
            raise ValueError("Artifact ZIP is missing expected files")
        for item in files:
            target = destination / item.filename
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)


def check_aliyun(destination, request):
    bundle = destination / "aliyun.tar.gz"
    sidecar = (destination / "aliyun.tar.gz.sha256").read_text(encoding="utf-8")
    match = re.fullmatch(r"([a-f0-9]{64}) [ *]aliyun\.tar\.gz\n?", sidecar)
    if not match:
        raise ValueError("Invalid bundle SHA-256 sidecar")
    with bundle.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != match.group(1):
            raise ValueError("Bundle SHA-256 mismatch")
    release_members = runpy.run_path(str(pathlib.Path(__file__).with_name("extract-release.py")))["release_members"]
    fields = ("target", "commit", "runId", "prNumber") if request["target"] == "preview" else ("target", "commit", "runId")
    expected = {key: request[key] for key in fields}
    with tarfile.open(bundle, "r:gz") as archive:
        members = release_members(archive)
        member = members.get("public/deployment.json")
        if member is None or not member.isfile() or member.size > 65_536:
            raise ValueError("Missing or oversized deployment metadata")
        metadata = json.load(archive.extractfile(member))
        if (not isinstance(metadata, dict) or metadata != expected or type(metadata["runId"]) is not int
                or "prNumber" in expected and type(metadata["prNumber"]) is not int):
            raise ValueError("Deployment metadata does not match the requested artifact")


if __name__ == "__main__":
    if sys.argv[1] == "--worker":
        _, _, zip_path, directory, inventory = sys.argv
        unpack_exact(zip_path, pathlib.Path(directory), set(json.loads(inventory)))
    else:
        _, zip_path, directory, encoded = sys.argv
        destination = pathlib.Path(directory)
        unpack_exact(zip_path, destination, ALIYUN_FILES)
        check_aliyun(destination, json.loads(base64.b64decode(encoded, validate=True)))
