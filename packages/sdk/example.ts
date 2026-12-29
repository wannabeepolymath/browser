import { BrowzerError, type Client, connect, openSession, type Page } from "@browzer/sdk";

// Use an exact local origin such as http://127.0.0.1:8080, without a path.
// Pass saved only to verify a survey already submitted before a disconnect.
export async function example(origin: string, saved?: { resumeToken: string; sessionId: string }) {
  const client = await connect({ name: "survey", resumeToken: saved?.resumeToken });
  try {
    if (saved) return await confirmAfterDisconnect(client, saved.sessionId);

    const session = await openSession(client, {
      objective: "Submit the survey",
      localOrigins: [origin],
      // On approval_required the SDK polls approval_status while pending.
      // Only "approved" triggers one retry with the same action and ref.
      waitForApproval: true,
    });
    try {
      const page = await session.newPage();
      const observe = { observe: "snapshot" } as const;
      // Each observation refreshes the refs used by page.find().
      async function read(action: ReturnType<Page["goto"]>) {
        const result = await action;
        // A null observation means the action completed but the read failed.
        // On stale_snapshot, retry only the snapshot, never the click.
        if (result && "observationError" in result && result.observationError !== "stale_snapshot")
          throw new BrowzerError(result.observationError);
        return result?.observation ?? page.snapshot();
      }

      await read(page.goto(`${origin}/survey`, observe));
      await read(page.fill(page.find({ name: "Name" }), "Ada", observe));
      // select accepts the visible option label ("West") or its value ("W").
      await read(page.select(page.find({ name: "Region" }), "West", observe));
      const send = page.find({ role: "button", name: "Send" });
      await read(page.click(send, observe));

      // An immediate observation can still show the form during an async submit.
      if (!(await page.wait({ text: "Survey received" }))?.met)
        throw new Error("Submission unconfirmed");
    } catch (error) {
      // Preserve the original error if the connection also dropped during cleanup.
      await client.session_close({ sessionId: session.id }).catch(() => {});
      throw error;
    }
    await session.complete("Survey received"); // task_complete closes the session and its tabs.
  } finally {
    await client.close();
  }
}

// Save client.resumeToken and session.id before disconnecting. Reconnecting
// restores the agent, but actions on a paused session still fail with session_paused.
async function confirmAfterDisconnect(client: Client, sessionId: string) {
  const { task } = await client.session_resume({ sessionId });
  if (task.state !== "running") throw new Error(task.state);

  // This survey has one tab. Re-read ownership instead of reusing the old Page.
  const [tab] = await client.tab_list({ sessionId });
  if (
    !tab ||
    tab.ownership.controller === "human" ||
    tab.ownership.controller.id !== client.agentId
  )
    throw new Error("Survey tab unavailable");
  const result = await client.action_run({
    tabId: tab.id,
    generation: tab.ownership.generation,
    action: { kind: "wait", text: "Survey received" },
  });
  if (!result || typeof result !== "object" || !("met" in result) || !result.met)
    throw new Error("Submission unconfirmed");
  await client.task_complete({ taskId: task.id, result: "Survey received" });
}
