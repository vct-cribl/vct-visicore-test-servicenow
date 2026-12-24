# ServiceNow test bench for Cribl Packs

End-to-end tests that run the [REST Pack][rest] and the [Database Pack][database] in a real Cribl Stream. They prove that
the Packs collect every record once and write the same events as the Splunk Add-on for ServiceNow.

| Folder | What it holds |
| --- | --- |
| `mock/` | A small ServiceNow Table API |
| `e2e/` | The tests |

## Installation

Install [Bun](https://bun.sh), and Docker or Apple's `container`. There are no packages to install.

## Usage

### Run the tests

Each Pack has its own test file. A run takes under a minute. The tests read the Pack from `PACK_DIR`.

```bash
git clone https://github.com/vct-cribl/vct-visicore-stream-servicenow-rest-io pack
bun test e2e/rest
```

For the Database Pack, clone that one and run `bun test e2e/database`. It also starts MariaDB, PostgreSQL and SQL Server,
which need about 6 GB of memory.

| Variable | Default | Use |
| --- | --- | --- |
| `PACK_DIR` | `pack` in this repository | The Pack to test |
| `CRIBL_VERSION` | `4.21.2` | The Cribl version to test |
| `CRIBL_PORT` | `19000` | The local port. Use a different one for each run at the same time |
| `CONTAINER_CLI` | `container` on macOS, else `docker` | The container tool |

### What the tests guard

#### REST Pack

| Test | Catches |
| --- | --- |
| Every record once, all 23 inputs | A wrong table or time field. Records lost or repeated after a failed or a slow page, or when they share a time |
| Records that change during a run | Records lost when others move while pages are read |
| Splunk event | A format that the add-on's field extractions would not read |
| Settings line | A filter, an included or an excluded field that has no effect, and broken JSON output |

#### Database Pack

| Test | Catches |
| --- | --- |
| Four runs, on each database | Records that are sent again, long records that are cut, and times that shift because the Worker is not in UTC |
| All 23 inputs | A wrong table or time field |

Add a test only for a new promise a Pack makes.

### What the mock does

`GET /api/now/table/{table}` answers for any table name with the same 270 records. It reads `sysparm_query`,
`sysparm_limit` and `sysparm_fields`, and needs the user `reader` with the password `secret`. The query can use `=`, `<`,
`>`, `^`, `^NQ` and `^ORDERBY`.

| Table | Special case |
| --- | --- |
| `problem` | The first requests each change a record that was read already |
| `change_request` | The third request fails |
| `change_task` | The second answer stops halfway for 14 seconds |

### What this does not prove

The mock and the sample databases prove the logic of the Packs, not how a live ServiceNow behaves. When the real API
refuses something, make the mock refuse it too.

## Contributing

Open a pull request. The tests run on every one, on the oldest and the newest supported Cribl version.

## License

[Apache 2.0](LICENSE)

[rest]: https://github.com/vct-cribl/vct-visicore-stream-servicenow-rest-io
[database]: https://github.com/vct-cribl/vct-visicore-stream-servicenow-database-io
