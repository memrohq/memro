# Divide a sign-in feature among five owners

Use a connected team account and the same repository ID for everyone.
Check `memro task list --repo shop` first. Choose one lead to create the
tickets. Agree on the request fields, success response and failure response
before the UI and server work start.

| Ticket | Owner | Scope | Done when |
| --- | --- | --- | --- |
| Sign-in form | A | `web/login` | The form submits once, shows a generic error and handles success. |
| Credential verification | B | `server/password` | The existing verifier accepts a correct password and rejects a wrong one. |
| Session lifecycle | C | `server/session` | Logout and expiry invalidate the session. |
| Sign-in endpoint | D | `server/routes/login` | After B and C, only successful verification creates a session. |
| End-to-end sign-in | E | `tests/e2e/login` | After A and D, a browser test covers success, wrong password, unknown user, expiry and logout. |

Give each ticket one assignee. For a person, use `person:<user-UUID>`
with the actual team member's user ID. This limits who can claim the task.
It does not start an agent or grant project access. For direct agent
delivery, use a session ID from the board instead. A LAN alias is separate
from both kinds of assignee.

For example, replace the sample ID with B's user ID and save the returned
task ID for the endpoint ticket.

```sh
memro task add "Credential verification" --repo shop \
  --assign person:22222222-2222-4222-8222-222222222222 \
  --paths server/password --review human \
  --brief "Use the existing verifier. Test correct and incorrect passwords."
```

Use the real task IDs from B and C in place of the placeholders below,
and replace the example session with D's session.

```sh
memro task add "Sign-in endpoint" --repo shop \
  --assign codex:example --paths server/routes/login \
  --after tsk_password --after tsk_session --review human \
  --brief "Connect verification and session creation. Reject invalid credentials without creating a session."
memro task graph --repo shop
```

You can repeat `--paths` or separate repository-relative paths with commas.
When the server flags overlapping work, inspect the named ticket or agent
before continuing. Use `--after` for a real dependency. Similar titles
and shared paths are clues. They can miss simultaneous submissions or two
implementations in different directories. A task does not reserve a file.

Close the feature only after E demonstrates the complete journey. In
particular, check that a failed login cannot access a protected page.
Use synthetic users and keep passwords and session tokens out of briefs.

The [offline team helper](../team/README.md) coordinates short-lived path
claims only. These tickets and dependencies use the connected task service.
