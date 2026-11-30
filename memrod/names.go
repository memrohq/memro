package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

func git(dir string, args ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// locate names a file as the hooks do: <origin repo name>/<path in repo>, the
// same in every clone and worktree, and its checkout as <top folder>@<host>.
// Outside git, the absolute path.
func locate(file, cwd string) (resource, checkout string) {
	abs := file
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(cwd, file)
	}
	dir := filepath.Dir(abs)
	for {
		if _, err := os.Stat(dir); err == nil || filepath.Dir(dir) == dir {
			break
		}
		dir = filepath.Dir(dir)
	}
	host, _ := os.Hostname()
	top := git(dir, "rev-parse", "--show-toplevel")
	checkout = filepath.ToSlash(cmp(top, dir)) + "@" + host
	if top == "" {
		return filepath.ToSlash(abs), checkout
	}
	// Without a remote, the main checkout's folder: a worktree's own folder is named after its task.
	repo := filepath.Base(top)
	if common := git(top, "rev-parse", "--path-format=absolute", "--git-common-dir"); common != "" {
		repo = filepath.Base(filepath.Dir(common))
	}
	if remote := git(top, "remote", "get-url", "origin"); remote != "" {
		parts := regexp.MustCompile(`[/:]`).Split(strings.TrimSuffix(remote, ".git"), -1)
		repo = cmp(parts[len(parts)-1], repo)
	}
	rel, _ := filepath.Rel(dir, abs)
	return repo + "/" + git(dir, "rev-parse", "--show-prefix") + filepath.ToSlash(rel), checkout
}

// repoOf is the repo a folder belongs to, as lease names start with it, or the folder outside git.
func repoOf(cwd string) string {
	resource, _ := locate("_", cwd)
	if folder := filepath.ToSlash(cwd); strings.HasPrefix(resource, folder) {
		return folder
	}
	return strings.SplitN(resource, "/", 2)[0]
}

func checkoutOf(cwd string) string {
	_, checkout := locate("_", cwd)
	return checkout
}

var spaces = regexp.MustCompile(`\s+`)

func clip(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + "…"
}

// taskOf is a task's label: its first non-blank line, at most 80 characters.
func taskOf(prompt string) string {
	for _, line := range strings.Split(prompt, "\n") {
		if t := strings.TrimSpace(spaces.ReplaceAllString(line, " ")); t != "" {
			return clip(t, 80)
		}
	}
	return ""
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

// slugOf names a worktree after its task's first words, plus a short id.
func slugOf(task string) string {
	s := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(taskOf(task)), "-"), "-")
	s = strings.TrimRight(s[:min(len(s), 32)], "-")
	b := make([]byte, 2)
	_, _ = rand.Read(b)
	return cmp(s, "task") + "-" + hex.EncodeToString(b)
}

// describe says in one line what an agent asks to do: the tool and its target.
func describe(tool string, input map[string]any) string {
	what := ""
	for _, k := range []string{"command", "file_path", "path", "url", "pattern"} {
		if v, ok := input[k]; ok && v != nil && fmt.Sprint(v) != "" {
			what = fmt.Sprint(v)
			break
		}
	}
	s := tool
	if what != "" {
		s += " " + spaces.ReplaceAllString(what, " ")
	}
	return clip(s, 120)
}

type answer struct {
	allow   bool
	message string // for the agent, when denied
}

var (
	yes = regexp.MustCompile(`(?i)^(y|yes|ok|okay|allow|approve|approved|go|go ahead|sure|yep)\b[.!]?$`)
	no  = regexp.MustCompile(`(?i)^(n|no|deny|denied|stop|nope|don'?t)\b[.!]?$`)
)

// parseAnswer reads a reply to a prompt: yes allows, no denies, and anything
// else denies and goes to the agent as the user's instruction.
func parseAnswer(text string) answer {
	t := strings.TrimSpace(text)
	switch {
	case yes.MatchString(t):
		return answer{allow: true}
	case no.MatchString(t):
		return answer{message: "The user denied this."}
	default:
		return answer{message: "The user denied this and said: " + t}
	}
}
