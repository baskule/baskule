# Local Git

Baskule retains generic Git operations for the desktop/server payload: clone a Git URL or local path,
commit, push, pull, branches, worktrees, and local diff review. Git uses the credentials configured
on the machine running the server. These inherited controls are outside the hosted chat UI.

Forge account integrations, repository publishing, pull request APIs, checkout, review guides and
review screens are removed. Ordinary repository and commit URLs follow the browser link settings.
Existing chats retain their saved PR context and searchable metadata.

A turn's changed files and diff show the turn's own work. Files brought in by a pull, merge or
rebase are excluded unless the turn edited, committed or resolved a conflict in them. The branch
comparison includes all changes against its base. Restore still restores the complete saved workspace.

The local Diff pane's **Commits** source lists the newest 100 commits in the branch comparison.
A merge commit shows its changes against its first parent.

## Show Git actions

Web and desktop hide **Git actions** by default, even after an update if you have no saved preference. To show the row, turn on **Git actions** in the thread details card's right-click menu or in **Settings → Appearance → Thread details**.

Select **Cancel** during **Push** or **Commit & push** to stop the action. This keeps any completed commits and won't undo a push the remote already accepted.

## Troubleshooting

- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so Baskule clears `GIT_ASKPASS` for them. If a helper that never opens a dialog or waits for input supplies your credentials, set `T3CODE_GIT_PRESERVE_ASKPASS=1` in the server's environment.
