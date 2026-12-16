import { spawn } from "child_process";
import { promises as fs } from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the Dockerfile's CMD with the web and the worker swapped for a
// stand-in, to check the container exits (so Docker restarts it) instead of
// hanging when one of them goes away.

// It logs what happens to it, exits with code 1 when "<name>-crash" appears in
// its folder, and ignores SIGTERM if FAKE_STUBBORN is its name (as the worker
// does once Playwright has a browser open). As "web" it serves HTTP and
// handles SIGTERM like next start: it stops taking new connections and exits
// once open requests are done.
const FAKE = `
const fs = require("fs");
const http = require("http");
const name = process.argv[2];
const dir = process.env.FAKE_DIR;
const log = (event) =>
  fs.appendFileSync(dir + "/events", name + " " + event + " " + process.pid + "\\n");
log("start");
setInterval(() => {
  const file = dir + "/" + name + "-crash";
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
    log("crash");
    process.exit(1);
  }
}, 50);
if (process.env.FAKE_STUBBORN === name) process.on("SIGTERM", () => log("sigterm"));
if (name === "web") {
  const server = http
    .createServer((req, res) => {
      log("request" + req.url);
      if (req.url === "/hang") return;
      if (req.url === "/slow") return setTimeout(() => res.end("slow"), 1000);
      res.end(String(process.pid));
    })
    .listen(Number(process.env.PORT), "127.0.0.1", () => log("listening"));
  let stopping = false;
  process.on("SIGTERM", () => {
    log("sigterm");
    if (stopping) return;
    stopping = true;
    server.close(() => {
      log("exit");
      process.exit(0);
    });
  });
}
`;

type Event = { name: string; event: string; pid: number };

let tmp: string;
let fake: string;
const groups: number[] = [];

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dockerfile-cmd-"));
  fake = path.join(tmp, "fake.js");
  await fs.writeFile(fake, FAKE);
});

afterAll(async () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  await fs.rm(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

const get = (port: number, urlPath = "/") =>
  new Promise<string>((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: urlPath, agent: false, timeout: 3000 },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve(body));
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });

// A request the web never finishes, like the one that kept it from exiting
const holdRequest = (port: number) => {
  const req = http.get({
    host: "127.0.0.1",
    port,
    path: "/hang",
    agent: false,
  });
  req.on("error", () => {});
  return req;
};

// The Dockerfile's CMD, without the database migration
const dockerCmd = async (dir: string) => {
  const dockerfile = await fs.readFile(
    path.join(__dirname, "Dockerfile"),
    "utf8"
  );
  const line = dockerfile.split("\n").find((l) => l.startsWith("CMD ["))!;
  let cmd: string = JSON.parse(line.slice("CMD ".length))[2];
  const swap = (from: string | RegExp, to: string) => {
    const next = cmd.replace(from, to);
    if (next === cmd) throw new Error(`"${from}" isn't in the CMD anymore`);
    cmd = next;
  };
  swap("/data/node_modules/.bin", path.join(__dirname, "node_modules/.bin"));
  swap(/prisma migrate deploy \S+/, "true");
  swap("/data/apps/web", dir);
  swap("/data/apps/worker", dir);
  swap("next start", `node ${fake} web`);
  swap("tsx worker.ts", `node ${fake} worker`);
  return cmd;
};

const startContainer = async (env: object = {}) => {
  const dir = await fs.mkdtemp(path.join(tmp, "run-"));
  const port = await freePort();
  const child = spawn("sh", ["-c", await dockerCmd(dir)], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, FAKE_DIR: dir, PORT: String(port), ...env },
  });
  groups.push(child.pid!);
  const exited = new Promise<number | string>((resolve) =>
    child.on("exit", (code, signal) => resolve(code ?? String(signal)))
  );
  // Resolves to "still running" if the container hasn't exited in time
  const exitWithin = (ms: number) =>
    Promise.race([exited, sleep(ms).then(() => "still running")]);

  const readEvents = async (): Promise<Event[]> =>
    (await fs.readFile(path.join(dir, "events"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, event, pid] = line.split(" ");
        return { name, event, pid: Number(pid) };
      });
  const has = (events: Event[], name: string, event: string) =>
    events.some((e) => e.name === name && e.event === event);
  const waitFor = async (name: string, event: string) => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      if (has(await readEvents(), name, event)) return;
      await sleep(50);
    }
    throw new Error(`${name} never logged "${event}"`);
  };
  const crash = (name: string) =>
    fs.writeFile(path.join(dir, `${name}-crash`), "");

  await waitFor("web", "listening");
  await waitFor("worker", "start");
  return { child, port, exitWithin, readEvents, has, waitFor, crash };
};

describe.concurrent("the Docker CMD", () => {
  it("exits when the worker crashes, even while the web has a request open", async () => {
    const c = await startContainer();
    const hanging = holdRequest(c.port);
    await c.waitFor("web", "request/hang");

    await c.crash("worker");

    expect(await c.exitWithin(5000)).not.toBe("still running");
    hanging.destroy();
  }, 20_000);

  it("exits when the web crashes", async () => {
    const c = await startContainer();

    await c.crash("web");

    expect(await c.exitWithin(5000)).not.toBe("still running");
  }, 20_000);

  it("on docker stop, exits right away when nothing is open", async () => {
    const c = await startContainer();

    c.child.kill("SIGTERM");

    expect(await c.exitWithin(3000)).not.toBe("still running");
  }, 20_000);

  it("on docker stop, lets the web finish a request while the worker holds on, then exits", async () => {
    const c = await startContainer({ FAKE_STUBBORN: "worker" });
    const slow = get(c.port, "/slow");
    await c.waitFor("web", "request/slow");

    c.child.kill("SIGTERM");

    await expect(slow).resolves.toBe("slow");
    expect(await c.exitWithin(5000)).not.toBe("still running");
  }, 20_000);

  it("on docker stop, doesn't wait on a request that never ends", async () => {
    const c = await startContainer();
    const hanging = holdRequest(c.port);
    await c.waitFor("web", "request/hang");

    c.child.kill("SIGTERM");

    expect(await c.exitWithin(5000)).not.toBe("still running");
    hanging.destroy();
  }, 20_000);
});
