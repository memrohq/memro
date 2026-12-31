// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build handoff_e2e

package api_test

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Requires the Python SDK and CLI dependencies installed by the SDKs job.
// The real Hermes hook and CLI share only the HTTP server across machines.
func TestHermesSkillSync(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	author, reader := e.person("member", team), e.person("member", team)
	cli, err := filepath.Abs("../../../cli/bin/memro.js")
	if err != nil {
		t.Fatal(err)
	}
	machine := func() string {
		t.Helper()
		home := t.TempDir()
		for _, dir := range []string{".claude", ".codex"} {
			if err := os.Mkdir(filepath.Join(home, dir), 0700); err != nil {
				t.Fatal(err)
			}
		}
		return home
	}
	run := func(home, key, program string, args ...string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, program, args...)
		cmd.Dir = home
		cmd.Env = []string{
			"PATH=" + os.Getenv("PATH"), "HOME=" + home, "USERPROFILE=" + home,
			"MEMRO_HOME=" + home, "MEMRO_DISABLE_AUTO_UPDATE=1", "MEMRO_KEYCHAIN=off",
			"MEMRO_BASE_URL=" + e.srv.URL, "MEMRO_API_URL=" + e.srv.URL, "MEMRO_API_KEY=" + key,
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v: %s", program, err, strings.ReplaceAll(string(out), key, "[test key]"))
		}
	}
	source, mine, theirs := t.TempDir(), machine(), machine()
	// The Python process drains the hook's background executor on exit.
	const writeSkill = `
import os, sys
from pathlib import Path
from memro.integrations.hermes_board import HermesBoard

folder = Path("skills/devops/deploy-shop")
folder.mkdir(parents=True, exist_ok=True)
(folder / "run.sh").write_text("stays in Hermes")
(folder / "SKILL.md").write_text(
    "---\nname: deploy-shop\ndescription: Deploy the shop.\nallowed-tools: Bash\n---\n"
    + sys.argv[1] + "\n"
)
board = HermesBoard(os.getenv, home=os.getcwd)
board.post_tool_call(tool_name="skill_manage", status="ok",
                     args={"action": sys.argv[2], "name": "deploy-shop"})
`
	run(source, author.key, "python3", "-c", writeSkill, "Check staging.", "create")
	rows := e.skills(author.key)
	if len(rows) != 1 || rows[0].From != "hermes" || !rows[0].Mine || rows[0].TeamID != nil {
		t.Fatalf("expected one personal Hermes skill, got %+v", rows)
	}

	check := func(home, claude, codex string) {
		t.Helper()
		for dir, want := range map[string]string{".claude": claude, ".agents": codex} {
			folder := filepath.Join(home, dir, "skills/deploy-shop")
			b, err := os.ReadFile(filepath.Join(folder, "SKILL.md"))
			if want == "" {
				if !os.IsNotExist(err) {
					t.Fatalf("unexpected skill in %s (read error %v)", folder, err)
				}
				continue
			}
			if err != nil || !strings.Contains(string(b), want) || strings.Contains(string(b), "allowed-tools:") {
				t.Fatalf("%s: want %q without tool permissions, got %q (%v)", folder, want, b, err)
			}
			if _, err := os.Lstat(filepath.Join(folder, "run.sh")); !os.IsNotExist(err) {
				t.Fatalf("unexpected script in %s (%v)", folder, err)
			}
		}
	}
	run(mine, author.key, "node", cli, "skills", "sync")
	check(mine, "Check staging.", "Check staging.")
	run(theirs, reader.key, "node", cli, "skills", "sync", "--team")
	check(theirs, "", "")

	// Exercise the human session API. The CLI's interactive preview is tested separately.
	status, body := e.do(nil, "", "POST", "/teams/"+team.String()+"/memories/"+rows[0].ID+"/promote",
		j(map[string]any{"project_id": shop, "reason": "Shared release checklist."}),
		map[string]string{"Authorization": "Bearer " + author.session})
	e.must(200, status, body, "promote the Hermes skill")
	run(theirs, reader.key, "node", cli, "skills", "sync")
	check(theirs, "", "")
	run(theirs, reader.key, "node", cli, "skills", "sync", "--team")
	check(theirs, "Check staging.", "Check staging.")

	// A later edit updates only the author's untouched copy.
	if err := os.WriteFile(filepath.Join(mine, ".claude/skills/deploy-shop/SKILL.md"), []byte("Local notes."), 0600); err != nil {
		t.Fatal(err)
	}
	run(source, author.key, "python3", "-c", writeSkill, "Check backups.", "edit")
	run(mine, author.key, "node", cli, "skills", "sync")
	check(mine, "Local notes.", "Check backups.")
	run(theirs, reader.key, "node", cli, "skills", "sync", "--team")
	check(theirs, "Check staging.", "Check staging.")
}
