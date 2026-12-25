// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package email

import (
	"bytes"
	"fmt"
	"html/template"
	"strings"
)

const tagline = "Memro · Long-term memory and coordination for coding agents"

// page is what the shared layout shows. Each email fills its own fields; the
// "body" template of that email decides which ones appear.
type page struct {
	Preheader string // inbox preview text, hidden in the message
	Kicker    string // small mono label above the title
	Title     string // the title, ending in TitleEm set in serif italic like the site's headings
	TitleEm   string
	To        string
	AppURL    string // empty when the app isn't served over https
	LogoURL   string // empty when the app isn't served over https (images wouldn't load)
	Reason    string // footer: why this address got the email

	Code   string // sign-in
	Org    string // invite
	Role   string
	Link   string // invite, notice: the button's target
	Button string // its label
	Text   string // notice
}

// The layout follows what email clients support: tables for layout, inline
// styles, no SVG or script. It matches memro.co: off-white page, Geist with an
// Instrument Serif italic in the title, a mono label, the brand gradient. The
// web fonts load where the client allows (Apple Mail, iOS); elsewhere the
// stacks fall back to system sans, Georgia italic and Menlo. Colors hold up
// when Gmail and Outlook invert them, and Apple Mail uses the dark block,
// which takes the site's dark theme.
const layout = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>{{.Title}}{{.TitleEm}}</title>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&family=Instrument+Serif:ital@1&display=swap" rel="stylesheet">
<style>
  @media (prefers-color-scheme: dark) {
    .bg { background: #06070a !important; }
    .card { background: #0d0f14 !important; border-color: #1d2027 !important; }
    .ink { color: #eef0f4 !important; }
    .muted { color: #a3a9b7 !important; }
    .faint { color: #6b7180 !important; }
    .accent { color: #9aaaf3 !important; }
    .codebox { background: #0a0c11 !important; border-color: #23262e !important; }
    .rule { border-color: #1d2027 !important; }
  }
  @media (max-width: 600px) {
    .pad { padding: 34px 24px 30px !important; }
    .title { font-size: 26px !important; }
    .code { font-size: 32px !important; letter-spacing: 8px !important; }
  }
</style>
</head>
<body class="bg" style="margin:0;padding:0;background:#fbfbfa;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">{{.Preheader}}&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;</div>
<table role="presentation" class="bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fbfbfa;">
  <tr><td align="center" style="padding:44px 16px 52px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:540px;">
      <tr><td style="padding:0 4px 24px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          {{if .LogoURL}}<td style="padding-right:10px;vertical-align:middle;"><img src="{{.LogoURL}}" width="28" height="28" alt="" style="display:block;border:0;"></td>{{end}}
          <td class="ink" style="vertical-align:middle;font-family:'Geist',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:19px;font-weight:600;letter-spacing:-0.6px;color:#0b0d12;">memro</td>
        </tr></table>
      </td></tr>
      <tr><td class="card" style="background:#ffffff;border:1px solid #e8e9ec;border-radius:20px;overflow:hidden;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td height="3" style="height:3px;line-height:3px;font-size:0;background-color:#6a6ee0;background-image:linear-gradient(90deg,#7ab2ae 0%,#7b94ec 45%,#5746d5 100%);">&nbsp;</td></tr>
          <tr><td class="pad" style="padding:42px 44px 36px;">
            <p class="accent" style="margin:0 0 14px;font-family:'Geist Mono','SF Mono',SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1;letter-spacing:1.6px;text-transform:uppercase;color:#5746d5;">{{.Kicker}}</p>
            <h1 class="ink title" style="margin:0 0 14px;font-family:'Geist',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:30px;line-height:1.12;font-weight:500;letter-spacing:-0.9px;color:#0b0d12;">{{.Title}}{{if .TitleEm}}<em class="accent" style="font-family:'Instrument Serif',Georgia,'Times New Roman',serif;font-style:italic;font-weight:400;letter-spacing:-0.3px;color:#5746d5;">{{.TitleEm}}</em>{{end}}</h1>
            {{template "body" .}}
          </td></tr>
        </table>
      </td></tr>
      <tr><td style="padding:24px 4px 0;">
        <p class="faint" style="margin:0;font-family:'Geist',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:1.7;color:#868c99;">` + tagline + ` &middot; <a href="https://memro.co" style="color:#868c99;text-decoration:underline;">memro.co</a>{{if .AppURL}} &middot; <a href="{{.AppURL}}" style="color:#868c99;text-decoration:underline;">Open Memro</a>{{end}}<br>{{.Reason}}</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`

// Shared pieces of the bodies.
const (
	sans   = `font-family:'Geist',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;`
	lead   = `class="muted" style="margin:0 0 28px;` + sans + `font-size:15.5px;line-height:1.6;color:#4b5160;"`
	strong = `class="ink" style="font-weight:600;color:#0b0d12;"`
	small  = `class="faint" style="margin:24px 0 0;` + sans + `font-size:13px;line-height:1.6;color:#868c99;"`
	button = `{{define "button"}}<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-radius:999px;background-color:#5746d5;background-image:linear-gradient(135deg,#7b94ec 0%,#6a6ee0 50%,#5746d5 100%);">` +
		`<a href="{{.Link}}" style="display:inline-block;padding:13px 24px;` + sans + `font-size:15px;font-weight:500;letter-spacing:-0.1px;color:#ffffff;text-decoration:none;border-radius:999px;">{{.Button}}</a></td></tr></table>{{end}}`
)

func pageTemplate(name, body string) *template.Template {
	return template.Must(template.Must(template.New(name).Parse(layout)).Parse(`{{define "body"}}` + body + `{{end}}`))
}

func render(t *template.Template, p page) (string, error) {
	var buf bytes.Buffer
	if err := t.Execute(&buf, p); err != nil {
		return "", fmt.Errorf("render %s email: %w", t.Name(), err)
	}
	return buf.String(), nil
}

// signInEmail is the content of a sign-in code email.
type signInEmail struct {
	Code    string
	To      string
	LogoURL string // empty when the app isn't served over https (images wouldn't load)
	AppURL  string
}

func (e signInEmail) Subject() string { return "Your Memro sign-in code: " + e.Code }

func (e signInEmail) Text() string {
	return strings.Join([]string{
		"Sign in to Memro",
		"",
		"Enter this code on the sign-in page to continue as " + e.To + ":",
		"",
		"    " + e.Code,
		"",
		"It expires in 15 minutes and works once.",
		"",
		"Didn't try to sign in? You can ignore this email. Someone may have typed your",
		"address by mistake; nobody can sign in without this code. Memro will never",
		"ask you to share it.",
		"",
		"--",
		tagline,
		"Sent to " + e.To + " because a sign-in was requested for this address.",
	}, "\r\n")
}

var signInHTML = pageTemplate("sign-in", `
<p `+lead+`>Enter this code on the sign-in page to continue as <strong `+strong+`>{{.To}}</strong>.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
  <tr><td class="codebox" align="center" style="background:#f4f5f7;border:1px solid #e8e9ec;border-radius:14px;padding:26px 12px 24px;">
    <div class="faint" style="font-family:'Geist Mono','SF Mono',SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1;letter-spacing:1.6px;text-transform:uppercase;color:#868c99;margin:0 0 14px;">Sign-in code</div>
    <div class="ink code" style="font-family:'Geist Mono','SF Mono',SFMono-Regular,Menlo,Consolas,'Courier New',monospace;font-size:40px;line-height:1;font-weight:500;letter-spacing:12px;color:#0b0d12;padding-left:12px;">{{.Code}}</div>
  </td></tr>
</table>
<p class="faint" style="margin:14px 0 0;text-align:center;`+sans+`font-size:13px;line-height:1.5;color:#868c99;">Expires in 15 minutes &middot; works once</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:28px;"><tr><td class="rule" style="border-top:1px solid #eeeff1;font-size:0;line-height:0;">&nbsp;</td></tr></table>
<p class="muted" style="margin:20px 0 0;`+sans+`font-size:13.5px;line-height:1.6;color:#4b5160;"><strong `+strong+`>Didn't try to sign in?</strong> You can ignore this email. Someone may have typed your address by mistake; nobody can sign in without this code. Memro will never ask you to share it.</p>`)

func (e signInEmail) HTML() (string, error) {
	return render(signInHTML, page{
		Preheader: "Your code is " + e.Code + ". It expires in 15 minutes and works once.",
		Kicker:    "Sign in", Title: "Sign in to ", TitleEm: "Memro.",
		To: e.To, AppURL: e.AppURL, LogoURL: e.LogoURL, Code: e.Code,
		Reason: "Sent to " + e.To + " because a sign-in was requested for this address.",
	})
}

var inviteHTML = template.Must(pageTemplate("invite", `
<p `+lead+`>You're invited to join <strong `+strong+`>{{.Org}}</strong> as <strong `+strong+`>{{.Role}}</strong>. Sign in as {{.To}} to accept, and your agents share the organisation's memory and rules.</p>
{{template "button" .}}
<p `+small+`>The link works once and expires in 7 days. Didn't expect this? You can ignore it.</p>`).Parse(button))

var noticeHTML = template.Must(pageTemplate("notice", `
<p `+lead+`>{{.Text}}</p>
{{template "button" .}}`).Parse(button))
