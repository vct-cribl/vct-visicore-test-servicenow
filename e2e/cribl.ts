// Runs a real Cribl Stream in a container, with the mock and the Destination beside it. Works with Docker and with Apple's
// `container`.
import { $ } from "bun";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = process.env.CONTAINER_CLI ?? (process.platform === "darwin" ? "container" : "docker");
const version = process.env.CRIBL_VERSION ?? "4.21.2";
const port = Number(process.env.CRIBL_PORT ?? 19000);
const cribl = `servicenow-e2e-cribl-${port}`;
const root = join(import.meta.dir, "..");
const source = process.env.PACK_DIR ?? join(root, "pack");
const databases = new Set<string>();
let token = "";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function api(method: string, path: string, body?: unknown): Promise<any> {
  const file = body instanceof Uint8Array;
  const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      "Content-Type": file ? "application/octet-stream" : "application/json",
    },
    body: file ? new Blob([body as Uint8Array<ArrayBuffer>]) : body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

async function until(what: string, check: () => Promise<unknown>, tries = 80) {
  for (let i = 0; i < tries; i++) {
    if (await check().catch(() => false)) return;
    await sleep(500);
  }
  throw new Error(`Timed out: ${what}`);
}

/** Starts Cribl, the mock and the Destination. Returns the URL of the mock, as Cribl reaches it. */
export async function start(env: Record<string, string> = {}): Promise<string> {
  await $`${cli} rm -f ${cribl}`.quiet().nothrow();
  const variables = Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
  await $`${cli} run -d --name ${cribl} -m 3G ${cli === "docker" ? "--cpus" : "-c"} 3 ${variables} -p 127.0.0.1:${port}:9000 docker.io/cribl/cribl:${version}`.quiet();
  await until("Cribl login", async () => {
    token = (await api("POST", "/auth/login", { username: "admin", password: "admin" })).token;
    return token;
  });
  for (const file of ["e2e/sink.js", "mock/servicenow.js"]) {
    const target = `/tmp/${file.split("/")[1]}`;
    await $`${cli} cp ${join(root, file)} ${cribl}:${target}`.quiet();
    await $`${cli} exec -d ${cribl} /opt/cribl/bin/cribl node ${target}`.quiet();
  }
  const sink = {
    id: "sink", type: "splunk_hec", loadBalanced: false, url: "http://127.0.0.1:18088/services/collector/event",
    authType: "manual", token: "test", compress: false, flushPeriodSec: 1, nextQueue: "indexQueue", tcpRouting: "nowhere",
    systemFields: [], onBackpressure: "block",
  };
  await until("Destination API", () => api("POST", "/system/outputs", sink).then(() => true));
  await api("PATCH", "/system/outputs/default", { id: "default", type: "default", defaultId: "sink" });
  return "http://127.0.0.1:3000";
}

export async function stop() {
  for (const name of [cribl, ...databases]) await $`${cli} rm -f ${name}`.quiet().nothrow();
}

const password = "Passw0rd-test";
const kinds = {
  mysql: {
    image: "docker.io/library/mariadb:11.4",
    options: ["-m", "1G", "-e", `MARIADB_ROOT_PASSWORD=${password}`, "-e", "MARIADB_DATABASE=snow"],
    client: ["mariadb", "-uroot", `-p${password}`, "snow"],
    url: (ip: string) => `mysql://root:${password}@${ip}:3306/snow`,
  },
  postgres: {
    image: "docker.io/library/postgres:17",
    options: ["-m", "1G", "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=snow"],
    client: ["psql", "-q", "-h", "127.0.0.1", "-U", "postgres", "-d", "snow", "-v", "ON_ERROR_STOP=1"],
    url: (ip: string) => `postgresql://postgres:${password}@${ip}:5432/snow`,
  },
  sqlserver: {
    image: "mcr.microsoft.com/mssql/server:2022-latest",
    options: ["-m", "4G", "--platform", "linux/amd64", "-e", "ACCEPT_EULA=Y", "-e", `MSSQL_SA_PASSWORD=${password}`],
    client: ["/opt/mssql-tools18/bin/sqlcmd", "-C", "-b", "-S", "localhost", "-U", "sa", "-P", password],
    url: (ip: string) => `Server=${ip},1433;Database=master;User Id=sa;Password=${password};trustServerCertificate=true;`,
  },
};
export type Kind = keyof typeof kinds;

/** Starts a database and runs the statements in it. Returns the connection string. */
export async function database(kind: Kind, statements: string[]): Promise<string> {
  const { image, options, client, url } = kinds[kind];
  const name = `servicenow-e2e-${kind}-${port}`;
  databases.add(name);
  await $`${cli} rm -f ${name}`.quiet().nothrow();
  await $`${cli} run -d --name ${name} ${options} ${image}`.quiet();
  const query = (text: string) => $`${cli} exec -i ${name} ${client} < ${new Response(text)}`.quiet();
  await until(`${kind} login`, () => query("SELECT 1;\n").then(() => true), 120);
  await query(statements.map((statement) => `${statement};\n`).join(""));
  const text = JSON.stringify(JSON.parse(await $`${cli} inspect ${name}`.text()));
  return url(text.match(/"(?:ipv4Address|address|IPAddress)":"(\d+\.\d+\.\d+\.\d+)/)![1]);
}

export type Pack = { vars: Record<string, any>; jobs: Record<string, any> };

/** Installs the Pack under its own id, so every scenario has its own saved state. */
export async function install(id: string, change: (pack: Pack) => void) {
  const dir = mkdtempSync(join(tmpdir(), "servicenow-pack-"));
  await $`cp -R ${["default", "data", "package.json"].map((path) => join(source, path))} ${dir}`;
  const file = (key: string) => join(dir, "default", `${key}.yml`);
  const read = async (key: string) => Bun.YAML.parse(await Bun.file(file(key)).text()) as Record<string, any>;
  const pack: Pack = { vars: await read("vars"), jobs: await read("jobs") };
  change(pack);
  for (const [key, content] of Object.entries(pack)) writeFileSync(file(key), JSON.stringify(content));
  await $`tar -czf ${dir}.crbl -C ${dir} .`;
  const upload = await api("PUT", `/packs?filename=${id}.crbl`, new Uint8Array(await Bun.file(`${dir}.crbl`).arrayBuffer()));
  await api("POST", "/packs", { id, source: upload.source });
  await $`rm -rf ${dir} ${dir}.crbl`;
}

/** One full run over a fixed window. */
export async function run(pack: string, job: string, earliest: number, latest: number) {
  const saved = (await api("GET", `/p/${pack}/lib/jobs/${job}`)).items[0];
  const settings = { ...saved.schedule.run, mode: "run", timeRangeType: "absolute", earliest, latest };
  const started = (await api("POST", `/p/${pack}/jobs`, { ...saved, run: settings })).items[0];
  await until(`${pack} ${job}`, async () => {
    const info = (await api("GET", `/jobs/${started.id ?? started}`)).items[0];
    return ["finished", "failed"].includes(info.status.state);
  }, 120);
  // Cribl can save the state up to about a second after the run finishes. Scheduled runs are further apart than that.
  await sleep(1500);
}

/** Everything the Destination has sent, as Splunk HEC would receive it. */
export async function received(): Promise<any[]> {
  const text = await $`${cli} exec ${cribl} curl -sS http://127.0.0.1:18088/`.text();
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
