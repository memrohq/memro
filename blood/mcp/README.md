# Experimental per-session MCP server

Set `MEMRO_BLOOD_MCP=1` for the installed local MCP command to opt in. Leave unset for Node. With a verified, compatible binary, a running Blood coordinator and a project, Node replaces itself before reading a request on platforms with process.execve. No Node parent remains resident. Lite, semantic search, cloud profiles, Windows, unavailable coordinators and missing or outdated binaries keep the Node transport. Native sessions do not replay failed writes on another transport.

The published v0.1.0 binary predates the updated tools. It will fail the schema probe and remain on Node until a compatible binary is pinned. CI pins its just-built candidate in a temporary fixture only. The standalone binary also accepts `--mcp` directly. In this draft, direct sessions without a project can save and recall global notes. An omitted project never requests all projects.

On macOS arm64 with Node 24, ps reported 49,376 KiB for Node and 2,320 KiB for the native process immediately after tools/list. These are single samples for the MCP session, excluding the shared coordinator. Run the test with MEMRO_BLOOD_TEST_BINARY set to the absolute path of the built coordinator.
