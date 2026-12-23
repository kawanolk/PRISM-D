#!/usr/bin/env python3
"""Assemble, ad hoc sign, zip and validate PRISM-D.app from a universal binary.

Packaging-time helper only; the app itself does not need Python.
Uses the Python 3 standard library only (no pip packages).

    python3 scripts/bundle-macos.py --binary PATH --out DIR [--rcodesign PATH]

--binary must be an existing fat (universal) Mach-O executable containing
exactly an arm64 and an x86_64 slice.
--out is an output directory (created if needed). Existing PRISM-D.app or
PRISM-D-macos.zip entries (including symlinks) are never overwritten or
deleted; a new numbered subdirectory is used instead.

On macOS the bundle is ad hoc signed with codesign, verified with
--strict and smoke tested with node tests/smoke.cjs. Elsewhere an
explicitly supplied rcodesign executable performs ad hoc signing.
No identity, certificate, configuration or network access is used.
"""

import argparse
import hashlib
import os
import plistlib
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IS_DARWIN = sys.platform == "darwin"

APP_NAME = "PRISM-D.app"
ZIP_NAME = "PRISM-D-macos.zip"
EXECUTABLE = "PRISM-D"
ICON_NAME = "PRISM-D.icns"
EXEC_REL = "Contents/MacOS/" + EXECUTABLE
SIGNATURE_REL = "Contents/_CodeSignature/CodeResources"

CPU_TYPE_X86_64 = 0x01000007
CPU_TYPE_ARM64 = 0x0100000C
REQUIRED_ARCHS = {CPU_TYPE_ARM64: "arm64", CPU_TYPE_X86_64: "x86_64"}
FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
MH_MAGIC_64 = 0xFEEDFACF
MH_EXECUTE = 0x2
LC_CODE_SIGNATURE = 0x1D
CSMAGIC_EMBEDDED_SIGNATURE = 0xFADE0CC0
CSMAGIC_CODEDIRECTORY = 0xFADE0C02
CSSLOT_CODEDIRECTORY = 0
CS_ADHOC = 0x2
CS_HASHTYPE_SHA256 = 2
CS_SHA256_SIZE = 32
CD_HEADER_SIZE = 44

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PNG_IEND = b"\x00\x00\x00\x00IEND\xaeB`\x82"


class PackagingError(Exception):
    pass


def fail(message):
    raise PackagingError(message)


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(cmd, cwd=None):
    print("+ " + " ".join(cmd), flush=True)
    try:
        result = subprocess.run(cmd, cwd=cwd, stdin=subprocess.DEVNULL, check=False)
    except OSError as exc:
        fail(f"failed to run {cmd[0]}: {exc}")
    if result.returncode != 0:
        fail(f"{os.path.basename(cmd[0])} exited with status {result.returncode}")


def verify_code_signature(data, offset, size, dataoff, datasize, special, label):
    """Check the embedded ad hoc SHA-256 CodeDirectory of one Mach-O slice."""
    if datasize < 12 or dataoff + datasize > size:
        fail(f"{label}: LC_CODE_SIGNATURE is out of bounds")
    sig = data[offset + dataoff : offset + dataoff + datasize]
    magic, length, count = struct.unpack_from(">III", sig, 0)
    if magic != CSMAGIC_EMBEDDED_SIGNATURE:
        fail(f"{label}: embedded signature is not a SuperBlob")
    index_end = 12 + count * 8
    if length < index_end or length > datasize:
        fail(f"{label}: embedded signature SuperBlob is out of bounds")
    cd_offset = None
    for index in range(count):
        slot, blob_offset = struct.unpack_from(">II", sig, 12 + index * 8)
        if slot == CSSLOT_CODEDIRECTORY:
            if cd_offset is not None:
                fail(f"{label}: duplicate CodeDirectory")
            cd_offset = blob_offset
    if cd_offset is None:
        fail(f"{label}: no CodeDirectory in embedded signature")
    if cd_offset < index_end or cd_offset + CD_HEADER_SIZE > length:
        fail(f"{label}: CodeDirectory is out of bounds")
    (cd_magic, cd_length, version, flags, hash_offset, _ident, n_special, n_code,
     code_limit, hash_size, hash_type, _platform, page_log, _spare) = struct.unpack_from(
        ">IIIIIIIIIBBBBI", sig, cd_offset
    )
    if cd_magic != CSMAGIC_CODEDIRECTORY:
        fail(f"{label}: invalid CodeDirectory magic")
    if cd_length < CD_HEADER_SIZE or cd_offset + cd_length > length:
        fail(f"{label}: CodeDirectory is out of bounds")
    cd = sig[cd_offset : cd_offset + cd_length]
    if version < 0x20001:
        fail(f"{label}: unsupported CodeDirectory version 0x{version:x}")
    if version >= 0x20100:
        if cd_length < 48:
            fail(f"{label}: truncated CodeDirectory")
        if struct.unpack_from(">I", cd, 44)[0]:
            fail(f"{label}: scatter CodeDirectory is unsupported")
    if version >= 0x20300:
        if cd_length < 64:
            fail(f"{label}: truncated CodeDirectory")
        if struct.unpack_from(">Q", cd, 56)[0]:
            fail(f"{label}: 64-bit code limit is unsupported")
    if not flags & CS_ADHOC:
        fail(f"{label}: CodeDirectory is not ad hoc")
    if hash_type != CS_HASHTYPE_SHA256 or hash_size != CS_SHA256_SIZE:
        fail(f"{label}: primary CodeDirectory is not SHA-256")
    if code_limit != dataoff:
        fail(f"{label}: codeLimit {code_limit} does not match signature offset {dataoff}")
    if not 9 <= page_log <= 16:
        fail(f"{label}: unsupported code page size 2^{page_log}")
    page_size = 1 << page_log
    if n_code != (code_limit + page_size - 1) // page_size:
        fail(f"{label}: code slot count {n_code} does not cover codeLimit {code_limit}")
    if n_special < max(special):
        fail(f"{label}: too few special slots ({n_special})")
    if (hash_offset - n_special * hash_size < CD_HEADER_SIZE
            or hash_offset + n_code * hash_size > cd_length):
        fail(f"{label}: CodeDirectory hash slots are out of bounds")
    for page in range(n_code):
        start = page * page_size
        chunk = data[offset + start : offset + min(start + page_size, code_limit)]
        want = cd[hash_offset + page * hash_size : hash_offset + (page + 1) * hash_size]
        if hashlib.sha256(chunk).digest() != want:
            fail(f"{label}: hash mismatch for code page {page}")
    for slot, (rel, blob) in sorted(special.items()):
        start = hash_offset - slot * hash_size
        if hashlib.sha256(blob).digest() != cd[start : start + hash_size]:
            fail(f"{label}: special slot -{slot} does not match {rel}")


def inspect_slice(data, offset, size, cputype, label, special=None):
    if size < 32:
        fail(f"{label}: Mach-O slice is too small")
    magic, slice_cpu, _subtype, filetype, ncmds, sizeofcmds = struct.unpack_from(
        "<IIIIII", data, offset
    )
    if magic != MH_MAGIC_64:
        fail(f"{label}: slice is not a 64-bit little-endian Mach-O")
    if slice_cpu != cputype:
        fail(f"{label}: slice CPU type does not match the fat header")
    if filetype != MH_EXECUTE:
        fail(f"{label}: slice is not an executable")
    pos = offset + 32
    end = pos + sizeofcmds
    if end > offset + size:
        fail(f"{label}: load commands exceed the slice")
    signature = None
    for _ in range(ncmds):
        if pos + 8 > end:
            fail(f"{label}: truncated load command")
        cmd, cmdsize = struct.unpack_from("<II", data, pos)
        if cmdsize < 8 or pos + cmdsize > end:
            fail(f"{label}: invalid load command size")
        if cmd == LC_CODE_SIGNATURE:
            if cmdsize < 16:
                fail(f"{label}: invalid LC_CODE_SIGNATURE size")
            if signature is not None:
                fail(f"{label}: duplicate LC_CODE_SIGNATURE")
            signature = struct.unpack_from("<II", data, pos + 8)
        pos += cmdsize
    if special is not None:
        if signature is None:
            fail(f"{label}: no code signature")
        verify_code_signature(data, offset, size, signature[0], signature[1], special, label)
    return signature is not None


def inspect_universal(data, label, special=None):
    """Return {arch name: has LC_CODE_SIGNATURE} for a valid universal binary."""
    if len(data) < 8:
        fail(f"{label} is not a universal (fat) Mach-O binary")
    magic, nfat = struct.unpack_from(">II", data, 0)
    if magic == FAT_MAGIC:
        fmt, entry_size = ">IIIII", 20
    elif magic == FAT_MAGIC_64:
        fmt, entry_size = ">IIQQI4x", 32
    else:
        fail(f"{label} is not a universal (fat) Mach-O binary")
    if nfat != len(REQUIRED_ARCHS):
        fail(f"{label} must contain exactly arm64 and x86_64 slices (found {nfat})")
    header_end = 8 + nfat * entry_size
    if header_end > len(data):
        fail(f"{label}: truncated fat header")
    slices = {}
    ranges = []
    for index in range(nfat):
        cputype, _subtype, offset, size, _align = struct.unpack_from(
            fmt, data, 8 + index * entry_size
        )
        name = REQUIRED_ARCHS.get(cputype)
        if name is None:
            fail(f"{label}: unexpected CPU type 0x{cputype:08x}")
        if cputype in slices:
            fail(f"{label}: duplicate {name} slice")
        if offset < header_end or offset + size > len(data):
            fail(f"{label}: {name} slice is out of bounds")
        slices[cputype] = inspect_slice(
            data, offset, size, cputype, f"{label} ({name})", special
        )
        ranges.append((offset, offset + size))
    ranges.sort()
    for (_start_a, end_a), (start_b, _end_b) in zip(ranges, ranges[1:]):
        if start_b < end_a:
            fail(f"{label}: overlapping slices")
    missing = sorted(set(REQUIRED_ARCHS.values()) - {REQUIRED_ARCHS[c] for c in slices})
    if missing:
        fail(f"{label}: missing slices {missing}")
    return {REQUIRED_ARCHS[cputype]: signed for cputype, signed in slices.items()}


def regular_file(path):
    if path.is_symlink() or not path.is_file():
        fail(f"{path} must be an existing regular file")
    return path


def extract_icon_png(path):
    data = regular_file(path).read_bytes()
    if len(data) < 22:
        fail(f"{path}: truncated ICO header")
    reserved, kind, count = struct.unpack_from("<HHH", data, 0)
    if (reserved, kind, count) != (0, 1, 1):
        fail(f"{path}: expected an ICO with exactly one image")
    width, height, colors, entry_reserved, _planes, _bits, length, offset = struct.unpack_from(
        "<BBBBHHII", data, 6
    )
    if (width, height, colors, entry_reserved) != (0, 0, 0, 0):
        fail(f"{path}: expected a single 256x256 entry")
    if offset != 22:
        fail(f"{path}: expected PNG data at offset 22")
    if length < len(PNG_SIGNATURE) + 25 + len(PNG_IEND) or offset + length > len(data):
        fail(f"{path}: PNG data is out of bounds")
    png = data[offset:offset + length]
    if not png.startswith(PNG_SIGNATURE):
        fail(f"{path}: entry is not PNG data")
    ihdr_length, ihdr_type, png_width, png_height = struct.unpack_from(">I4sII", png, 8)
    if ihdr_length != 13 or ihdr_type != b"IHDR":
        fail(f"{path}: PNG has no valid IHDR chunk")
    if (png_width, png_height) != (256, 256):
        fail(f"{path}: PNG must be 256x256 (found {png_width}x{png_height})")
    if not png.endswith(PNG_IEND):
        fail(f"{path}: PNG does not end with IEND")
    return png


def make_icns(png):
    # 'ic08' = 256x256 PNG; PNG bytes are embedded unchanged.
    record = b"ic08" + struct.pack(">I", 8 + len(png)) + png
    return b"icns" + struct.pack(">I", 8 + len(record)) + record


def load_info_plist(path):
    raw = regular_file(path).read_bytes()
    try:
        info = plistlib.loads(raw)
    except Exception as exc:  # noqa: BLE001 - report any parse error
        fail(f"{path} is invalid: {exc}")
    if not isinstance(info, dict):
        fail(f"{path} must contain a dictionary")
    expected = {
        "CFBundleExecutable": EXECUTABLE,
        "CFBundleIconFile": ICON_NAME,
        "CFBundleDevelopmentRegion": "ja",
        "CFBundlePackageType": "APPL",
    }
    for key, value in expected.items():
        if info.get(key) != value:
            fail(f"{path}: {key} must be {value!r}")
    return raw


def collect_licenses():
    directory = ROOT / "licenses"
    if directory.is_symlink() or not directory.is_dir():
        fail("licenses directory not found")
    notices = []
    for path in sorted(directory.glob("*.txt")):
        notices.append((path.name, regular_file(path).read_bytes()))
    if not notices:
        fail("licenses/*.txt not found")
    return notices


def prepare_out(value):
    out = Path(os.path.abspath(value))
    if os.path.islink(out):
        fail(f"{out} must not be a symlink")
    if os.path.lexists(out) and not out.is_dir():
        fail(f"{out} exists and is not a directory")
    out.mkdir(parents=True, exist_ok=True)
    return out


def write_file(path, data, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "xb") as handle:
        handle.write(data)
    os.chmod(path, mode)


def assemble(app, binary_data, fixed):
    for rel, data in fixed.items():
        write_file(app / rel, data, 0o644)
    write_file(app / EXEC_REL, binary_data, 0o755)


def scan_bundle(app):
    """Return {relative posix path: bytes, or None for directories}."""
    entries = {}
    for dirpath, dirnames, filenames in os.walk(app):
        base = Path(dirpath)
        for name in dirnames + filenames:
            path = base / name
            rel = path.relative_to(app).as_posix()
            mode = os.lstat(path).st_mode
            if stat.S_ISLNK(mode):
                fail(f"symlink in bundle: {rel}")
            if stat.S_ISDIR(mode):
                entries[rel] = None
            elif stat.S_ISREG(mode):
                entries[rel] = path.read_bytes()
            else:
                fail(f"unsupported file type in bundle: {rel}")
    return entries


def check_code_resources(entries):
    """Check files2 hash2 of every Resources file against the bundle bytes."""
    try:
        resources = plistlib.loads(entries[SIGNATURE_REL])
    except Exception as exc:
        fail(f"{SIGNATURE_REL} is not a valid property list: {exc}")
    files2 = resources.get("files2") if isinstance(resources, dict) else None
    if not isinstance(files2, dict):
        fail(f"{SIGNATURE_REL} has no files2 dictionary")
    count = 0
    for rel, data in sorted(entries.items()):
        if data is None or not rel.startswith("Contents/Resources/"):
            continue
        key = rel[len("Contents/"):]
        entry = files2.get(key)
        digest = entry.get("hash2") if isinstance(entry, dict) else None
        if not isinstance(digest, bytes):
            fail(f"{SIGNATURE_REL}: no files2 hash2 for {key}")
        if digest != hashlib.sha256(data).digest():
            fail(f"{SIGNATURE_REL}: files2 hash2 mismatch for {key}")
        count += 1
    return count


def check_bundle(app, entries, fixed):
    expected_files = set(fixed) | {EXEC_REL, SIGNATURE_REL}
    expected_dirs = set()
    for rel in expected_files:
        parts = rel.split("/")[:-1]
        for index in range(1, len(parts) + 1):
            expected_dirs.add("/".join(parts[:index]))
    files = {rel for rel, data in entries.items() if data is not None}
    dirs = {rel for rel, data in entries.items() if data is None}
    if files != expected_files or dirs != expected_dirs:
        wanted = expected_files | expected_dirs
        missing = sorted(wanted - set(entries))
        extra = sorted(set(entries) - wanted)
        fail(f"unexpected bundle layout (missing: {missing}, extra: {extra})")
    for rel, data in fixed.items():
        if entries[rel] != data:
            fail(f"{rel} changed during signing")
    special = None
    if not IS_DARWIN:
        special = {
            1: ("Contents/Info.plist", entries["Contents/Info.plist"]),
            3: (SIGNATURE_REL, entries[SIGNATURE_REL]),
        }
    archs = inspect_universal(entries[EXEC_REL], EXEC_REL, special)
    unsigned = sorted(name for name, signed in archs.items() if not signed)
    if unsigned:
        fail(f"{EXEC_REL}: no code signature in slices {unsigned}")
    if not entries[SIGNATURE_REL]:
        fail(f"{SIGNATURE_REL} is empty")
    if os.name == "posix" and os.stat(app / EXEC_REL).st_mode & 0o111 != 0o111:
        fail(f"{EXEC_REL} is not executable")
    if not IS_DARWIN:
        count = check_code_resources(entries)
        print(
            f"ad hoc signature integrity OK ({', '.join(sorted(archs))}): code pages, "
            f"Info.plist, CodeResources and {count} resource hashes match "
            "(local packaging check, not Apple codesign verification)"
        )


def sign_bundle(app, rcodesign):
    if IS_DARWIN:
        codesign = shutil.which("codesign")
        if not codesign:
            fail("codesign not found (Xcode Command Line Tools)")
        run([codesign, "--force", "--sign", "-", "--timestamp=none", str(app)])
        verify_codesign(codesign, app)
        return codesign
    run([str(rcodesign), "-C", "/dev/null", "sign", str(app)])
    return None


def verify_codesign(codesign, app):
    run([codesign, "--verify", "--strict", "--verbose=2", str(app)])


def smoke_test(binary):
    node = shutil.which("node")
    if not node:
        fail("Node.js is required for the smoke test")
    smoke = regular_file(ROOT / "tests" / "smoke.cjs")
    run([node, str(smoke), str(binary)], cwd=str(ROOT))


def zip_mode(rel, is_dir):
    if is_dir:
        return 0o040755
    if rel == EXEC_REL:
        return 0o100755
    return 0o100644


def zip_members(entries):
    members = [(APP_NAME + "/", "", None)]
    for rel in sorted(entries):
        data = entries[rel]
        suffix = "/" if data is None else ""
        members.append((APP_NAME + "/" + rel + suffix, rel, data))
    return members


def build_zip(entries, zip_path):
    stamp = time.localtime()[:6]
    with zipfile.ZipFile(zip_path, "x") as archive:
        for name, rel, data in zip_members(entries):
            info = zipfile.ZipInfo(name, date_time=stamp)
            info.create_system = 3
            info.external_attr = zip_mode(rel, data is None) << 16
            if data is None:
                info.external_attr |= 0x10
                info.compress_type = zipfile.ZIP_STORED
                archive.writestr(info, b"")
            else:
                info.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(info, data)


def validate_zip(zip_path, entries):
    expected = {name: (rel, data) for name, rel, data in zip_members(entries)}
    with zipfile.ZipFile(zip_path) as archive:
        bad = archive.testzip()
        if bad is not None:
            fail(f"zip checksum error in {bad}")
        infos = archive.infolist()
        names = [info.filename for info in infos]
        if len(names) != len(set(names)):
            fail("zip contains duplicate members")
        if set(names) != set(expected):
            missing = sorted(set(expected) - set(names))
            extra = sorted(set(names) - set(expected))
            fail(f"zip members differ (missing: {missing}, extra: {extra})")
        for info in infos:
            name = info.filename
            if "\\" in name or name.startswith("/") or ".." in name.split("/"):
                fail(f"unsafe zip member name: {name}")
            if info.create_system != 3:
                fail(f"{name}: zip member is not marked as Unix")
            rel, data = expected[name]
            is_dir = data is None
            if info.is_dir() != is_dir:
                fail(f"{name}: wrong zip member type")
            mode = (info.external_attr >> 16) & 0xFFFF
            if mode != zip_mode(rel, is_dir):
                fail(f"{name}: unexpected mode {oct(mode)}")
            if not is_dir and archive.read(info) != data:
                fail(f"{name}: zip content differs from the bundle")
    if SIGNATURE_REL not in entries or not entries[SIGNATURE_REL]:
        fail(f"zip is missing {SIGNATURE_REL}")


def choose_destination(out):
    def free(directory):
        return not any(os.path.lexists(directory / name) for name in (APP_NAME, ZIP_NAME))

    if free(out):
        return out
    number = 1
    while True:
        candidate = out / f"build-{number}"
        try:
            candidate.mkdir()
        except FileExistsError:
            number += 1
            continue
        print(f"note: existing outputs in {out} are kept; writing to {candidate}")
        return candidate


def publish(stage_app, stage_zip, dest):
    app_dest = dest / APP_NAME
    zip_dest = dest / ZIP_NAME
    for path in (app_dest, zip_dest):
        if os.path.lexists(path):
            fail(f"refusing to overwrite {path}")
    shutil.copytree(str(stage_app), str(app_dest), symlinks=True)
    with open(stage_zip, "rb") as source, open(zip_dest, "xb") as target:
        shutil.copyfileobj(source, target)
    if sha256(zip_dest) != sha256(stage_zip):
        fail(f"{zip_dest} differs from the validated zip")
    return app_dest, zip_dest


def package(args):
    binary = Path(args.binary)
    if not binary.is_file():
        fail(f"{binary} does not exist or is not a file")
    binary_data = binary.read_bytes()
    archs = inspect_universal(binary_data, str(binary))
    print(f"binary: universal Mach-O ({', '.join(sorted(archs))})")

    rcodesign = None
    if IS_DARWIN:
        if args.rcodesign:
            fail("--rcodesign is not used on macOS (codesign is used)")
    else:
        if not args.rcodesign:
            fail("--rcodesign PATH is required when not running on macOS")
        rcodesign = Path(os.path.abspath(args.rcodesign))
        if not rcodesign.is_file():
            fail(f"{rcodesign} is not an existing rcodesign executable")

    fixed = {
        "Contents/Info.plist": load_info_plist(ROOT / "packaging" / "Info.plist"),
        "Contents/PkgInfo": b"APPL????",
        "Contents/Resources/THIRD_PARTY.md": regular_file(ROOT / "THIRD_PARTY.md").read_bytes(),
        "Contents/Resources/" + ICON_NAME: make_icns(
            extract_icon_png(ROOT / "packaging" / "PRISM-D.ico")
        ),
    }
    for name, data in collect_licenses():
        fixed["Contents/Resources/licenses/" + name] = data

    out = prepare_out(args.out)

    with tempfile.TemporaryDirectory(prefix="prism-d-bundle-") as tmp:
        stage = Path(tmp)
        app = stage / APP_NAME
        assemble(app, binary_data, fixed)
        codesign = sign_bundle(app, rcodesign)
        entries = scan_bundle(app)
        check_bundle(app, entries, fixed)
        if IS_DARWIN:
            smoke_test(app / EXEC_REL)
            verify_codesign(codesign, app)
            if scan_bundle(app) != entries:
                fail("bundle changed during the smoke test")

        stage_zip = stage / ZIP_NAME
        build_zip(entries, stage_zip)
        validate_zip(stage_zip, entries)

        dest = choose_destination(out)
        app_dest, zip_dest = publish(app, stage_zip, dest)
        if scan_bundle(app_dest) != entries:
            fail(f"{app_dest} differs from the validated bundle")
        if IS_DARWIN:
            verify_codesign(codesign, app_dest)

    print(f"Built {app_dest}")
    print(f"Built {zip_dest}")
    print(f"SHA-256 {sha256(zip_dest)}  {zip_dest.name}")


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Assemble, ad hoc sign and zip PRISM-D.app from a universal binary."
    )
    parser.add_argument("--binary", required=True, help="universal (arm64 + x86_64) Mach-O")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--rcodesign", help="rcodesign executable (required off macOS)")
    args = parser.parse_args(argv)
    try:
        package(args)
    except PackagingError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
