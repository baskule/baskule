# Embedded agent tools

SpaceCell runs the Pi agent for each space. Pi's shell and file tools use the
space computer. The first tool call starts the computer on demand. A plain
chat can answer while the computer is stopped.

Baskule loads its T3 MCP extension into Pi. The extension gives each session
its own T3 MCP credentials and exposes tools such as the shared browser and
delegation. Calls appear as individual tool items in the conversation.

Build the runtime and run the fake-model component loop to check a plain
turn, a shell command, interruption, and a follow-up after a workerd restart.

```sh
scripts/worktree runtime
scripts/check agent
```

The shell check requires the local computer images. See the
[development workflow](development-workflow.md).
