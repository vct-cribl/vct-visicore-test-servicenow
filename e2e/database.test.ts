// Runs the Database Pack in a real Cribl against MariaDB, PostgreSQL and SQL Server. Each test guards one promise the Pack
// makes. The Worker is not in UTC, because some database drivers then shift the times.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { api, database, install, received, run, sleep, start, stop, type Kind } from "./cribl";

setDefaultTimeout(170_000);

const T0 = 1_766_534_400;
const text = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
// 90 records in 15 minutes. Three share each time.
const all = Array.from({ length: 90 }, (_, i) => `N${i}`).sort();
const long = `He said "no". ${"x".repeat(60_000)}`;
// Every run looks back to the start, so only the saved state keeps it from sending a record again.
const windows: [number, number][] = [1, 2, 3, 3].map((n) => [T0, T0 + n * 300]);

const seconds: Record<Kind, string> = {
  mysql: "TIMESTAMPDIFF(SECOND, '1970-01-01', ?)",
  postgres: "CAST(EXTRACT(EPOCH FROM ?) AS BIGINT)",
  sqlserver: "DATEDIFF_BIG(SECOND, '1970-01-01', ?)",
};
const kinds = Object.keys(seconds) as Kind[];

let tables: string[] = [];
let output: any[] = [];

/** One database has every table. For the others, two are enough to prove the query. */
const tablesOf = (kind: Kind) => (kind === "mysql" ? tables : ["incident", "em_event"]);

function fill(kind: Kind, names: string[]): string[] {
  const time = kind === "postgres" ? "TIMESTAMP" : "DATETIME";
  const type = kind === "sqlserver" ? "VARCHAR(MAX)" : "TEXT";
  const repeat = kind === "sqlserver" ? "REPLICATE(CAST('x' AS VARCHAR(MAX)), 60000)" : "REPEAT('x', 60000)";
  const rows = Array.from({ length: 90 }, (_, i) => {
    const at = T0 + Math.floor(i / 3) * 30;
    const words = i === 4 ? `CONCAT('He said "no". ', ${repeat})` : "'short'";
    return `('${((i * 37) % 90).toString(16).padStart(32, "0")}','N${i}',NULL,${words},'${text(at - 60)}','${text(at)}','${text(at)}')`;
  });
  return names.flatMap((name) => [
    `CREATE TABLE ${name} (sys_id CHAR(32) PRIMARY KEY, number VARCHAR(40), assigned_to CHAR(32), description ${type}, time_of_event ${time}, sys_created_on ${time}, sys_updated_on ${time})`,
    `INSERT INTO ${name} VALUES ${rows.join(",\n")}`,
  ]);
}

beforeAll(async () => {
  const names = Object.keys(Bun.YAML.parse(await Bun.file(`${process.env.PACK_DIR ?? "pack"}/default/jobs.yml`).text()) as object);
  tables = names.map((name) => name.replace("vct_in_servicenow_db_", ""));
  const [, ...urls] = await Promise.all([start({ TZ: "America/Chicago" }), ...kinds.map((kind) => database(kind, fill(kind, tablesOf(kind))))]);
  for (const [i, kind] of kinds.entries()) {
    await install(`e2e_${kind}`, ({ vars, jobs }) => {
      vars.vct_servicenow_db_seconds.value = `\`${seconds[kind]}\``;
      for (const { input } of Object.values(jobs)) input.metadata.push({ name: "kind", value: `'${kind}'` });
    });
    const path = `/p/e2e_${kind}/lib/database-connections/vct_servicenow`;
    const connection = (await api("GET", path)).items[0];
    await api("PATCH", path, { ...connection, databaseType: kind, connectionString: urls[i] });
  }
  const waiting = kinds.flatMap((kind) => tablesOf(kind).map((table) => [kind, table]));
  // Cribl runs 10 jobs at once by default.
  await Promise.all(Array.from({ length: 9 }, async () => {
    for (let next; (next = waiting.shift()); ) {
      const [kind, table] = next;
      for (const [from, to] of table === "incident" ? windows : windows.slice(-1)) {
        await run(`e2e_${kind}`, `vct_in_servicenow_db_${table}`, from, to);
      }
    }
  }));
  for (let last = -1; output.length !== last; ) {
    last = output.length;
    await sleep(3000);
    output = await received();
  }
});
afterAll(stop);

const sent = (kind: Kind, table: string) => output.filter((e) => e.fields.kind === kind && e.sourcetype === `snow:${table}`);
const field = (e: any, name: string) => e.event.match(new RegExp(`(?:^|,)${name}="([^"]*)"`))?.[1];
const numbers = (kind: Kind, table: string) => sent(kind, table).map((e) => field(e, "number")).sort();

for (const kind of kinds) {
  test(`${kind}: four runs over the same table bring every record once, with the right times`, () => {
    expect(numbers(kind, "incident")).toEqual(all);
    const event = sent(kind, "incident").find((e) => field(e, "number") === "N4");
    const url = "https://example.service-now.com";
    expect(event).toMatchObject({ host: url, source: url, index: "main" });
    expect(Number(event.time)).toBe(T0 + 30);
    expect(event.event).toBe(
      `endpoint="${url}",sys_id="${((4 * 37) % 90).toString(16).padStart(32, "0")}",number="N4",assigned_to="",` +
      `time_of_event="${text(T0 - 30)}",sys_created_on="${text(T0 + 30)}",sys_updated_on="${text(T0 + 30)}"`,
    );
    const late = sent(kind, "em_event").find((e) => field(e, "number") === "N4");
    expect(Number(late.time)).toBe(T0 - 30);
    expect(field(late, "description")).toBe(long.replaceAll('"', ""));
  });
}

test("each of the 23 inputs reads its own table", () => {
  expect(tables.length).toBe(23);
  for (const table of tables) expect([table, numbers("mysql", table)]).toEqual([table, all]);
});
