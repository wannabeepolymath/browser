import { routes } from "./routes";

const json = Response.json;
const bad = (message: string, status = 400) => json({ error: message }, { status });

function page(title: string, content: string, home = true) {
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><link rel="icon" href="data:,"><style>
body{font:1rem/1.6 system-ui,sans-serif;color:CanvasText;background:Canvas;margin:2rem auto;padding:0 1rem;max-width:52rem}
h1,h2{line-height:1.2}a{color:LinkText}button,input,textarea,select{font:inherit;padding:.35rem;margin:.25rem;max-width:90%;box-sizing:border-box}
button{cursor:pointer}label,output{display:block}output{overflow-wrap:anywhere}fieldset,aside,th,td{border:1px solid #899895;padding:.7rem}
table{border-collapse:collapse}li{padding:.35rem 0}canvas,video{max-width:100%}
</style><script>
const get = id => document.querySelector('[data-testid="' + id + '"]');
const post = (url, data) => fetch(url, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
</script></head><body><main>
${home ? '<a href="/" data-testid="home">All test sites</a>' : ""}
<h1 data-testid="title">${title}</h1>${content}
</main></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

function tone() {
  const rate = 8000;
  const bytes = new Uint8Array(44 + rate);
  const view = new DataView(bytes.buffer);
  const label = (at: number, value: string) => bytes.set(new TextEncoder().encode(value), at);
  label(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  label(36, "data");
  view.setUint32(40, rate, true);
  for (let i = 0; i < rate; i++)
    bytes[44 + i] = 128 + 12 * Math.sin((2 * Math.PI * 440 * i) / rate);
  return new Response(bytes, { headers: { "Content-Type": "audio/wav" } });
}

export async function startFixtureServer(
  opts: { port?: number; scrollDelayMs?: number; popupResponse?: Promise<void> } = {},
) {
  const orders: { id: string; items: unknown[] }[] = [];
  const holds = new Map<string, { id: string; expiresAt: number }>();
  const bookings: { id: string; slot: string }[] = [];
  const sessions = new Map<string, { user: "admin" | "member"; expiresAt: number }>();
  const attempts = new Map<string, number>();
  let record = { version: 1, text: "Inspect the north pier." };
  let confirmations = 0;
  let nextHold = 0;
  let bookingAttempts = 0;
  let popupVisits = 0;
  const popupRequests: string[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    development: false,
    async fetch(req, server) {
      const { pathname: path, searchParams: query } = new URL(req.url);
      const number = (key: string, fallback: number) => {
        const n = Number(query.get(key) ?? fallback);
        return Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647 ? n : fallback;
      };
      const read = req.method === "GET";
      if (!read && req.method !== "POST") return bad("Method not allowed", 405);
      if (read && path === "/") {
        const links = routes
          .slice(1)
          .map(
            ({ path, purpose }) =>
              `<li><a href="${path}" data-testid="link-${path.slice(1)}">${path.slice(1)}</a> — ${purpose}</li>`,
          );
        return page("Browser test sites", `<ul>${links.join("")}</ul>`, false);
      }
      if (read && path === "/drag")
        return page("Board", `<button draggable="true" data-testid="card">Ticket</button>
          <button data-testid="zone">Inbox</button><button data-testid="archive">Delete</button>
          <span style="position:relative"><button data-testid="covered">Covered</button>
          <span style="position:absolute;inset:0"></span></span>
          <button data-testid="hidden">Later</button>
          <button data-testid="cancel" draggable="true" ondragstart="event.preventDefault()">Locked</button>
          <button data-testid="reject" ondrop="record('unexpected')">Closed</button>
          <ol id="cards"><li><button data-testid="a">Alpha</button></li>
          <li><button data-testid="b">Beta</button></li></ol>
          <ol id="lanes"><li><button data-testid="p">Draft</button></li>
          <li><button data-testid="q">Ready</button></li></ol>
          <output id="sequence"></output><output id="capture"></output>
          <iframe srcdoc='<button data-testid="inside">Other frame</button>'></iframe>
          <output id="log"></output><script>
          const record = s => document.querySelector("#log").textContent += s + " ";
          for (const type of ["mousedown","mousemove","mouseup","dragstart","dragover","drop","dragend","click"])
            addEventListener(type, e => { if (e.isTrusted || type === "click") record("unexpected") }, true);
          get("card").ondragstart = e => { record("start"); e.dataTransfer.setData("text/plain","ticket-7") };
          get("card").ondragend = () => { record("end"); get("hidden").hidden = true };
          for (const id of ["zone","archive"]) {
            get(id).ondragover = e => e.preventDefault();
            get(id).ondrop = e => {
              record(id + "=" + e.dataTransfer.getData("text/plain"));
              if (id === "archive") history.pushState({}, "", "#done");
            };
          }
          let moves;
          get("a").onmousedown = e => { if (e.buttons === 1) { moves = new Set(); record("down") } };
          document.onmousemove = e => { if (e.buttons === 1) moves?.add(e.clientY) };
          get("b").onmouseup = e => {
            if (moves?.size >= 3 && !e.buttons) cards.append(get("a").parentElement);
            record([...cards.children].map(li => li.textContent).join(","));
          };
          for (const type of ["pointerdown","mousedown","pointermove","mousemove","pointerup","mouseup"])
            lanes.addEventListener(type, e => {
              sequence.textContent += type + " ";
              if (e.isTrusted || e.buttons !== Number(!type.endsWith("up"))) record("unexpected");
            }, true);
          addEventListener("error", e => capture.textContent = e.error.name);
          get("p").addEventListener("pointerdown", e => get("p").setPointerCapture(e.pointerId));
          let pointer;
          const positions = new Set();
          get("p").onpointerdown = e => {
            if (e.isPrimary && e.pointerType === "mouse" && e.button === 0) pointer = e.pointerId;
          };
          lanes.onpointermove = e => {
            if (e.pointerId === pointer && e.button === -1) positions.add(e.clientY);
          };
          get("q").onpointerup = e => {
            if (e.pointerId === pointer && positions.size >= 3) lanes.append(get("p").parentElement);
          };
          if (location.search) {
            get("a").dispatchEvent(new MouseEvent("mousedown",{buttons:1}));
            for (const type of ["mouseup","pointerup","pointercancel","dragend","drop","blur"])
              addEventListener(type, () => record("interrupted"), true);
          }
          </script>`);
      if (read && path === "/tables")
        return page("Tables", `
          <table data-testid="regions"><tr><th>Region<th colspan="2">Area
          <tr><td rowspan="2">North<td colspan="2">Coast
          <tr><td>Port<td><table><tr><td>Bay</table></table>
          <div role="grid"><div role="row"><div role="gridcell">OK<input data-testid="note">
            <span role="textbox">private</span><textarea>private</textarea><span hidden>hidden</span>
            <span role="searchbox">private</span><span role="combobox">private</span>
            <span role="spinbutton">private</span></div></div></div>
          <div role="table"><div role="row"><span role="cell">One</span></div></div>
          <table><caption>Log</caption><thead><tr><td>ID<td>Notes</thead>
          <tbody>${Array.from({ length: 150 }, (_, i) => `<tr><td>${i + 1}<td>${"note ".repeat(36)}`).join("")}</tbody></table>`);
      if (read && path.startsWith("/popup/probe/")) {
        popupRequests.push(path);
        const script = path.endsWith("/shared.js") ? 'onconnect=e=>e.ports[0].postMessage("started")'
          : path.endsWith("/worker.js") ? 'postMessage("started")' : "";
        return new Response(script, { headers: { "Content-Type": "application/javascript" } });
      }
      if (read && path === "/popup" && query.has("flow")) {
        const peer = `http://127.0.0.1:${number("port", server.port ?? 0)}`;
        return page("Sign in", `
          <button data-testid="open">Continue</button>
          <button data-testid="finish">Finish</button>
          <output id="status"></output>
          <script>
            const statusLine = document.getElementById("status");
            const peer = "${peer}";
            let child;
            get("open").onclick = () => {
              child = open(peer + "/popup/identity?port=" + location.port, "_blank", "width=320,height=240");
              statusLine.textContent = child ? "Live handle" : "Refused";
              if (child) {
                if (location.search.includes("flow=probe")) {
                  const outcome = request => request.then(() => "allowed", () => "blocked");
                  const blocked = peer + "/popup/probe/forbidden";
                  Promise.all([
                    outcome(child.fetch(location.origin + "/popup/probe/allowed")),
                    outcome(child.fetch(blocked, {mode:"no-cors"})),
                    outcome(fetch(blocked, {mode:"no-cors"}))
                  ]).then(results => statusLine.textContent += " " + results.join(" "));
                  const base = location.origin + "/popup/probe/";
                  const attempt = async (kind, start) => {
                    statusLine.textContent += " trying-" + kind;
                    let outcome;
                    try { outcome = await start(); } catch (error) { outcome = error.name; }
                    statusLine.textContent += " " + kind + "=" + outcome;
                    return [kind, outcome];
                  };
                  const watch = worker => new Promise(resolve => {
                    const channel = worker.port || worker;
                    const timer = setTimeout(() => {
                      if (worker.port) worker.port.close();
                      else worker.terminate();
                      resolve("stopped-without-start");
                    }, 750);
                    worker.onerror = () => { clearTimeout(timer); resolve("error"); };
                    channel.onmessage = e => { clearTimeout(timer); resolve(e.data); };
                  });
                  window.workerResults = Promise.all([
                    attempt("dedicated", () => watch(new child.Worker(base + "worker.js"))),
                    attempt("shared", () => watch(new child.SharedWorker(base + "shared.js"))),
                    attempt("service", async () => {
                      await child.navigator.serviceWorker.register(base + "sw.js");
                      return "registered";
                    })
                  ]);
                  child.open(location.origin + "/popup/probe/nested");
                }
                const timer = setInterval(() => {
                  if (child.closed) {
                    clearInterval(timer);
                    statusLine.textContent += " closed";
                  }
                }, 10);
              }
            };
            onmessage = e => {
              if (e.source === child && e.origin === peer) statusLine.textContent += " " + e.data;
            };
            get("finish").onclick = () => child.postMessage("done", peer);
          </script>`);
      }
      if (read && path === "/popup/identity") {
        popupVisits++;
        await opts.popupResponse;
        return page("Identity", `
          <script>
            const parentOrigin = "http://127.0.0.1:${number("port", 0)}";
            const safe = typeof print === "undefined" &&
              typeof HTMLVideoElement.prototype.requestPictureInPicture === "undefined" &&
              typeof showOpenFilePicker === "undefined" && Notification.permission === "denied";
            document.body.append(safe ? "Protected" : "Unprotected");
            onmessage = e => {
              if (e.source === opener && e.origin === parentOrigin && e.data === "done") close();
            };
            opener?.postMessage(safe ? "Signed in" : "Unprotected", parentOrigin);
          </script>`);
      }
      const site = routes.find((route) => route.path === path);
      if (read && site) {
        const content = await Bun.file(import.meta.dir + path + ".html").text();
        if (path === "/canvas" && query.has("popup"))
          return page(site.purpose, content + `<script>
            canvas.addEventListener("click", () => { if (hits) window.open("/article"); });
          </script>`);
        if (path === "/canvas" && query.has("points"))
          return page(site.purpose, content + `
            <button data-testid="button">Send</button><output id="events"></output>
            <script>
              canvas.style.cssText = "width:240px;height:120px;padding:4px;border:8px solid;display:block";
              const shape = new URLSearchParams(location.search).get("shape");
              if (shape === "parent") canvas.parentElement.style.transform = "skewX(5deg)";
              if (shape === "slot") {
                const host = document.createElement("div");
                canvas.replaceWith(host);
                host.append(canvas);
                host.attachShadow({mode:"open"}).innerHTML = '<div style="transform:rotate(180deg)"><slot></slot></div>';
              }
              if (shape === "zoom") canvas.style.zoom = "1.5";
              if (shape === "rotate") canvas.style.rotate = "180deg";
              if (shape === "flip") canvas.style.scale = "-1 1";
              if (shape === "matrix") canvas.style.transform = "rotate(180deg)";
              if (shape === "scale") canvas.style.transform = "scale(2)";
              if (shape === "translate") canvas.style.transform = "translate(18px, -10px)";
              if (shape === "identity") Object.assign(canvas.style, {translate:"18px -10px", rotate:"0deg", scale:"1"});
              if (shape === "review") canvas.setAttribute("aria-label", "Send");
              document.addEventListener("pointerdown", e => {
                document.querySelector("#events").textContent += e.target.localName + " " + Math.round(e.offsetX*10)/10 + "," + Math.round(e.offsetY) + " ";
              });
              canvas.onpointermove = e => {
                if (e.offsetX < 160) return;
                if (e.offsetY < 20) return canvas.style.marginLeft = "4px";
                if (e.offsetY < 30) return canvas.style.transform = "translateY(4px)";
                if (e.offsetY > 80) return canvas.style.width = "120px";
                const cover = document.createElement("div");
                cover.style.cssText = "position:fixed;width:20px;height:20px;left:" + (e.clientX-10) + "px;top:" + (e.clientY-10) + "px";
                document.body.append(cover);
              };
            </script>`);
        if (path === "/media" && query.has("controls"))
          return page(site.purpose, content + `
            <label>Volume <input data-testid="volume" type="range" min="0" max="100" step="5"></label>
            <player-controls></player-controls><output id="events"></output>
            <script>
              const guard = new URLSearchParams(location.search).get("guard");
              if (guard === "readonly") get("volume").readOnly = true;
              if (guard === "disabled") get("volume").setAttribute("aria-disabled", "true");
              if (guard === "readonly" || guard === "disabled")
                get("volume").onfocus = () => document.querySelector("#events").textContent += "focused ";
              if (guard === "redirect") get("volume").onfocus = () => get("clipboard").focus();
              if (guard === "locked") get("volume").onfocus = () => get("volume").readOnly = true;
              document.querySelector("player-controls").attachShadow({mode:"open"}).innerHTML =
                '<button data-testid="custom">Custom play</button>';
              for (const type of ["input", "change"])
                get("volume").addEventListener(type, e => document.querySelector("#events").textContent += type + "=" + e.target.value + " ");
              get("clipboard").oninput = e => document.querySelector("#events").textContent += "text length=" + e.target.value.length;
            </script>`);
        return page(site.purpose, content);
      }

      if (read && path === "/drafts/edition") {
        return new Response(crypto.randomUUID(), {
          headers: { "Cache-Control": "private, max-age=600" },
        });
      }
      if (read && path === "/drafts/editor.js") {
        return new Response(
          "const id = crypto.randomUUID(); onconnect = e => e.ports[0].postMessage(id);",
          { headers: { "Content-Type": "text/javascript" } },
        );
      }
      if (path.startsWith("/auth/")) {
        const cookie = new Bun.CookieMap(req.headers.get("cookie") ?? "");
        const token = cookie.get("fixture") ?? "";
        const redirect = (location: string, value: string) =>
          new Response(null, {
            status: 303,
            headers: {
              location,
              "Set-Cookie": `fixture=${value}; Path=/auth; HttpOnly; SameSite=Strict`,
            },
          });
        if (!read && path === "/auth/login") {
          const fields = await req.formData();
          const user = fields.get("username");
          if (
            (user !== "member" && user !== "admin") ||
            fields.get("password") !== user + "-test"
          ) {
            return Response.redirect("/auth?error=1", 303);
          }
          const id = crypto.randomUUID();
          sessions.set(id, { user, expiresAt: Date.now() + number("ttl", 60_000) });
          return redirect("/auth/account", id);
        }
        if (!read && path === "/auth/logout") {
          sessions.delete(token);
          return redirect("/auth", "; Max-Age=0");
        }
        if (read && (path === "/auth/account" || path === "/auth/admin")) {
          const session = sessions.get(token);
          if (!session || session.expiresAt <= Date.now()) {
            sessions.delete(token);
            return Response.redirect("/auth", 303);
          }
          const { user } = session;
          if (path === "/auth/admin" && user !== "admin") return bad("Admin required", 403);
          return page(
            path === "/auth/admin" ? "Station controls" : "My account",
            `
            <p data-testid="identity">Signed in as ${user}</p>
            <p data-testid="private-note">${user === "admin" ? "West sensor budget: 72" : "My survey count: 19"}</p>
            <a data-testid="admin" href="/auth/admin">Station controls</a>
            <form data-testid="logout" method="post" action="/auth/logout"><button data-testid="sign-out">Sign out</button></form>`,
          );
        }
      }

      if (path === "/shop/api/orders") {
        if (read) return json(orders);
        const { items } = await req.json();
        if (
          !Array.isArray(items) ||
          !items.length ||
          !items.every((i) => i === "book" || i === "pen")
        )
          return bad("Invalid cart");
        const order = { id: "order-" + (orders.length + 1), items };
        orders.push(order);
        return json(order, { status: 201 });
      }
      if (read && path === "/booking/api/bookings") return json(bookings);
      if (!read && (path === "/booking/api/hold" || path === "/booking/api/bookings")) {
        if (path === "/booking/api/bookings") bookingAttempts++;
        const drop = query.get("drop") === "1";
        const { slot, holdId } = await req.json();
        if (slot !== "09:00" && slot !== "10:00") return bad("Invalid slot");
        if (bookings.some((b) => b.slot === slot)) return bad("Already booked", 409);
        const hold = holds.get(slot);
        const active = hold && hold.expiresAt > Date.now();
        if (path === "/booking/api/hold") {
          if (active) return bad("Already held", 409);
          const next = { id: "hold-" + ++nextHold, expiresAt: Date.now() + number("ttl", 15_000) };
          holds.set(slot, next);
          // Bun can replay a POST on a reused hold connection even after receiving headers.
          return drop ? json(next, { headers: { Connection: "close" } }) : json(next);
        }
        if (!active || hold.id !== holdId) return bad("Missing or expired hold", 409);
        const booking = { id: "booking-" + (bookings.length + 1), slot };
        bookings.push(booking);
        holds.delete(slot);
        if (!drop) return json(booking, { status: 201 });
        // Start the response so browsers won't retry, then drop it before sending the result.
        server.timeout(req, 1);
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
        });
        return new Response(body, { headers: { "Content-Type": "application/json" } });
      }
      if (path === "/collab/api/record") {
        if (read) return json(record);
        const { text, version } = await req.json();
        if (version !== record.version) return json(record, { status: 409 });
        if (typeof text !== "string" || !text.trim()) return bad("Empty text");
        record = { text, version: version + 1 };
        return json(record);
      }
      if (!read && path === "/form/api/register") {
        const { name, email, workshop } = await req.json();
        if (!name?.trim() || !email?.includes("@") || !["birds", "plants"].includes(workshop))
          return bad("Invalid registration");
        return json({ id: "registration-" + ++confirmations }, { status: 201 });
      }
      if (!read && path === "/files/api/upload") {
        const fields = await req.formData();
        const files = fields.getAll("files");
        const results = [];
        for (const [index, file] of files.entries()) {
          if (!(file instanceof File)) return bad("File required");
          const hash = new Bun.CryptoHasher("sha256")
            .update(await file.arrayBuffer())
            .digest("hex");
          results.push({ name: file.name ?? fields.get("empty-" + index), size: file.size, hash });
        }
        return json(results);
      }
      if (read && path === "/exports/report.bin") {
        return new Response(new Uint8Array(5_000_000).fill(42), {
          headers: { "Content-Disposition": 'attachment; filename="report.bin"' },
        });
      }
      if (read && path === "/files/small.txt") return new Response("North pier, sample 42\n");
      if (read && (path === "/files/large.bin" || path === "/files/attachment.txt")) {
        const large = path.endsWith(".bin");
        return new Response(large ? new Uint8Array(2 ** 20).fill(42) : "Station report\n", {
          headers: {
            "Content-Disposition": `attachment; filename="${large ? "large.bin" : "attachment.txt"}"`,
          },
        });
      }
      if (read && path === "/scroll/api/items") {
        if (opts.scrollDelayMs) await Bun.sleep(opts.scrollDelayMs);
        const start = number("page", 1);
        return json(Array.from({ length: 25 }, (_, i) => (start - 1) * 25 + i + 1));
      }
      if (read && path === "/media/tone.wav") return tone();
      if (read && path === "/slow/api/delay") {
        server.timeout(req, 0);
        const ms = number("ms", 1000);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          req.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return json({ ms });
      }
      if (read && path === "/slow/api/never") {
        server.timeout(req, 0);
        return waitForDisconnect(req);
      }
      if (read && path === "/slow/api/flaky") {
        const key = query.get("key") ?? "default";
        const attempt = (attempts.get(key) ?? 0) + 1;
        attempts.set(key, attempt);
        return json({ attempt }, { status: attempt <= number("failures", 2) ? 503 : 200 });
      }
      if (read && path === "/slow/api/error") return bad("Synthetic failure", 500);
      return bad("Not found", 404);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    get popupVisits() {
      return popupVisits;
    },
    popupRequests,
    get bookingAttempts() {
      return bookingAttempts;
    },
    async close() {
      await server.stop(true);
    },
  };
}

function waitForDisconnect(req: Request) {
  return new Promise<Response>((resolve) => {
    req.signal.addEventListener("abort", () => resolve(new Response(null)), { once: true });
  });
}

if (import.meta.main) console.log((await startFixtureServer()).url);
