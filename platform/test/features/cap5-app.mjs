import { fakeRequests, assert, launch, projection, send, spaceStatus, waitFor, watchThread, world } from "./lib.mjs";

export const appChecks = [{
  name: "mcp-decision-app",
  capability: "5-mcp-app",
  fn: async (ctx) => {
    const s = await world(ctx);
    const id = await launch(s.ca, s.projectId, 'Show decision [[fake:tool *_decision {"question":"Choose the next step"}]]', "Decision app");
    const thread = watchThread(s.ca, id);
    try {
      await waitFor("app turn", () => thread.settled(), 90_000);
      const p = await projection(s.cb, id);
      const item = p.turnItems.find(i => i.type === "dynamic_tool" && i.output?.t3McpApp);
      assert(item, `no app item: ${JSON.stringify(p.turnItems.filter(i => i.type === "dynamic_tool")).slice(0, 1800)}`);
      assert(item.status === "completed", `app tool status: ${item.status}`);

      const base = { threadId: id, itemId: item.id };
      const info = await s.cb.ok("mcpApps.toolInfo", { ...base, name: "choose" });
      assert(info.callable, "choose not callable");
      const resource = await s.cb.ok("mcpApps.readResource", { ...base, uri: item.output.t3McpApp.resourceUri });
      assert(JSON.stringify(resource).includes("Choose a next step"), "app resource missing");
      const choice = await s.cb.ok("mcpApps.callTool", { ...base, name: "choose", arguments: { choice: "Proceed" } });
      assert(!choice.isError, "choice failed");

      const context = { ...base, conversationThreadId: id };
      const followUp = async (text) => {
        const prompt = `${text} ${ctx.run}`;
        await send(s.ca, id, `${prompt} [[fake:text decision follow-up]]`);
        return waitFor("follow-up model request", async () =>
          (await fakeRequests()).find(request => request.tools?.length && JSON.stringify(request.messages).includes(prompt)), 60_000);
      };
      const settled = () => waitFor("app follow-up finished", async () => (await spaceStatus(s.team)).status.activeRuns === 0, 90_000);

      await s.cb.ok("mcpApps.updateModelContext", { ...context, content: choice.content });
      const withChoice = await followUp("What did I choose?");
      assert(JSON.stringify(withChoice.messages).includes("User selected: Proceed"), "follow-up model request lacks the app choice");
      await settled();

      await s.cb.ok("mcpApps.updateModelContext", { ...context, content: [] });
      const afterClear = await followUp("What is the current decision?");
      assert(!JSON.stringify(afterClear.messages).includes("User selected: Proceed"), "cleared app choice reached the model again");
      await settled();

      return "Another member loaded the app, called choose, and shared the choice with the model. Clearing it removed the note from the next request.";
    } finally {
      thread.stop();
    }
  },
}];
