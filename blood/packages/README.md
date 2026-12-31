# Local package staging

Run `python3 blood/packages/build.py BUNDLE NEW_DIRECTORY` with the reviewed four-platform candidate bundle, Node and Python 3.10+. This runs the shared release verifier first. The output directory must be new. It contains a Homebrew formula, a portable winget singleton manifest, arm64 and amd64 Debian packages for local apt installation, and SHA256SUMS for the generated files.

The formula and manifest refer to the reviewed release URLs and are unusable until those files are published separately. The Debian packages contain the exact pinned Linux executables and license. The outer archive checksums differ from the executable checksums. The packages add only a standalone command. They never configure a coordinator or select a CLI engine.

Validate locally with `ruby -c memro-blood.rb`, `winget validate --manifest Memro.Blood.yaml` and `dpkg-deb --info PACKAGE` on their respective platforms. Compare each extracted usr/bin/memro-blood SHA-256 against cli/src/blood-release.json. No publishing, signing, repository updates or service installation are part of this build. Each publication requires separate owner approval.
