// A small ServiceNow Table API. A mock server without code cannot answer encoded queries, which this one filters, sorts
// and pages like ServiceNow. It runs inside the Cribl container.
const { createServer } = require("http");

const T0 = 1766534400;
const text = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
const compare = { ">": (a, b) => a > b, "<": (a, b) => a < b, "=": (a, b) => a === b };
const requests = {};

/** 270 records in 15 minutes. Three share each time, and their keys are not in the order of their numbers. */
function records(table) {
  return Array.from({ length: 270 }, (_, i) => {
    let time = T0 + Math.floor(i / 3) * 10;
    // In this table, each of the first 5 requests changes a record that Cribl has read already.
    if (table === "problem" && i < Math.min(requests[table] - 1, 5)) time = T0 + 650 + i;
    return {
      number: `N${i}`,
      state: "2",
      description: 'He said "no"',
      time_of_event: text(time - 60),
      sys_created_on: text(time),
      sys_updated_on: text(time),
      sys_id: ((i * 7919) % 100003).toString(16).padStart(32, "0"),
    };
  });
}

/** Parts joined with ^NQ are separate queries. ORDERBY counts for all of them. */
function find(rows, query) {
  const found = new Set();
  let order = [];
  for (const part of query.split("^NQ")) {
    const terms = part.split("^").filter((term) => {
      if (term.startsWith("ORDERBY")) order = term.slice(7).split(",");
      return !term.startsWith("ORDERBY");
    });
    for (const row of rows) {
      const matches = terms.every((term) => {
        const [, field, operator, value] = term.match(/^(\w+)([<>=])(.*)$/);
        return compare[operator](row[field], value);
      });
      if (matches) found.add(row);
    }
  }
  const key = (row) => order.map((field) => row[field]).join("|");
  return [...found].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

createServer((req, res) => {
  const url = new URL(req.url, "http://mock");
  const table = url.pathname.split("/").pop();
  const query = url.searchParams;
  requests[table] = (requests[table] || 0) + 1;
  res.setHeader("content-type", "application/json");
  const login = Buffer.from((req.headers.authorization || "").slice(6), "base64").toString();
  if (login !== "reader:secret" || query.get("sysparm_display_value") !== "all") {
    res.statusCode = 401;
    return res.end('{"error":{"message":"User Not Authenticated"},"status":"failure"}');
  }
  // In this table, the third request fails.
  if (table === "change_request" && requests[table] === 3) {
    res.statusCode = 404;
    return res.end('{"error":{"message":"Not now"},"status":"failure"}');
  }
  const wanted = (query.get("sysparm_fields") || "").split(",").filter(Boolean);
  const page = find(records(table), query.get("sysparm_query")).slice(0, Number(query.get("sysparm_limit")));
  const label = (name, value) => (name === "state" ? "In Progress" : value);
  const body = JSON.stringify({
    result: page.map((row) => Object.fromEntries(
      Object.entries(row)
        .filter(([name]) => !wanted.length || wanted.includes(name))
        .map(([name, value]) => [name, { display_value: label(name, value), value }]),
    )),
  });
  if (table !== "change_task" || requests[table] !== 2) return res.end(body);
  // In this table, the second answer stops halfway for longer than Cribl waits by default.
  res.write(body.slice(0, body.length / 2));
  setTimeout(() => res.end(body.slice(body.length / 2)), 14000);
}).listen(3000);
