# Pi

Baskule runs [Pi](https://pi.dev) in each hosted space. The administrator chooses
the model in **Admin → Settings → Models**. Pi starts the space computer when
a shell or file tool needs it.

## Set up a local Pi instance

For a T3 environment that runs outside a Baskule SpaceCell, install Pi 0.84.3
or later on the machine that runs T3.

1. Install Pi with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`.
2. Run `pi` and use `/login`, or set the model provider's API key in Pi's environment.
3. In **Settings → Providers**, enable **Pi** and refresh. Set **Binary path** if
   `pi` is outside your `PATH`.

In **Launch arguments**, use `--provider` and `--model` together. T3 manages
the RPC mode and session path. Update an installer-managed Pi with `pi update`.

## Sessions and tools

- Pi discovers models and their supported thinking levels and service tiers.
- Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5 on Anthropic's Messages API also
  offer **Fast**. It costs more per token. **Standard** leaves the endpoint's default.
- Resume, rollback, and same-instance forks use Pi's session files. When you
  switch an existing conversation to Pi, T3 can replay its visible conversation
  through a [portable handoff](./portable-handoffs.md).
- T3's `delegate_task` creates child threads. Supported Pi extension dialogs
  appear in the composer.
- Local Pi can load user skills and trusted project skills. Type `$` in the composer
  to select one.

## Local permission modes

- **Supervised** asks before commands, edits, and extension tools.
- **Auto-accept edits** allows Pi's edit and write tools and asks for other
  changes.
- **Full access** allows all tool calls.

**Auto** uses the Supervised rules. Changing modes restarts Pi and resumes the
conversation. These controls govern Pi tool calls.

## Troubleshoot a local Pi instance

- If Pi skips project skills or extensions, start `pi` in that folder and use
  `/trust`. Start a new thread in that folder.
- When model discovery fails, T3 can offer **Pi default** so an interactive
  session can handle Pi's startup prompts.
- To see context use, enable **Context window** in **Settings → Appearance →
  Thread details**. Some providers report usage after the first reply.
