import { test, expect, signIn, startChat, assistant, sendMessage, openComposer, composer, sidebar, closeSidebar, row, phoneOptions } from "./fixtures.mjs";

test("team chat streams author-stamped messages and catches up after every device disconnects", { tag: ["@feature:team-chat"] }, async ({ page, browser, stack, people, api }) => {
  const peer = await browser.newContext(phoneOptions);
  const phone = await peer.newPage();
  try {
    await signIn(page, people.alice, stack);
    await signIn(phone, people.bob, stack);
    const id = await startChat(page, "Long report [[fake:long 300]] [[fake:delay 100]]", people.teamName);
    await expect(assistant(page)).toContainText("word1", { timeout: 60_000 });
    await sidebar(page);
    await expect(page.getByTestId("baskule-space-heading").filter({ hasText: people.teamName })).toBeVisible();
    await closeSidebar(page);
    await sidebar(phone);
    await expect(row(phone, id)).toBeVisible();
    await row(phone, id).click();
    await expect(assistant(phone)).toContainText("word1", { timeout: 60_000 });
    const author = phone.locator(`[data-message-author="${people.alice.me.user.id}"]`);
    await expect(author).toBeVisible();
    await expect(author).toHaveText("Alice");
    // Escape stops only a run the reader started, so Bob's leaves Alice's running.
    await openComposer(phone);
    await composer(phone).focus();
    await phone.keyboard.press("Escape");
    await phone.screenshot({ path: test.info().outputPath("author-stamped.png") });
    await expect.poll(async () => {
      const overview = await api.admin.json("GET", "/api/baskule/admin/spaces?status=live");
      return overview.spaces.find((s) => s.id === people.team)?.status?.activeRuns;
    }).toBe(1);
    await page.close();
    await peer.close();
    await expect.poll(async () => {
      const overview = await api.admin.json("GET", "/api/baskule/admin/spaces?status=live");
      return overview.spaces.find((s) => s.id === people.team)?.status?.activeRuns;
    }, { timeout: 120_000 }).toBe(0);
    const reopened = await browser.newContext(phoneOptions);
    try {
      const p = await reopened.newPage();
      await signIn(p, people.bob, stack);
      await sidebar(p);
      await row(p, id).click();
      await expect(assistant(p)).toContainText("word300");
      await expect(assistant(p)).toContainText("word1 ");
      await sendMessage(p, "Next? [[fake:text About a week.]]");
      await expect(assistant(p)).toContainText("About a week.", { timeout: 60_000 });
      await p.screenshot({ path: test.info().outputPath("caught-up.png") });
      // Bob's own run does stop on Escape, long before its five minutes of text are done.
      await sendMessage(p, "Longer [[fake:long 3000]] [[fake:delay 100]]");
      await expect(assistant(p)).toContainText("word1 ", { timeout: 60_000 });
      await p.keyboard.press("Escape");
      await expect.poll(async () => {
        const overview = await api.admin.json("GET", "/api/baskule/admin/spaces?status=live");
        return overview.spaces.find((s) => s.id === people.team)?.status?.activeRuns;
      }, { timeout: 30_000 }).toBe(0);
    } finally { await reopened.close(); }
  } finally { if (browser.contexts().includes(peer)) await peer.close(); }
});
