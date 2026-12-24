// Runs the REST Pack in a real Cribl against the mock. Each test guards one promise the Pack makes.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { install, received, run, sleep, start, stop } from "./cribl";

setDefaultTimeout(170_000);

const T0 = 1_766_534_400;
const windows = [1, 2, 3].map((n): [number, number] => [T0 + (n - 1) * 300, T0 + n * 300]);
const all = Array.from({ length: 270 }, (_, i) => `N${i}`).sort();

let tables: string[] = [];
let output: any[] = [];

beforeAll(async () => {
  const url = await start();
  await install("e2e_rest", ({ vars, jobs }) => {
    vars.vct_servicenow_url.value = `'${url}'`;
    vars.vct_servicenow_user.value = "'reader'";
    vars.vct_servicenow_password.value = "secret";
    vars.vct_servicenow_page_size.value = "40";
    tables = Object.keys(jobs).map((name) => name.replace("vct_in_servicenow_", ""));
  });
  await install("e2e_settings", ({ vars, jobs }) => {
    vars.vct_servicenow_url.value = `'${url}'`;
    vars.vct_servicenow_user.value = "'reader'";
    vars.vct_servicenow_password.value = "secret";
    vars.vct_enable_splunk_fields.value = "false";
    const { conf } = jobs.vct_in_servicenow_incident.collector;
    const settings = { table: "incident", time: "sys_updated_on", include: "number,state,description", exclude: "dv_number, description", filter: "state=2^number=N4" };
    conf.discovery.manualDiscoverResult = JSON.stringify({ items: [settings] });
  });
  await run("e2e_settings", "vct_in_servicenow_incident", ...windows[0]);
  // Cribl runs 10 jobs at once by default.
  const waiting = [...tables];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let table; (table = waiting.shift()); ) {
      for (const [from, to] of windows) await run("e2e_rest", `vct_in_servicenow_${table}`, from, to);
    }
  }));
  for (let last = -1; output.length !== last; ) {
    last = output.length;
    await sleep(3000);
    output = await received();
  }
});
afterAll(stop);

const sent = (table: string) => output.filter((e) => e.sourcetype === `snow:${table}`);
const field = (e: any, name: string) => e.event.match(new RegExp(`(?:^|,)${name}="([^"]*)"`))?.[1];
const numbers = (table: string) => sent(table).map((e) => field(e, "number")).sort();

// The mock lets three records share each time, fails a page of change_request once, and stops halfway a page of change_task.
test("each of the 23 inputs brings every record of its table once", () => {
  expect(tables.length).toBe(23);
  for (const table of tables.filter((name) => name !== "problem")) expect([table, numbers(table)]).toEqual([table, all]);
});

test("records that change while pages are read are not lost, and the change arrives too", () => {
  const versions = sent("problem").map((e) => `${field(e, "number")} ${field(e, "sys_updated_on")}`);
  expect(new Set(versions).size).toBe(versions.length);
  expect([...new Set(numbers("problem"))]).toEqual(all);
  for (let i = 0; i < 5; i++) expect(versions).toContain(`N${i} 2025-12-24 00:10:5${i}`);
});

test("an event looks like one of the Splunk add-on", () => {
  const event = (table: string) => sent(table).find((e) => field(e, "number") === "N4");
  const time = "2025-12-24 00:00:10";
  const id = (4 * 7919).toString(16).padStart(32, "0");
  const url = "http://127.0.0.1:3000";
  expect(event("incident")).toMatchObject({ host: url, source: url, index: "main" });
  expect(Number(event("incident").time)).toBe(T0 + 10);
  expect(event("incident").event).toBe(
    `endpoint="${url}",number="N4",dv_number="N4",state="2",dv_state="In Progress",dv_description="He said no",` +
    `time_of_event="2025-12-23 23:59:10",dv_time_of_event="2025-12-23 23:59:10",sys_created_on="${time}",` +
    `dv_sys_created_on="${time}",sys_updated_on="${time}",dv_sys_updated_on="${time}",sys_id="${id}",dv_sys_id="${id}"`,
  );
  expect(Number(event("em_event").time)).toBe(T0 - 50);
});

test("the settings line picks records and fields, and the output can be JSON", () => {
  const events = output.filter((e) => e.fields?.datatype === "snow:incident" && !e.sourcetype);
  expect(events.length).toBe(1);
  expect(JSON.parse(events[0].event)).toEqual({
    number: "N4", state: "2", dv_state: "In Progress", dv_description: 'He said "no"',
    sys_updated_on: "2025-12-24 00:00:10", dv_sys_updated_on: "2025-12-24 00:00:10",
    sys_id: (4 * 7919).toString(16).padStart(32, "0"), dv_sys_id: (4 * 7919).toString(16).padStart(32, "0"),
  });
});
