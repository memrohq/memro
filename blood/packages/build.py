# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Build local package files from the reviewed artifact bundle. No downloads."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[2]
PINS = ROOT / "cli/src/blood-release.json"


def archive(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name, data, mode in files:
            entry = tarfile.TarInfo(name)
            entry.size, entry.mode = len(data), mode
            tar.addfile(entry, io.BytesIO(data))
    return gzip.compress(buffer.getvalue(), mtime=0)


def deb(version, arch, payload):
    control = f"""Package: memro-blood
Version: {version}
Section: utils
Priority: optional
Architecture: {arch}
Maintainer: Memro <subal@memro.co>
Description: Experimental Memro offline coordinator
Homepage: https://memro.co
"""
    meta = archive([("./control", control.encode(), 0o644)])
    data = archive([("./usr/bin/memro-blood", payload, 0o755),
                    ("./usr/share/doc/memro-blood/copyright", (ROOT / "LICENSE").read_bytes(), 0o644)])
    # Debian binary package format 2.0. Fixed timestamps and root ownership.
    out = bytearray(b"!<arch>\n")
    for name, body in [("debian-binary", b"2.0\n"), ("control.tar.gz", meta), ("data.tar.gz", data)]:
        out.extend(f"{name:16}{0:<12}{0:<6}{0:<6}{'100644':8}{len(body):<10}\x60\n".encode())
        out.extend(body)
        if len(body) % 2:
            out.extend(b"\n")
    return bytes(out)


def build(bundle, dest):
    subprocess.run(["node", ROOT / "blood/release/verify.mjs", PINS, bundle], check=True)
    pins = json.loads(PINS.read_text())
    tag, hashes = pins["tag"], pins["sha256"]
    version = re.fullmatch(r"memro-blood-v(\d+\.\d+\.\d+)", tag)[1]
    base = f"https://github.com/memrohq/memro/releases/download/{tag}/"
    files = {}
    for name, digest in hashes.items():
        data = (bundle / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Changed after verification")
        files[name] = data
    formula = f'''class MemroBlood < Formula
  desc "Experimental Memro offline coordinator"
  homepage "https://memro.co"
  version "{version}"
  license "PolyForm-Noncommercial-1.0.0"

  on_macos do
    depends_on arch: :arm64
    url "{base}memro-blood-darwin-arm64", using: :nounzip
    sha256 "{hashes["memro-blood-darwin-arm64"]}"
  end

  on_linux do
    if Hardware::CPU.arm?
      url "{base}memro-blood-linux-arm64", using: :nounzip
      sha256 "{hashes["memro-blood-linux-arm64"]}"
    else
      url "{base}memro-blood-linux-x64", using: :nounzip
      sha256 "{hashes["memro-blood-linux-x64"]}"
    end
  end

  def install
    bin.install Dir["memro-blood-*"].fetch(0) => "memro-blood"
  end

  test do
    assert_match "memro-blood", shell_output("#{{bin}}/memro-blood --version")
  end
end
'''
    exe = "memro-blood-win32-x64.exe"
    manifest = f"""PackageIdentifier: Memro.Blood
PackageVersion: {version}
PackageLocale: en-US
Publisher: Memro
PackageName: Memro Blood
License: PolyForm-Noncommercial-1.0.0
LicenseUrl: https://polyformproject.org/licenses/noncommercial/1.0.0/
ShortDescription: Experimental Memro offline coordinator
InstallerType: portable
Installers:
  - Architecture: x64
    InstallerUrl: {base}{exe}
    InstallerSha256: {hashes[exe].upper()}
    Commands:
      - memro-blood
ManifestType: singleton
ManifestVersion: 1.6.0
"""
    dest.mkdir()
    (dest / "memro-blood.rb").write_text(formula)
    (dest / "Memro.Blood.yaml").write_text(manifest)
    for arch, key in [("arm64", "arm64"), ("amd64", "x64")]:
        package = deb(version, arch, files["memro-blood-linux-" + key])
        (dest / f"memro-blood_{version}_{arch}.deb").write_bytes(package)
    (dest / "SHA256SUMS").write_text("".join(
        f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in sorted(dest.iterdir())))


if __name__ == "__main__":
    build(Path(sys.argv[1]), Path(sys.argv[2]))
