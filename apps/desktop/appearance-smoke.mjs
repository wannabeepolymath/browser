import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export async function exerciseAppearance({ app, page, cmd, send, url, output }) {
  mkdirSync(output, { recursive: true });
  const capture = (name) => page.screenshot({ scale: "css", path: join(output, name + ".png") });
  const resize = (w, h) =>
    app.evaluate(
      ({ BrowserWindow }, [width, height]) =>
        BrowserWindow.getAllWindows()[0].setContentSize(width, height),
      [w, h],
    );
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shell = page.locator(".shell");
  const look = page.locator('[data-setting="appearance"]');
  const button = (name) => look.getByRole("button", { name, exact: true });
  const choice = (name) => look.getByRole("combobox", { name, exact: true });
  const choose = (label, value) => choice(label).selectOption(value);
  const expand = (name) => look.getByText(name, { exact: true }).click();
  const jump = async () => {
    await page
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "Appearance", exact: true })
      .click();
  };
  await resize(1280, 850);
  await cmd("settings");
  await jump();
  await capture("start");
  await choose("Browser color mode", "light");
  await button("Paper").click();
  await page.waitForFunction(
    () => document.querySelector(".shell").style.getPropertyValue("--paper") === "#fffaf0",
  );
  await capture("paper");
  const presets = look.getByRole("group", { name: "Themes", exact: true });
  const galleryPaper = () =>
    button("Tidepool")
      .locator(".look-sample > span:last-child")
      .evaluate((node) => getComputedStyle(node).backgroundColor);
  assert.equal(await button("Paper").getAttribute("aria-pressed"), "true");
  assert.equal(await look.locator(".look-presets span").innerText(), "Paper");
  const guidance = look.locator(".look-presets + small");
  assert.ok(await guidance.evaluate((el) => el.nextElementSibling.matches(".look-grid")));
  assert.doesNotMatch(await guidance.innerText(), /only to this workspace/);
  await expand("Saved themes and sharing");
  assert.equal(await galleryPaper(), "rgb(249, 250, 251)");
  await expand("Saved themes and sharing");
  await button("Midnight").click();
  await page.locator('.shell[data-theme="dark"]').waitFor();
  await expand("Saved themes and sharing");
  assert.equal(await galleryPaper(), "rgb(20, 23, 30)");
  await expand("Saved themes and sharing");
  await button("Undo").click();
  await page.locator('.shell[data-theme="light"]').waitFor();
  await expand("Colors and finish");
  await choose("Finish", "Frosted");
  await look.getByLabel("Accent HEX").fill("#002266");
  await look.getByLabel("Accent HEX").blur();
  await button("Add color").click();
  await look.getByLabel("Stop 3 HEX").waitFor();
  await look.locator(".look-presets i").waitFor();
  assert.equal(await button("Paper").getAttribute("aria-pressed"), "false");
  await capture("colors");
  await button("RGB").click();
  assert.equal(await look.getByLabel("Accent blue").inputValue(), "102");
  await look.getByLabel("Accent red").fill("17");
  await button("HEX").click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Accent HEX"]').value.toLowerCase() === "#112266",
  );
  await expand("Colors and finish");
  await expand("Layout and controls");
  await page.evaluate(() => {
    window.browzer.subscribe((s) => (window.currentLook = s.prefs.appearance));
  });
  await choose("Tab position", "Right");
  await page.locator('.shell[data-side="Right"]').waitFor();
  await choose("Address bar", "Sidebar");
  await page.locator(".rail .address").waitFor();
  await page.waitForFunction(() => window.currentLook?.layout?.address === "Sidebar");
  // Keep the virtual pointer away from the edge that intentionally reveals the sidebar.
  await page.mouse.move(530, 270);
  await look.getByLabel("Auto-hide sidebar").press("Space");
  await page.waitForFunction(() => window.currentLook?.layout?.autoHide === true);
  await page.locator(".rail").waitFor({ state: "detached" });
  await page.locator(".reveal-rail").hover();
  await page.locator(".rail .address").waitFor();
  await page.mouse.move(530, 270);
  await page.locator(".rail").waitFor({ state: "detached" });
  await page.locator('.shell[data-no-rail="true"] header .address input').click();
  await page.waitForFunction(() => document.activeElement?.matches(".rail .address input"));
  await page.waitForFunction(() => {
    const input = document.activeElement;
    const slot = document.querySelector("header .address[aria-hidden=true]");
    if (!slot || !input.matches(".rail .address input")) return false;
    const field = input.getBoundingClientRect();
    const bar = slot.getBoundingClientRect();
    return (
      Math.abs(field.x - bar.x) < 2 &&
      Math.abs(field.width - bar.width) < 2 &&
      document.elementFromPoint(field.x + field.width / 2, field.y + field.height / 2) === input &&
      input.selectionStart === 0 &&
      input.selectionEnd === input.value.length
    );
  });
  await page.keyboard.press("Escape");
  await page.locator('.shell[data-no-rail="true"] header .address input').waitFor();
  await look.getByLabel("Auto-hide sidebar").click();
  await page.waitForFunction(() => window.currentLook?.layout?.autoHide === false);
  await choose("Chat position", "Left");

  await choose("Interface density", "Compact");
  await page.locator('.shell[data-density="Compact"][data-chat="Left"]').waitFor();
  // Measure both native watch layouts without starting a provider or loading a real account.
  const overlaps = await shell.evaluate((root) => {
    const frame = document.createElement("div");
    frame.className = "body";
    frame.style.cssText =
      "position:absolute;top:0;left:0;width:740px;height:500px;visibility:hidden;--chat-width:360px";
    root.append(frame);
    const conflicts = [];
    for (const scale of [0.85, 1, 1.35]) {
      frame.style.setProperty("--ui-scale", String(scale));
      for (const tag of ["section", "article"]) {
        frame.innerHTML = `<div class="page-split"><main><${tag} class="${tag === "article" ? "agents" : "watch-stage"}"><div class="watch-view"><fieldset class="watch-dock">Watch controls</fieldset></div></${tag}></main><aside class="chat-dock"></aside></div>`;
        const chat = frame.querySelector(".chat-dock").getBoundingClientRect();
        const dock = frame.querySelector(".watch-dock").getBoundingClientRect();
        if (dock.left < chat.right || dock.width < 150 || Math.abs(chat.width - 360) > 1)
          conflicts.push({ scale, tag, chat: chat.right, dock: dock.left, width: dock.width });
      }
    }
    frame.remove();
    return conflicts;
  });
  assert.deepEqual(overlaps, []);
  await capture("layout");
  await expand("Sidebar sections");
  await button("Move New tab button earlier").click();
  await page.locator(".sidebar-lists > .sidebar-action:first-child").waitFor();
  await look.getByLabel("Tab list", { exact: true }).click();
  await page.locator(".sidebar-list").waitFor({ state: "detached" });
  await cmd("revealChrome");
  await page.locator(".sidebar-list").waitFor();
  await cmd("revealChrome");
  await page.locator(".sidebar-list").waitFor({ state: "detached" });
  await look.getByLabel("Tab list", { exact: true }).click();
  await page.locator(".sidebar-list").waitFor();
  await look.getByLabel("Distraction-free mode").click();
  await page.locator('.shell[data-no-rail="true"][data-no-tools="true"]').waitFor();
  await cmd("revealChrome");
  await page.locator(".rail").waitFor();
  await look.getByLabel("Distraction-free mode").click();

  await choose("Tab position", "Top");
  await page.locator(".horizontal").waitFor();
  await choose("Tab position", "Left");
  await expand("Layout and controls");
  await look.getByRole("button", { name: /Workspace · Personal/ }).click();
  assert.match(await guidance.innerText(), /only to this workspace/);
  for (const group of ["Saved themes and sharing", "Wallpaper and Dock icon"]) {
    await expand(group);
    const summary = look.locator("summary").filter({ hasText: group });
    assert.match(await summary.locator("..").innerText(), /all workspaces/);
    await expand(group);
  }
  // Both changes precede the next browser snapshot. The second must preserve the first.
  const icon = look.getByRole("combobox", { name: "Workspace icon" });
  const mode = look.getByRole("combobox", { name: "Workspace mode" });
  await page.evaluate(
    ([icon, mode]) => {
      icon.value = "Globe";
      icon.dispatchEvent(new Event("change", { bubbles: true }));
      mode.value = "light";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
    },
    [await icon.elementHandle(), await mode.elementHandle()],
  );
  await page.waitForFunction(() =>
    Object.values(window.currentLook.workspaces ?? {}).some((look) => look.mode === "light"),
  );
  assert.equal(
    await page.evaluate(
      () => Object.values(window.currentLook.workspaces).find((look) => look.mode === "light").icon,
    ),
    "Globe",
  );
  await button("Undo").click();
  await page.waitForFunction((el) => el.value === "inherit", await mode.elementHandle());
  assert.equal(await icon.inputValue(), "Globe");
  await choose("Workspace icon", "Leaf");
  await choose("Workspace mode", "dark");
  await button("Glass").click();
  await page.locator(".workspaces svg.lucide-leaf").waitFor();
  await jump();
  await capture("workspace");
  await button("Reset workspace").click();
  await button("Browser defaults").click();
  await expand("Accessibility and text");
  await look.getByLabel("High contrast").click();
  await look.getByLabel("Reduce motion").click();
  await choose("Color palette", "Blue & orange");
  await look.getByLabel("Browser interface size").press("End");
  await resize(760, 690);
  const category = page.getByLabel("Settings category");
  await category.selectOption("browsing");
  await category.selectOption("appearance");
  assert.equal(await category.inputValue(), "appearance");
  assert.ok(await look.evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Tab");
  assert.ok(await button("Undo").evaluate((el) => document.activeElement === el));
  const searchBox = page.getByRole("searchbox", { name: "Search settings" });
  const sameLine = async () => {
    const search = await searchBox.boundingBox();
    const select = await category.boundingBox();
    assert.ok(search.width > 95 && search.x + search.width < select.x);
    assert.ok(Math.abs(search.y + search.height / 2 - select.y - select.height / 2) < 2);
  };
  await sameLine();
  const sectionTop = page.getByRole("button", { name: "Go to top of Appearance", exact: true });
  assert.equal(await sectionTop.isVisible(), false);
  // Scroll past the section divider while the full heading is still visible.
  await look.locator(".look-title h2").evaluate((title) => {
    const content = title.closest(".settings-content");
    const scale = content.getBoundingClientRect().height / content.offsetHeight;
    const distance = title.getBoundingClientRect().top - content.getBoundingClientRect().top;
    content.scrollTop += (distance - 3) / scale;
  });
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  assert.equal(await sectionTop.isVisible(), false);
  await page.locator(".settings-content").evaluate((el) => {
    el.scrollTop += 180;
  });
  await page.waitForFunction(() => {
    const content = document.querySelector(".settings-content");
    return (
      content.querySelector(".look-title").getBoundingClientRect().bottom <
      content.getBoundingClientRect().top
    );
  });
  await sectionTop.waitFor();
  await sameLine();
  assert.equal((await sectionTop.innerText()).trim(), "Go to top");
  await sectionTop.press("Enter");
  await sectionTop.waitFor({ state: "hidden" });
  assert.ok(
    await page.locator(".settings-content").evaluate((container) => {
      const previous = container.querySelector('[data-setting="browsing"] h2');
      const title = container.querySelector(".look-title");
      const box = container.getBoundingClientRect();
      return (
        previous.getBoundingClientRect().bottom <= box.top + 1 &&
        title.getBoundingClientRect().top >= box.top - 1 &&
        title.getBoundingClientRect().bottom <= box.bottom
      );
    }),
    "The chosen category opens without a previous heading showing through",
  );
  await capture("narrow");
  assert.equal(await button("Undo").innerText(), "Undo");
  assert.equal(await button("Reset defaults").innerText(), "Reset defaults");
  await look.getByText("Custom · Based on Paper").waitFor();
  assert.equal(await presets.locator('[aria-pressed="true"]').count(), 0);
  const tools = page.locator(".rail .sections button");
  assert.equal(await tools.count(), 4);
  assert.ok(
    await tools.evaluateAll((buttons) => {
      const grip = document.querySelector(".rail-resize").getBoundingClientRect();
      return buttons.every((button) => {
        const rect = button.getBoundingClientRect();
        return rect.width >= 24 && rect.left >= 75 && rect.right <= grip.left;
      });
    }),
    "The toolbar clears the window controls and resize handle at maximum interface scale",
  );
  await tools.nth(2).focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await tools.last().evaluate((button) => getComputedStyle(button).outlineStyle),
    "solid",
  );
  assert.equal(await look.evaluate((e) => e.scrollWidth <= e.clientWidth + 2), true);
  await button("Paper").click();
  await presets.locator('[aria-pressed="true"]').waitFor();
  assert.equal(await button("Paper").getAttribute("aria-pressed"), "true");
  await button("Undo").click();
  await look.getByText("Custom · Based on Paper").waitFor();
  await button("Reset defaults").click();
  await resize(1400, 850);
  await expand("Saved themes and sharing");
  await look.getByLabel("Theme name").fill("Library");
  await button("Save theme").click();
  await button("Replace saved theme").waitFor();
  await button("Replace saved theme").click();
  await look.getByRole("button", { name: /Workspace · Personal/ }).click();
  await choose("Workspace icon", "Leaf");
  await button("Browser defaults").click();
  await button("Reset defaults").click();
  await page.locator(".workspaces svg.lucide-leaf").waitFor();
  if (!(await look.getByLabel("Theme name").isVisible())) await expand("Saved themes and sharing");
  await look.getByText("Library", { exact: true }).waitFor();
  await look.getByLabel("Theme name").fill("Library");
  const location = await app.evaluate(({ app, dialog }) => {
    const folder = app.getPath("userData");
    const file = folder + "/local-theme.browzer.json";
    // Substitute only the native file picker in this disposable profile.
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    dialog.showOpenDialog = async (_, options) => ({
      canceled: false,
      filePaths: [
        options.properties.includes("openDirectory")
          ? folder
          : options.filters[0].extensions[0] === "json"
            ? file
            : folder + "/wallpaper.png",
      ],
    });
    return folder;
  });
  assert.ok(location.includes("browzer-hidden-"));
  await button("Export…").click();
  await look.getByText(/Theme saved\. Share/).waitFor();
  await button("Import theme…").click();
  await button("Library").waitFor();
  await button("Share to folder…").click();
  await look.getByText("Theme added to the shared folder.").waitFor();
  await button("Open gallery…").click();
  await button("Library").nth(1).waitFor();
  await button("Choose sync folder…").click();
  await button("Send").waitFor();
  await capture("gallery");
  await button("Send").click();
  await look.getByText(/Appearance sent/).waitFor();
  await button("Professional").click();
  await button("Receive").click();
  await button("Apply received settings").click();
  await look.getByText("Synced appearance applied.").waitFor();
  const sync = look.getByLabel("Automatic sync", { exact: true });
  // The controlled switch updates only after the main process checks the folder.
  assert.equal(await sync.isChecked(), false);
  await sync.click();
  await look.getByText(/Browzer checks for changes/).waitFor();
  assert.equal(await sync.isChecked(), true);
  const shared = join(location, "Browzer Appearance.json");
  const remote = JSON.parse(readFileSync(shared, "utf8"));
  const remoteData = JSON.stringify({ ...remote, mode: "dark" });
  const history = join(location, "Browzer Appearance.sync.json");
  const previous = createHash("sha256").update(JSON.stringify(remote)).digest("hex");
  writeFileSync(
    history,
    JSON.stringify({
      previous: [previous],
      revision: createHash("sha256")
        .update(previous + remoteData)
        .digest("hex"),
    }),
  );
  writeFileSync(shared, remoteData);
  await page.locator('.shell[data-theme="dark"]').waitFor({ timeout: 15000 });
  await choose("Browser color mode", "light");
  const until = Date.now() + 16000;
  while (JSON.parse(readFileSync(shared, "utf8")).mode !== "light" && Date.now() < until)
    await new Promise((done) => setTimeout(done, 200));
  assert.equal(JSON.parse(readFileSync(shared, "utf8")).mode, "light");
  await sync.click();
  await button("Send").waitFor();
  await button("Receive").waitFor();
  assert.equal(await sync.isChecked(), false);
  assert.equal(await look.locator(".look-folder strong").innerText(), location.split("/").at(-1));
  await button("Disconnect").click();
  await button("Choose sync folder…").waitFor();
  console.log("PASS inbound and outbound theme sync, switch off, manual review and disconnect");
  await expand("Saved themes and sharing");
  await page.screenshot({ path: join(location, "wallpaper.png"), scale: "css" });
  await expand("Wallpaper and Dock icon");
  await button("Choose Dock icon…").click();
  await look.getByText("Dock icon updated.").waitFor();
  await button("Reset icon").click();
  await look.getByText("App icon reset.").waitFor();
  await app.evaluate(({ dialog }) => {
    const open = dialog.showOpenDialog;
    dialog.showOpenDialog = (...args) =>
      new Promise((resolve) => {
        dialog.finish = () => resolve(open(...args));
      });
  });
  await button("Choose wallpaper…").click();
  await choose("Browser color mode", "light");
  await app.evaluate(({ dialog }) => dialog.finish());
  await button("Remove wallpaper").waitFor();
  await page.locator('.shell[data-theme="light"]').waitFor();
  const hasWallpaper = () =>
    shell.evaluate(async (e) => {
      const url = e.style.background.match(/browzer:\/\/chrome\/wallpaper\/[\da-f-]+/)?.[0];
      if (!url) return false;
      const img = new Image();
      img.src = url;
      await img.decode();
      return img.naturalWidth > 0;
    });
  assert.ok(await hasWallpaper());
  await button("Remove wallpaper").click();
  await button("Remove wallpaper").waitFor({ state: "detached" });
  await button("Undo").click();
  await button("Remove wallpaper").waitFor();
  assert.ok(await hasWallpaper());
  await button("Remove wallpaper").click();
  await button("Remove wallpaper").waitFor({ state: "detached" });
  // Two one-pixel frames, black then white, with an infinite loop.
  const gif = Buffer.from(
    "47494638396101000100800000000000ffffff21ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b",
    "hex",
  );
  writeFileSync(join(location, "loop.gif"), gif);
  await app.evaluate(({ app, dialog }) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [app.getPath("userData") + "/loop.gif"],
    });
  });
  await button("Choose wallpaper…").click();
  await look.getByText(/Animated wallpaper ready/).waitFor();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expand("Day and night");
  const schedule = look.getByLabel("Schedule themes", { exact: true });
  // These controlled switches reflect the preferences returned over IPC.
  assert.equal(await schedule.isChecked(), false);
  await schedule.click();
  await page.waitForFunction(() => !!window.currentLook?.schedule);
  await guidance.filter({ hasText: "turns off the day and night schedule" }).waitFor();
  assert.equal(await schedule.isChecked(), true);
  // Whichever period is active, check the preview with both underlying browser modes.
  await expand("Saved themes and sharing");
  for (const [mode, paper] of [
    ["dark", "rgb(20, 23, 30)"],
    ["light", "rgb(249, 250, 251)"],
  ]) {
    await choose("Browser color mode", mode);
    await page.waitForFunction(
      ([node, mode]) => node.value === mode,
      [await choice("Browser color mode").elementHandle(), mode],
    );
    assert.equal(await galleryPaper(), paper);
    assert.ok(await schedule.isChecked());
  }
  await expand("Saved themes and sharing");
  const animation = look.getByLabel("Play wallpaper animation");
  assert.equal(await animation.isChecked(), false);
  await animation.click();
  const moving = () =>
    getComputedStyle(document.querySelector(".shell")).backgroundImage.includes("/motion");
  await page.waitForFunction(moving);
  assert.equal(await animation.isChecked(), true);
  assert.ok(await schedule.isChecked(), "Animation should preserve day and night scheduling");
  const pixels = await shell.evaluate(async (e) => {
    const url = getComputedStyle(e).backgroundImage.match(
      /browzer:\/\/chrome\/wallpaper\/[\da-f-]+\/motion/,
    )?.[0];
    const img = new Image();
    img.src = url;
    await img.decode();
    img.id = "animated-test";
    img.style.cssText = "position:fixed;top:0;left:0;width:24px;height:24px;z-index:99999";
    document.body.append(img);
    return [img.naturalWidth, img.naturalHeight];
  });
  assert.deepEqual(pixels, [1, 1]);
  const seen = new Set();
  for (let i = 0; i < 12 && seen.size < 2; i++) {
    const png = await page.screenshot({ clip: { x: 6, y: 6, width: 8, height: 8 } });
    seen.add(png.toString("base64"));
    await page.waitForTimeout(57);
  }
  await page.locator("#animated-test").evaluate((el) => el.remove());
  assert.equal(seen.size, 2, "The wallpaper must render both GIF frames");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(
    () => !getComputedStyle(document.querySelector(".shell")).backgroundImage.includes("/motion"),
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(moving);
  await button("Remove wallpaper").click();
  await button("Remove wallpaper").waitFor({ state: "detached" });
  await schedule.click();
  await page.waitForFunction(() => !window.currentLook?.schedule);
  await guidance.filter({ hasText: "Changes apply immediately" }).waitFor();
  assert.equal(await schedule.isChecked(), false);
  await expand("Day and night");
  console.log(
    "PASS animated GIF decodes, preserves scheduling and uses the still frame under reduced motion",
  );
  await expand("Wallpaper and Dock icon");
  console.log(
    "PASS named themes, file picker export/import, shared gallery, sync and local wallpaper",
  );

  await expand("Agent display and alerts");
  await look.getByText("Agents and chat", { exact: true }).waitFor();
  await expand("Websites and Reader");
  await choose("Website colors", "dark");
  await page.evaluate(() => {
    window.browzer.subscribe((s) => {
      window.lastState = s;
    });
  });
  await page.waitForFunction(() => window.lastState?.prefs.sites?.mode === "dark");
  await cmd("new");
  await send("navigate", url);
  await page.getByTitle("Local library", { exact: true }).waitFor();
  const web = app.windows().find((p) => p.url() === url);
  assert.ok(web);
  web.setDefaultTimeout(6500);
  await web.waitForFunction(() =>
    getComputedStyle(document.documentElement).colorScheme.includes("dark"),
  );
  assert.equal(
    await web.evaluate(() =>
      getComputedStyle(document.documentElement).colorScheme.includes("light"),
    ),
    false,
  );
  const state = () => page.evaluate(() => window.lastState);
  const current = (s) => s.spaces.find((w) => w.id === s.current);
  const first = current(await state()).active;
  const secondURL = url + "second",
    thirdURL = url + "third";
  await send("background", secondURL);
  await send("background", thirdURL);
  await page.waitForFunction(
    ([second, third]) => {
      const tabs = window.lastState.spaces[0].tabs;
      return [second, third].every((url) => tabs.some((t) => t.url === url && !t.loading));
    },
    [secondURL, thirdURL],
  );
  const tabs = current(await state()).tabs;
  const second = tabs.find((t) => t.url === secondURL).id,
    third = tabs.find((t) => t.url === thirdURL).id;
  await send("splitPane", first, second, "right");
  await page.waitForFunction(() => window.lastState.split?.ids.length === 2);
  await send("splitPane", first, third, "down");
  await page.waitForFunction(() => window.lastState.split?.ids.length === 3);
  const boxes = async () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]
        .contentView.children.filter(
          (v) => v.webContents?.getURL().startsWith("http:") && v.getVisible(),
        )
        .map((v) => ({ url: v.webContents.getURL(), ...v.getBounds() })),
    );
  const aligned = async () => {
    const native = await boxes();
    const panes = await page.locator(".panes > .pane").evaluateAll((nodes) =>
      nodes.map((n) => {
        const { x, y, width, height } = n.getBoundingClientRect();
        return [Math.round(x), Math.round(y) + 3, Math.round(width), Math.round(height) - 3];
      }),
    );
    assert.equal(panes.length, 3);
    assert.deepEqual(native.map((n) => [n.x, n.y, n.width, n.height]).sort(), panes.sort());
  };
  await aligned();
  const divider = page.getByRole("separator", { name: "Resize split view" }).last();
  const before = await divider.getAttribute("aria-valuenow");
  await divider.press("ArrowDown");
  await page.waitForFunction(
    (old) =>
      document.querySelector('.divider[data-down="true"] hr').getAttribute("aria-valuenow") !== old,
    before,
  );
  await aligned();
  await resize(760, 650);
  await page.locator(".panes").waitFor({ state: "detached" });
  assert.equal((await boxes()).length, 1);
  await resize(1400, 850);
  await page.locator(".panes").waitFor();
  // The split returns before ResizeObserver has unstacked the narrow toolbar
  // and sent the new inset to the native views. Compare the restored layout.
  await page.locator('header[data-stacked="false"]').waitFor();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await aligned();
  await send("close", third);
  await page.waitForFunction(() => window.lastState.split?.ids.length === 2);
  await cmd("split");
  await page.locator(".panes").waitFor({ state: "detached" });
  console.log("PASS nested native views align, resize, collapse, restore, and close independently");
  const settings = tabs.find((t) => t.url === "browzer://settings/");
  await send("select", settings.id);
  await jump();
  await expand("Websites and Reader");
  await expand("Customize a website");
  const editor = look.getByRole("region", { name: "Websites and Reader" });
  await editor.getByLabel("Hide elements").fill("p");
  const css = editor.getByRole("textbox", { name: "Custom CSS", exact: true });
  const query = page.getByRole("searchbox", { name: "Search settings" });
  const draft = "a { color: #117755; }";
  await css.fill(draft);
  const sections = page.getByRole("navigation", { name: "Settings sections" });
  await query.fill("sidebar");
  await sections.getByRole("button", { name: /Accessibility and text/ }).press("Escape");
  assert.equal(await query.inputValue(), "");
  assert.ok(await query.evaluate((el) => el === document.activeElement));
  assert.equal(await css.inputValue(), draft);
  await query.fill("sidebar");
  await sections.getByRole("button", { name: /Accessibility and text/ }).press("Enter");
  assert.ok(
    await look
      .getByRole("slider", { name: "Sidebar text", exact: true })
      .evaluate((el) => el === document.activeElement),
  );
  assert.equal(await query.inputValue(), "");
  assert.equal(await css.inputValue(), draft);
  await query.fill("Workspace icon");
  await query.press("Enter");
  assert.ok(await editor.isHidden());
  await query.fill("CSS");
  await query.press("Enter");
  assert.ok(await css.evaluate((el) => el === document.activeElement));
  assert.equal(await css.inputValue(), draft);
  await editor.getByRole("button", { name: "Apply", exact: true }).click();
  await web.waitForFunction(
    () =>
      getComputedStyle(document.querySelector("p")).display === "none" &&
      getComputedStyle(document.querySelector("a")).color === "rgb(17, 119, 85)",
  );
  await editor.getByRole("button", { name: "Pause", exact: true }).click();
  await web.waitForFunction(() => getComputedStyle(document.querySelector("p")).display !== "none");
  await editor.getByRole("button", { name: "Undo", exact: true }).click();
  await web.waitForFunction(() => getComputedStyle(document.querySelector("p")).display === "none");
  await editor.getByRole("button", { name: "Reset", exact: true }).click();
  await web.waitForFunction(() => getComputedStyle(document.querySelector("p")).display !== "none");
  console.log("PASS scoped hide, local CSS, pause, undo, reset on an already-open tab");
  await choose("Reader typefaces", "modern");
  await choose("Reader line spacing", "relaxed");
  await expand("Agent display and alerts");
  await choose("Agent icon", "Leaf");
  await page.waitForFunction(
    () => window.lastState.prefs.agentAppearance?.badges?.chat?.icon === "Leaf",
  );
  await look.getByRole("combobox", { name: "Agent colour", exact: true }).selectOption("Amber");
  await page.waitForFunction(
    () => window.lastState?.prefs.agentAppearance?.badges?.chat?.colour === "Amber",
  );
  await button("Glass").click();
  await page.waitForFunction(() => window.lastState.prefs.appearance?.theme?.preset === "Glass");

  assert.ok(await shell.isVisible());
  assert.deepEqual(errors, []);
  console.log(
    "PASS themes, undo, gradients, right or top tabs, hidden controls, workspace icon, text and contrast, agent controls and live website appearance",
  );
}
