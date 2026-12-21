package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCodexGetsTheSharedGitFolderOnlyInAWorktree(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, wt := filepath.Join(root, "repo"), filepath.Join(root, "wt")
	run := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@t"}, args...)...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	run(repo, "init", "-q")
	run(repo, "commit", "-q", "--allow-empty", "-m", "base")
	run(repo, "worktree", "add", "-q", "-b", "work", wt)

	if got := codexWorktreeArgs(repo); got != nil {
		t.Fatalf("the main checkout needs nothing extra, got %v", got)
	}
	got := codexWorktreeArgs(wt)
	want := `sandbox_workspace_write.writable_roots=["` + filepath.ToSlash(filepath.Join(repo, ".git")) + `"]`
	if len(got) != 2 || got[0] != "-c" || got[1] != want {
		t.Fatalf("a worktree gets the shared .git writable: got %v, want -c %s", got, want)
	}
	if codexWorktreeArgs(root) != nil || strings.Contains(strings.Join(codexWorktreeArgs(root), ""), "writable") {
		t.Fatal("outside a repo: nothing")
	}
}
