#!/usr/bin/env python3
"""Extract a bounded static release using Python 3.12+'s data filter."""
import pathlib
import sys
import tarfile

MAX_SIZE = 128 * 1024 * 1024
MAX_MEMBERS = 1000


def release_members(archive):
    members = {}
    total_size = 0
    for member in archive:
        total_size += member.size
        name = member.name
        path = pathlib.PurePosixPath(name)
        if (path.is_absolute() or ".." in path.parts or path.as_posix() != name
                or "\\" in name or not path.parts or name in members):
            raise ValueError("Unsafe or duplicate archive path")
        if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or member.size < 0:
            raise ValueError("Unsupported release archive member")
        if len(members) >= MAX_MEMBERS or total_size > MAX_SIZE:
            raise ValueError("Release archive exceeds extraction limits")
        if (path.parts[0] != "public" and name != "release.json"
                or name == "release.json" and not member.isfile()
                or name == "public" and not member.isdir()):
            raise ValueError("Unexpected release archive path")
        members[name] = member
    for name in ("release.json", "public/index.html"):
        if name not in members or not members[name].isfile():
            raise ValueError("Release manifest or lobby index missing")
    return members


if __name__ == "__main__":
    archive_path, destination = sys.argv[1:]
    with tarfile.open(archive_path, "r:gz") as archive:
        members = release_members(archive)
        archive.extractall(destination, members=members.values(), filter="data")
