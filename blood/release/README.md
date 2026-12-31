# Experimental Blood release

The CLI trusts the tag and four SHA256 values reviewed in `cli/src/blood-release.json`. Never install the fault build.

1. Add `blood/release/CANDIDATE` containing the proposed tag on a PR. The Blood workflow stages only the production binary tested in each of the four jobs. The bundle contains those files and SHA256SUMS.
2. Download the bundle from that run, review the source and all four job outcomes, pin the run ID, tag and hashes in the CLI, and remove the candidate marker in the same PR. Run `node blood/release/verify.mjs cli/src/blood-release.json BUNDLE_DIRECTORY`.
3. After review and merge, only the repository owner can approve publication by manually running **Publish approved Blood artifacts** from main and typing the reviewed tag. Configure the `blood-release` GitHub environment for any additional reviewer gate. The workflow fetches the pinned run's bundle, verifies its file list, contents and checksum file, and attaches those exact files to a prerelease. It never rebuilds. If the bundle expires, start a new candidate review.

Before publication a fresh installation cannot download the candidate. `memro local on` remains available.
