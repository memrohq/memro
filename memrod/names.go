// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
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

// branchMetadata mirrors the hook's compact status tags. Paths only are
// included, capped so a busy branch cannot make the board status unbounded.
func branchMetadata(cwd string) (string, []string) {
	branch := git(cwd, "rev-parse", "--abbrev-ref", "HEAD")
	if branch == "" || branch == "HEAD" {
		return "", nil
	}
	top := git(cwd, "rev-parse", "--show-toplevel")
	if top == "" {
		return branch, nil
	}
	base := git(cwd, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
	if base == "" {
		for _, candidate := range []string{"origin/main", "main", "origin/master", "master"} {
			if git(cwd, "rev-parse", "--verify", candidate) != "" {
				base = candidate
				break
			}
		}
	}
	paths := map[string]bool{}
	if base != "" {
		for _, name := range strings.Split(git(cwd, "diff", "--name-only", "-z", base+"...HEAD"), "\x00") {
			if name != "" {
				paths[name] = true
			}
		}
	}
	for _, entry := range strings.Split(git(cwd, "status", "--porcelain", "-z", "--untracked-files=all"), "\x00") {
		if len(entry) > 3 {
			name := entry[3:]
			if i := strings.Index(name, " -> "); i >= 0 {
				name = name[i+4:]
			}
			paths[name] = true
		}
	}
	files := make([]string, 0, len(paths))
	for name := range paths {
		resource, _ := locate(filepath.Join(top, name), cwd)
		files = append(files, resource)
	}
	sort.Strings(files)
	if len(files) > 60 {
		files = files[:60]
	}
	return branch, files
}

func statusTags(cwd string) []string {
	branch, files := branchMetadata(cwd)
	tags := []string{checkoutOf(cwd)}
	if branch != "" {
		tags = append(tags, "memro-branch:"+url.PathEscape(branch))
	}
	if len(files) > 0 {
		encoded := make([]string, 0, len(files))
		size := 0
		for _, file := range files {
			value := url.PathEscape(file)
			separator := 0
			if len(encoded) > 0 {
				separator = 1
			}
			if len(encoded) >= 40 || size+len(value)+separator > 1400 {
				break
			}
			encoded = append(encoded, value)
			size += len(value) + separator
		}
		if len(encoded) > 0 {
			tags = append(tags, "memro-files:"+strings.Join(encoded, ","))
		}
	}
	return tags
}

var spaces = regexp.MustCompile(`\s+`)
var (
	secretToken    = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b`)
	bearerToken    = regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}`)
	keyValueSecret = regexp.MustCompile(`(?i)\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+`)
)

func redactTask(text string) string {
	text = secretToken.ReplaceAllString(text, "[redacted]")
	text = bearerToken.ReplaceAllString(text, `${1}[redacted]`)
	return keyValueSecret.ReplaceAllString(text, `${1}=[redacted]`)
}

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
			return clip(redactTask(t), 80)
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

// describe says in one line what an agent is doing: the tool and its target.
func describe(tool string, input map[string]any) string {
	return clip(askText(tool, input), 120)
}

// Terminal escapes (CSI and OSC sequences) and other control characters.
var controls = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|[\x00-\x1f\x7f-\x9f]`)

// askText is what a permission prompt shows: the whole target, never clipped,
// because yes approves all of it, and with escapes removed so it reads as it runs.
func askText(tool string, input map[string]any) string {
	what := ""
	for _, k := range []string{"command", "file_path", "path", "url", "pattern"} {
		if v, ok := input[k]; ok && v != nil && fmt.Sprint(v) != "" {
			what = fmt.Sprint(v)
			break
		}
	}
	s := tool
	if what != "" {
		s += " " + strings.TrimSpace(spaces.ReplaceAllString(controls.ReplaceAllString(what, " "), " "))
	}
	return s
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
