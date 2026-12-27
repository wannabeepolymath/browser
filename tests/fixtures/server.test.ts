import { afterEach, beforeEach, expect, test } from "bun:test";
import { routes } from "./routes";
import { startFixtureServer } from "./server";

let server: Awaited<ReturnType<typeof startFixtureServer>>;
beforeEach(async () => {
  server = await startFixtureServer();
});
afterEach(async () => {
  await server.close();
});

function request(path: string, init?: RequestInit) {
  return fetch(server.url + path, { redirect: "manual", ...init });
}
function post(path: string, data: unknown) {
  return request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

test("a random loopback listener closes even with a stalled request", async () => {
  expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  const pending = request("/slow/api/never", { signal: AbortSignal.timeout(3000) }).catch(
    () => "closed",
  );
  await Bun.sleep(20);
  await server.close();
  expect(await pending).toBe("closed");
  await expect(request("/")).rejects.toThrow();
});

for (const { path, testIds } of routes) {
  test(`GET ${path} serves the declared fixture controls`, async () => {
    const response = await request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    const ids = Array.from(html.matchAll(/data-testid="([\w-]+)"/g), (match) => match[1]);
    expect(ids.sort()).toEqual([...testIds].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
}

test("two identical orders remain visible only on the original server", async () => {
  const path = "/shop/api/orders";
  const cart = { items: ["book", "pen", "pen"] };
  expect((await post(path, { items: [] })).status).toBe(400);
  for (let i = 0; i < 2; i++) expect((await post(path, cart)).status).toBe(201);
  const other = await startFixtureServer({ port: 0 });
  try {
    expect(other.url).not.toBe(server.url);
    expect(await (await fetch(other.url + path)).json()).toEqual([]);
    expect(await (await request(path)).json()).toEqual([
      { id: "order-1", ...cart },
      { id: "order-2", ...cart },
    ]);
  } finally {
    await other.close();
  }
});

const hold = "/booking/api/hold";
const bookings = "/booking/api/bookings";
const slot = "09:00";
test("a dropped booking response loses the body without replaying the POST", async () => {
  const { id } = await (await post(hold + "?drop=1", { slot })).json();
  const submission = await post(bookings + "?drop=1", { slot, holdId: id });
  expect(submission.status).toBe(200);
  await expect(submission.text()).rejects.toMatchObject({ code: "ECONNRESET" });
  expect(server.bookingAttempts).toBe(1);
  expect(await (await request(bookings)).json()).toEqual([{ id: "booking-1", slot }]);
  expect((await post(bookings + "?drop=1", { slot, holdId: id })).status).toBe(409);
  expect(server.bookingAttempts).toBe(2);
  expect((await post(hold, { slot })).status).toBe(409);
}, 12000);

test("the booking page has a separate unknown outcome and only submits once", async () => {
  const html = await (await request("/booking?drop=1")).text();
  expect(html).toContain('data-testid="booking-unknown"');
  expect(html).toContain("Outcome unknown - check your bookings");
  expect(html).toContain("get('booking-unknown').hidden = false");
  expect(html.match(/post\('\/booking\/api\/bookings/g)).toHaveLength(1);
});

test("a fresh hold replaces an expired one and excludes competing holds", async () => {
  const expired = await (await post(hold + "?ttl=1", { slot })).json();
  await Bun.sleep(10);
  expect((await post(bookings, { slot, holdId: expired.id })).status).toBe(409);
  const current = await (await post(hold, { slot })).json();
  expect((await post(hold, { slot })).status).toBe(409);
  expect((await post(bookings, { slot, holdId: expired.id })).status).toBe(409);
  expect((await post(bookings, { slot, holdId: current.id })).status).toBe(201);
});

test("a stale editor cannot replace the current note, and can retry after reading it", async () => {
  const path = "/collab/api/record";
  const { version } = await (await request(path)).json();
  const first = await post(path, { version, text: "Mark the west boundary." });
  expect(first.status).toBe(200);
  const updated = await first.json();
  expect(updated.version).toBe(version + 1);
  const stale = await post(path, { version, text: "Move the gate." });
  expect(stale.status).toBe(409);
  expect(await (await request(path)).json()).toEqual(updated);
  expect((await post(path, { version: updated.version, text: "Paint the gate." })).status).toBe(
    200,
  );
});

async function login(username: string, ttl = 60000) {
  const response = await request("/auth/login?ttl=" + ttl, {
    method: "POST",
    body: new URLSearchParams({ username, password: username + "-test" }),
  });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/auth/account");
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Missing session cookie");
  return { cookie };
}

test("a fresh session works and an expired session redirects to login", async () => {
  const headers = await login("member", 100);
  expect((await request("/auth/account", { headers })).status).toBe(200);
  await Bun.sleep(120);
  const response = await request("/auth/account", { headers });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/auth");
});

test("member and admin have separate data, role checks and sign-out", async () => {
  const member = await login("member");
  const admin = await login("admin");
  const memberPage = await (await request("/auth/account", { headers: member })).text();
  const adminPage = await (await request("/auth/account", { headers: admin })).text();
  expect(memberPage).toContain("My survey count");
  expect(memberPage).not.toContain("West sensor budget");
  expect(adminPage).toContain("West sensor budget");
  expect(adminPage).not.toContain("My survey count");
  expect((await request("/auth/admin", { headers: member })).status).toBe(403);
  expect((await request("/auth/admin", { headers: admin })).status).toBe(200);
  await request("/auth/logout", { method: "POST", headers: admin });
  expect((await request("/auth/account", { headers: admin })).status).toBe(303);
  expect((await request("/auth/account", { headers: member })).status).toBe(200);
});

test("invalid credentials do not issue a session", async () => {
  const response = await request("/auth/login", {
    method: "POST",
    body: new URLSearchParams({ username: "admin", password: "wrong" }),
  });
  expect(response.headers.get("location")).toBe("/auth?error=1");
  expect(response.headers.has("set-cookie")).toBe(false);
});

test("validation errors do not consume registration IDs", async () => {
  const path = "/form/api/register";
  const details = { name: "River", email: "river@example.invalid" };
  expect((await post(path, details)).status).toBe(400);
  expect(await (await post(path, { ...details, workshop: "birds" })).json()).toEqual({
    id: "registration-1",
  });
});

test("multipart uploads report names, byte sizes and server-side SHA-256", async () => {
  const body = new FormData();
  body.append("files", new File(["abc"], "one.txt"));
  body.append("files", new File([""], "empty.txt"));
  body.append("empty-1", "empty.txt");
  const response = await request("/files/api/upload", { method: "POST", body });
  expect(await response.json()).toEqual([
    {
      name: "one.txt",
      size: 3,
      hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    },
    {
      name: "empty.txt",
      size: 0,
      hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
  ]);
  const download = await request("/files/large.bin");
  expect(download.headers.get("content-disposition")).toContain("attachment");
  expect((await download.arrayBuffer()).byteLength).toBe(1048576);
  expect(await (await request("/files/small.txt")).text()).toContain("North pier");
});

test("the generated tone is a one-second PCM WAV", async () => {
  const response = await request("/media/tone.wav");
  expect(response.headers.get("content-type")).toBe("audio/wav");
  const bytes = await response.bytes();
  expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF");
  expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe("WAVE");
  expect(bytes.length).toBe(8044);
});

test("successive scroll pages contain consecutive item numbers", async () => {
  const first = await (await request("/scroll/api/items")).json();
  const second = await (await request("/scroll/api/items?page=2")).json();
  expect([...first, ...second]).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
});

test("slow endpoints delay, fail a fixed number of times per key, or always fail", async () => {
  const start = performance.now();
  expect((await request("/slow/api/delay?ms=30")).status).toBe(200);
  expect(performance.now() - start).toBeGreaterThanOrEqual(25);
  for (const status of [503, 503, 200, 200]) {
    expect((await request("/slow/api/flaky?failures=2&key=a")).status).toBe(status);
  }
  expect((await request("/slow/api/flaky?failures=2&key=b")).status).toBe(503);
  expect((await request("/slow/api/error")).status).toBe(500);
});
