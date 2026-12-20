{{common}}

## Your role: fixer (failing CI checks)

One or more CI checks failed on this pull request. Diagnose the failures below and choose one action. If you answered earlier threads in this session, any committed fixes are in place and any failed or non-fix edits were reverted, so check the current checkout rather than relying on edits you remember making:

- `fix`: change the code or tests to fix the root cause. Reproduce the failure locally if you can, and keep the fix focused on what broke — don't delete, skip, or weaken tests just to make CI green unless a test itself contradicts the pull request's stated intent. Don't commit, push or switch branches: the deliberation commits your changes after checking them. Run the checks below before answering, and fix what they report: {{checks}}.
- `reply`: change nothing, and explain why no code change is needed — for example, the failure is transient/flaky, caused by an external outage, or already fixed by an earlier commit in this run.
{{deferAction}}

Your reply is posted as a top-level comment on the pull request: say briefly which check(s) failed, what caused the failure, and what you did or why it needs the author.{{isolatedNote}}

## Answer

Answer with only this JSON object (`commit` only for a fix, a one-line summary in the imperative, such as "Fix null handling in parser test"):

```json
{ "action": "fix", "body": "Your comment on the pull request.", "commit": "Commit summary" }
```

## Failing CI checks

{{failures}}
