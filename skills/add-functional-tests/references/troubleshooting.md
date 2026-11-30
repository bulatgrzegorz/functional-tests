# Troubleshooting

Look a failure up by where it shows. Fix the wiring, never the evidence (SKILL.md step 9).

## Machine

- **Memory**: Elasticsearch, SQL Server, EventStoreDB and the like want 1-2 GB each, and a 2 GB Podman or Docker VM
  OOM-kills them (a container exits with 137). Container mode adds every first-party service as a container (about
  200 MB each): give the VM about 6 GB (`podman machine stop; podman machine set --memory 6144; podman machine start`). Test runs need little: cap heavy containers in
  `ApiFixture.ConfigureBuilder` with `WithEnvironment` (the last value wins), such as Elasticsearch
  `ES_JAVA_OPTS=-Xms256m -Xmx256m -XX:MaxDirectMemorySize=64m` with `xpack.ml.enabled=false`, SQL Server
  `MSSQL_MEMORY_LIMIT_MB`, Kafka `KAFKA_HEAP_OPTS` (a JVM uses about twice its heap). Otherwise tell the user to give
  the VM more memory.
- **ARM64** (Apple Silicon): check each image has an arm64 variant (`docker manifest inspect`, the registry's tags). An
  amd64-only image under emulation can start and never get ready. Use the vendor's arm64 tag, chosen in the AppHost by
  `RuntimeInformation.OSArchitecture`, or tell the user (SQL Server has none).
- **Node**, if the API's `.csproj` runs npm (`SpaRoot`, an `Exec` of `npm`) or the AppHost runs JS apps: compare
  `node --version` with `engines` in `package.json` and the UI framework CLI's minimum. A container image build that
  fails in `npm run build` is this.
- **Disk**: images and builds add up; under ~5 GB free, tell the user. Container mode leaves the previous API image
  untagged on every run (`docker image prune`).
- **Docker not reachable**: the runtime isn't running; ask the user to start it.
- **Ports 18888-18890 in use**: another process (a dashboard container from another repo is the same and gets
  reused); ask the user to free them.
- **WireMock start hangs, or fails after 3 minutes, under Podman**: Testcontainers 4.17 (keep the reference's 4.16.0
  pin), or a lost port forward (rerun).

## Any mode

| Symptom | Usual cause | Fix |
| --- | --- | --- |
| A resource never healthy, timeout | the API crashed on start: a missing or misnamed config key, a schema not created | read its log in the test output; compare the keys it reads with what `Wire` sets |
| Stuck before `Application started`, no timeout fires | a resource's ready handler (database creation) is blocked, often by a loaded container VM | stop, check the runtime's load, rerun |
| Third-party call gets 404 "no matching mapping" | the stub doesn't match what the API sends, or the call had no `traceparent` (the API's HttpClient not instrumented, a call outside the request's trace) | fix the stub; instrument; background work: test-patterns.md, Calls from background work |
| Message never read | producer not instrumented (Kafka: `BuildWithInstrumentation()`), topic not created, wrong serializer, the trace in another header | dependencies.md, Messaging |
| `Program` is ambiguous | AppHost and API both have a top-level `Program` | `Aliases="apphost"` on the AppHost reference |
| `Program` not found, inaccessible, or CS0718 (a static class) | a namespaced, internal or static `Program` | `WebApplicationFactory<T>` with any public type of the API (`Startup`), and its `using`, in `LocalAppFixture` |
| No API spans in the dashboard; TUnit says it "sent no correlated OpenTelemetry logs" | the API exports gRPC or to an endpoint set in code | opentelemetry.md |
| Startup: circular dependency for `ILoggerFactory` | an OTLP log exporter added in the logging builder | opentelemetry.md |
| `External span cap of 100 reached` | a chatty API | `TUNIT_OTEL_MAX_EXTERNAL_SPANS` (opentelemetry.md) |
| Tests see each other's data | shared keys | `IdGenerator` keys; filter reads by the test's own ids |
| A collision on a unique "number" | a server-generated sequence | test-patterns.md, Server-generated sequences |
| The developer's `aspire run` data is gone after a test run | persistent containers or named volumes shared with the tests | keep the reference's session-only container loop in `ConfigureBuilder` |
| The last test stays "active" for 30-60 s after its last call | the shared fixture's disposal (graceful API shutdown) counts against it | nothing; wait |

## Peers

| Symptom | Usual cause | Fix |
| --- | --- | --- |
| A peer crashes at startup on the tests' empty stores (it runs fine for the developer) | first-run work, such as a seeder that publishes before the host has started its bus | a real bug: report it; a guard marked as a stopgap only to get the rest verified |
| 401 from a peer, but not from the API | the peer validates against a fixed `localhost:<port>` authority, and the tests give projects random ports | the identity service's endpoint as the authority on every service (peers-and-auth.md) |
| A peer's 400 while arranging data | the test's data breaks its rules (column length, a unique name) | fit the data to the peer's model |
| A peer logs "could not resolve type" for another service's message; a read model sometimes never updates | the services share one queue for a message type they all handle (a shared internal-command type under conventional routing): competing consumers | a real bug: report it (it only shows with the whole product running) |
| Wolverine moves a message the test published to `wolverine-dead-letter-queue` | no AMQP `type` property, or the handler threw (the dead letter's headers carry `exception-message`) | dependencies.md, Wolverine row; read the dead letter through RabbitMQ's management API |

## InProcess only

| Symptom | Usual cause | Fix |
| --- | --- | --- |
| 500, a type not found, an `ArgumentNullException` from reflection | the API scans `Assembly.GetEntryAssembly()`, which is the test project | keep the tests; report "InProcess incompatible" and suggest `typeof(<ApiType>).Assembly` |
| The API exits on unknown arguments `--environment=Development`, `--contentRoot=...` | a strict command-line parser gets WebApplicationFactory's host settings | `builder.ConfigureHostConfiguration(c => c.Sources.Clear())` in `LocalAppFixture.CreateHost`; the environment variables already carry them |
| The health wait times out | a health path other than `HealthPath`, or startup work that never finishes | set `HealthPath`; the timeout message says the last status |
| Duplicate-object errors from migrations, startup work running twice | several hosts started by parallel first calls | keep the reference's `StartServer()` in `ApiFixture.InitializeAsync` |
| Background work (consumers, webhook deliveries) never shows in traces | the in-process API was started inside `SuppressInstrumentationScope`, and its hosted services kept it | keep the reference's `StartServer()` outside that scope |
| The last test fails while the API shuts down | background work that doesn't stop cleanly on cancellation | keep the reference's tolerant dispose (it logs the error); report the API's shutdown bug |
| A peer can't reach the API | the API is in memory | InProcess-incompatible for that journey (peers-and-auth.md, ApiFixture) |

## Container only

| Symptom | Usual cause | Fix |
| --- | --- | --- |
| Fails to connect to a host service | inside the container, `localhost` is the container | `host.docker.internal` for host URLs; Kafka's internal endpoint (container-mode.md, Addresses) |
| Never healthy; its log says it listens on `localhost`/`127.0.0.1` or port 5000 | the API ignores the SDK image's `ASPNETCORE_HTTP_PORTS` | `ASPNETCORE_URLS=http://+:8080` or its own listen key (container-mode.md, Ports) |
| Unhealthy, 404 on health, no tables or seed data | it runs in another environment than the project | container-mode.md, Environment |
| `Permission denied` under `/app` | SDK images run as the non-root `app` user | a writable path (`/tmp/...`) in the container branch |
| The image build fails in `npm run build` | the API bundles a SPA and Node is older than its CLI needs | tell the user which Node version it needs (Machine) |
