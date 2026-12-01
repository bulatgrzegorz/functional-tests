---
name: add-functional-tests
description: Add Aspire + TUnit functional tests to an existing .NET service, modeled on the functional-tests reference repo. Finds the API, the repo's other services it works with, its databases, brokers, caches, UIs and third-party HTTP services (docker-compose first), adds or bumps OpenTelemetry instrumentation, creates or extends an Aspire AppHost and a functional test project (the product's own services run for real, WireMock fakes only third parties, one trace per test, parallel-safe), writes health and happy-path tests, then runs them and fixes the setup until they pass. Use it whenever someone wants functional, end-to-end or integration tests for a .NET API or a multi-service .NET product, an Aspire AppHost or a local `aspire run` setup, or says "add functional tests", even if they don't name Aspire or TUnit.
argument-hint: "[path to the API project]"
---

# Add functional tests to a .NET service

You are porting a proven design into someone else's repo. The design is the **reference repo**: a small order API with
PostgreSQL, Kafka and a third-party HTTP service, plus functional tests that start the same system `aspire run` starts.
The product's own services run for real; only third parties (APIs the team doesn't own) are faked with WireMock. Every
test is its own distributed trace, and the trace is how parallel tests stay apart: WireMock stubs match the test's
trace id, and a test reads only the messages that carry it.

That design is shipped as code to copy and adapt, not as a library, so every team can change it. Copy the reference
files and change only what this service needs. Don't redesign them.

The result in the client repo:

- `<Name>.AppHost`: the whole product (infrastructure, the API, the repo's other services it works with, local-only
  apps). `aspire run` uses it, and so do the tests.
- `<Name>.FunctionalTests`: a TUnit project, an overlay on the AppHost, with health and happy-path tests that pass in all
  three API hosts (`Aspire`, `InProcess`, `Container`), or a reported reason why the API can't run in one of them.
- The API, and every service of the repo the tests cross, instrumented with OpenTelemetry, so the trace goes through
  every call and message.

Keep questions to a minimum. Scan first, ask once, then work through to green tests without stopping.

The references, loaded when a step points at them:

| File | Covers |
| --- | --- |
| [dependencies.md](references/dependencies.md) | each database, broker and third party: AppHost resource, instrumentation, test client |
| [peers-and-auth.md](references/peers-and-auth.md) | first-party peers, `ServiceClient`, a request scoped to one service, every way tests get a token |
| [build-and-solution.md](references/build-and-solution.md) | central packages, analyzers, solutions, VSTest vs MTP, SDK pins, Aspire upgrades, formatting |
| [container-mode.md](references/container-mode.md) | the API and its peers as images: Dockerfile vs SDK publish, ports, environment, addresses, gRPC |
| [opentelemetry.md](references/opentelemetry.md) | instrumenting APIs that already export, or build their own providers |
| [test-patterns.md](references/test-patterns.md) | tenants, restarts, background calls, sequences, readiness, test-only settings, secrets |
| [troubleshooting.md](references/troubleshooting.md) | symptoms by mode, machine limits |

## 1. Load the reference

Always start from the latest reference on GitHub, not from a copy installed with this skill. The patterns keep
changing, and an installed copy can be several versions behind:

```bash
git clone --depth 1 https://github.com/bulatgrzegorz/functional-tests <scratchpad>/functional-tests-reference
# already cloned by an earlier run: git -C <scratchpad>/functional-tests-reference pull --ff-only
git -C <scratchpad>/functional-tests-reference log -1 --format='%h %cd'   # for the report
```

Only if GitHub can't be reached, use the copy two directories above this file (`../../AppHost/AppHost.cs` exists
there), and say in the report that it may be outdated.

Read `README.md`, `AGENTS.md`, and every file under `AppHost/`, `Tests/` and `Api/Program.cs` before you write anything.
The comments in those files explain why each odd line is there (a pinned version, a disabled propagator, an alias).
Keep those lines and their comments when you copy them. Take package versions from the reference `.csproj` files: they
are known to work together.

## 2. Check the machine

- `dotnet --list-sdks`: the AppHost and the tests target the reference's TFM (`net11.0`). If that SDK is missing, stop
  and tell the user what to install. Don't downgrade the stack: that is a different combination nobody has tested. A
  `global.json` that pins an older SDK goes to step 4 (build-and-solution.md, SDK). The API keeps its own TFM.
- `dotnet --list-runtimes`: Aspire mode runs the API and every other .NET resource (peers, migrators, workers) on its
  own runtime. If one is missing, tell the user; `DOTNET_ROLL_FORWARD=Major` in the test process is a local stopgap.
- `docker info` (or `podman info`): Aspire and Testcontainers need a running container runtime. If it isn't running,
  ask the user to start it. Without it you can't verify anything. Check its memory and, on ARM64, its images against
  what the AppHost runs (troubleshooting.md, Machine).
- Node, if the API's `.csproj` runs npm or the AppHost runs JS apps; free disk (the first run pulls images and builds
  several times: under ~5 GB, tell the user). Details in troubleshooting.md, Machine.
- `git status --porcelain`: if there are uncommitted changes, say so once and carry on. Don't commit, stash or branch.
  The user reviews the diff.

## 3. Scan the repo (no questions yet)

Build an inventory first. Read [references/dependencies.md](references/dependencies.md) now.

**Solution and build settings**: the `.sln`/`.slnx` with the API (none: create one at the root named after the repo),
`Directory.Packages.props`, `Directory.Build.props`/`.targets` (the nearest one wins), submodules, the solutions and
`.slnf` CI builds, `global.json` and the existing test projects' runner. Read build-and-solution.md: it says what each
of these means for the new projects, and which ones become a question in step 4.

**The API under test**
- Candidates: `Sdk="Microsoft.NET.Sdk.Web"` projects that are not tests and not UIs. Use the path or service the user
  named. Otherwise prefer the one a Dockerfile or the compose `build:` points at, with real endpoints (controllers,
  `Map*`), named like the service; ignore template content (`templates/**`, `Company.*`/`MyApp.*`), probes and samples;
  then the host whose config can select the dependencies the user asked for, and the cheaper build. A host that
  bundles the API and its UI loses to one that serves only the API, with the UI as a local-only app. Ask only if two
  are equally likely (often in Aspire-native repos with several APIs), recommending the one that uses the most.
- The tests enter through that API (or the gateway, when the product's journeys start there). The repo's services it
  works with run too: first-party peers, below.
- Endpoints: routes, request/response DTOs, which dependency each one touches. You'll pick the happy paths from these.
- Health: `MapHealthChecks`, `/health`, `/healthz`, `/hc`, or ServiceDefaults' `MapDefaultEndpoints` (Development only).
- Configuration keys the API reads: `GetConnectionString("X")`, `GetSection`/`Configure<T>`/`BindConfiguration`,
  `GetValue("A:B")`, and the `appsettings*.json` values. The AppHost fits these keys. Never rename the API's keys to
  suit Aspire, because the service's real deployments depend on them.
- Hosting: `ConfigureKestrel`/`Listen*`/`UseUrls`, its own listen setting, a rebuilt configuration
  (`Configuration.Sources.Clear()`), a strict command-line parser, no launchSettings, an https-only profile. Each one
  changes Container or InProcess mode: container-mode.md, troubleshooting.md.
- Startup work: EF migrations (`Migrate`), DbUp/FluentMigrator, seeding, queue or topic declarations. If the API
  creates its schema itself, the AppHost doesn't have to.
- Auth: `AddAuthentication`/`AddJwtBearer`, `[Authorize]`, `RequireAuthorization`, and who issues the tokens.
- Existing observability: `AddOpenTelemetry`, a ServiceDefaults project (`AddServiceDefaults`), Azure Monitor/App
  Insights, vendor agents, OTel package versions (`dotnet list <api> package --outdated`), samplers, and `Aspire.*`
  client integrations (they trace their client already). Unusual setups: opentelemetry.md.
- Reflection over `Assembly.GetEntryAssembly()`: in InProcess mode that is the test project. Note it for the report.

**Infrastructure**, from the most reliable source to the least:
1. docker-compose files (`docker-compose*.y*ml`, `compose*.y*ml`, also in `docker/`, `deploy/`, `.devcontainer/`). This
   is how the team actually runs the system, so it is the spec: images and tags, env (database names, flags), ports,
   init mounts (`/docker-entrypoint-initdb.d`), and helper containers (topic or bucket creation). The compose service
   that builds the API gives you the API's container port and env keys. Don't add a resource for it. When compose
   lists alternatives the API chooses between in config (a database provider switch), take only the chosen one, set
   the switch in `Wire`, and name the rest as left out. Match the compose image tag, unless it is `latest` or missing.
   Compose files under a test-suite folder carry test tunings (cache durations of 0, SSRF allow-lists, an admin
   client): the happy paths may need them.
2. Packages and code: which clients the API creates and the config they read.
3. `appsettings*.json` connection strings, and k8s/helm values as hints.

**First-party peers**: the product's other services the API calls (HTTP, gRPC), takes tokens from, or exchanges
messages with: projects in this repo, usually already in an existing AppHost or compose. They run in the tests for
real, with their stores, so the tests cover the real contracts. Map who calls whom, under which config key, and who
publishes and consumes each message. A worker of the API's own service (same code, same stores and queues) is a peer
too. Read peers-and-auth.md.

**Third parties**: every outbound HTTP or gRPC target outside the product (another team's or a vendor's API):
`AddHttpClient` (named/typed) with a configured base address, Refit `AddRefitClient`, `AddGrpcClient`, a `new
HttpClient` built from a config URL, an OAuth token endpoint. Each one becomes `AddExternalService(name, url
parameter)`. Note the URL the API uses in Development: that becomes the `aspire run` default. Take only the ones on in
Development or on a happy path; list the rest (off unless configured) in the report. Non-HTTP third parties (SMTP) get
a local fake in the AppHost (Mailpit). URLs users configure at runtime (webhooks, callbacks) are data, not config:
test-patterns.md, Calls from background work. Report a hard-coded real host the tests would reach.

**Local-only apps**: frontends (`package.json` with vite/next/angular/react-scripts, Blazor or MVC UI projects), a
gateway the journeys don't enter through, dev-tool sidecars (pgAdmin, RedisInsight, Kafka UI) and an observability
stack. `aspire run` starts them; the tests remove them.

**Existing setup that conflicts**
- An Aspire AppHost: a project with the `Aspire.Hosting.AppHost` package, `Sdk="Aspire.AppHost.Sdk/..."` or
  `IsAspireHost`. With several, the one `aspire.config.json` or the solution's startup project names is the system;
  leave test-only AppHosts alone except for version bumps. Note its Aspire version.
- Functional tests already there: a project or folder named like `*FunctionalTests*`, `*Functional.Tests*`,
  `functional-tests`, or a test project that drives the API through `Aspire.Hosting.Testing` (one that only starts
  infrastructure through Aspire isn't). Also read the existing integration and black-box tests (WebApplicationFactory,
  Testcontainers, `*ApiTests*`, `*IntegrationTests*`, `e2e`, `tools/*Test*`) and their docs: they show the real
  payloads and auth, and the API's gotchas (process-static state, startup order, seeded users).

## 4. Ask once

Use one AskUserQuestion call, or your agent's equivalent (up to 4 questions, 4 options each; add a second call only if
items overflow; group many resources by role, such as a database with its migrator and seeder). Each question has to
make sense on its own, because the user may see only the dialog. Name the source of every item ("PostgreSQL 16 —
compose service `db`"). Skip a question when there is nothing to decide.

- **Conflicts** (only if found):
  - Existing AppHost → *Extend it (Recommended)*: keep its resources and names and add what's missing (third parties
    as URL parameters, the `ApiContainer` switch, the health checks) / *Add a separate AppHost* / *Stop*.
  - Existing functional tests → *Create a new project next to them (Recommended)* / *Extend it* (offer this only
    if it's already TUnit + Aspire) / *Replace it* / *Stop*.
- **Scope**, only when the API has first-party peers and the user asked about one service: *The whole product
  (Recommended)*: <the peers> run for real / *Only <API>*: its peers faked (peers-and-auth.md, Scoped).
- **What the AppHost runs** (multiSelect, "tick what to include"): the detected databases, brokers, caches and other
  containers, then the local-only apps (for `aspire run` only, removed in tests). Peers are listed as running, not
  offered as ticks. When extending an AppHost, ask only about resources you would add, and name what the tests remove.
- **API changes** (multiSelect): each OpenTelemetry package to add or bump with its target version, each
  instrumentation line (in the API and in the peers), and a `/health` endpoint if there is none.
- **The API**: only if it's ambiguous.
- **Auth**, if the business endpoints need a token: the options in peers-and-auth.md, Auth. Never turn auth off in the
  API to make tests pass.
- Only when step 3 found them (build-and-solution.md, container-mode.md): the **Aspire version** to move to, the
  **test runner** (VSTest projects next to the new MTP one), the **SDK** (a `global.json` pin), and the **image CI
  ships** (both a Dockerfile and SDK container properties).

Unticked items are left out. Don't ask again later about anything the user already answered.

## 5. The AppHost

Place `<Name>.AppHost` next to the API project (same parent folder). `<Name>` is the solution name, or the API name
without an `Api` suffix. Copy from the reference `AppHost/`: `.csproj` (with a fresh `UserSecretsId`),
`Properties/launchSettings.json`, `aspire.config.json`, `appsettings.json`, `AppHost.cs`. When extending an existing
AppHost, copy none of these: add to its `AppHost.cs` only what's missing (an older Aspire: build-and-solution.md,
Aspire upgrade). Then adapt it:

- **The API resource name**: short kebab-case (`orders-api`). Use the existing service name if config already has one
  (`OTEL_SERVICE_NAME`, `ServiceName`). It becomes the service name in traces. Use it wherever the reference says
  `"api"` (`"<name>-image"` for `"api-image"`), here and as `ApiName` in `ApiFixture`.
- **Resources**: one per ticked item, from the dependency map. Match compose: `.WithImageTag`/`.WithImage` for the
  same image, its database names, and `WithInitFiles` for its init scripts (copy them into `<AppHost>/<Resource>/`,
  or point at them where they are). If the integration has no init-files API, run them in `OnResourceReady`, the way
  the reference creates Kafka topics. Let Aspire pick host ports and generate passwords. Resource names are global: a
  database named like a container or a service clashes.
- **`Wire(...)`**: everything the API connects to, wherever it runs. `WithReference(db, "<ConnectionStringName>")`
  gives `ConnectionStrings__<Name>`, and `WithEnvironment("Section__Key", resource)` gives the other keys. Add
  `WaitFor` for every dependency and `.WithHttpHealthCheck("<health path>")`. If the AppHost sets the API's environment
  (`WithAspNetCoreEnvironment()`, `ASPNETCORE_ENVIRONMENT`), move that into `Wire` too. `Wire` returns the builder, for
  resources that use the API.
- **First-party peers**: a resource each with its own stores, a health check, and their addresses from Aspire
  endpoints, never from the fixed `localhost` ports in their appsettings (peers-and-auth.md, AppHost).
- **Third parties**: `builder.AddExternalService("<name>", builder.AddParameter("<name>-url"))`, passed in `Wire` to
  the key the API reads. In `appsettings.json` `Parameters`, put the Development URL when it's a real test/stage URL.
  Otherwise leave it out and tell the user (`aspire run` asks for missing parameters). Never copy API keys or secrets
  into the AppHost: they stay in user secrets. Settings only the tests set, and secrets the API needs to start:
  test-patterns.md. A third party's gRPC API is its own `"<name>-grpc"` external service (dependencies.md, gRPC).
- **Container mode**: keep the `ApiContainer` switch, and let it cover every first-party service, not only the API:
  each one from its image (the SDK publish, or `AddDockerfile` with its Dockerfile), wired like its project. Container
  mode tests what ships, the images talking over the container network. Ports, environment, addresses, gRPC between
  containers: container-mode.md.
- **Local-only apps**: `AddDotnetProject`, `AddViteApp`/`AddJavaScriptApp`, given the API endpoint they call.
- Copy no example code from the reference (`InventoryService`, `orders-topic`, `ordersdb`): it belongs to the
  reference's own API.

## 6. Instrument the API and its peers

This is what holds the tests together. If the API doesn't carry the trace, WireMock answers 404 (no stub matches),
and the tests can't find their own messages. Make the same changes in every first-party peer the journeys cross (or
its shared ServiceDefaults): a peer that exports nothing leaves its part of every trace empty, and its logs out of the
dashboard. Make only the changes the user ticked.

- With a ServiceDefaults project the API uses, add the missing instrumentation there. Otherwise follow the reference
  `Api/Program.cs`: `AddOpenTelemetry().WithTracing(AspNetCore, HttpClient, one per dependency).WithLogging()`, and
  `UseOtlpExporter()` only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- In both cases, copy the `ApplicationStopping` flush from the reference `Api/Program.cs` into the API's startup.
- Never hard-code the OTLP endpoint, protocol or service name. Aspire and the tests set `OTEL_*` for each host. In the
  tests, TUnit's receiver takes only http/protobuf.
- Keep existing exporters (Azure Monitor, vendors). An existing OTLP setup, a code-set endpoint, an own
  `TracerProvider` or a sampler: opentelemetry.md.
- Bump OpenTelemetry packages as a set: core packages on one version, instrumentations on their latest stable that
  supports it (`dotnet package search <id> --exact-match`).
- Add `/health` only if it was ticked: `AddHealthChecks()` + `MapHealthChecks("/health")`, mapped in every environment.

## 7. The test project

Place `<Name>.FunctionalTests` where the repo keeps its tests (`tests/` if there is one, otherwise next to the API),
named like the repo's other test projects if they follow a pattern; never reuse an existing project's name
(`<Name>.<Api>.FunctionalTests` then). Copy the reference `Tests/` and change namespaces to match the project:

- **Copy as is**: `Fixtures/FixtureBase.cs`, `AspireDashboardFixture.cs`, `WireMockFixture.cs`,
  `TestsConfiguration.cs`, `LocalAppFixture.cs`, `ApiHosts.cs`, `Clients/ApiTracingHandler.cs`,
  `Stubs/ExternalServiceStub.cs`, `GlobalSetup.cs`, `appsettings.json`, also with no third party yet (the next one, or
  a WireMock identity provider, then needs no wiring). Rewrite only comments that name the reference's keys (orders,
  inventory). Change them only for the cases this skill names: `LocalAppFixture`'s entry type, usings and host
  arguments (troubleshooting.md). Then the repo's formatting
  (build-and-solution.md, Formatting).
- **`.csproj`**: the reference packages and versions, pin comments included. Drop `Confluent.Kafka` without Kafka and
  add the broker clients the tests need. Reference the API, and the AppHost with `Aliases="apphost"` (both have a
  top-level `Program`). The `.proto` link: one per `.proto` the API compiles for a third party (dependencies.md, gRPC),
  none without one. With central package management, the versions go in `Directory.Packages.props`.
- **`ApiFixture.cs`**, in the reference's order:
  - `AspireFixture<apphost::Projects.<AppHost project name, dots as underscores>>`; `ApiName`, and `HealthPath` (the
    path in `WithHttpHealthCheck`).
  - One `ClassDataSource` stub per third party; keep the WireMock injection even with none. Drop `InventoryStub`.
  - One client factory per broker (the connection string from `GetConnectionStringAsync("<resource>")`; drop `"kafka"`
    without Kafka), and `ServiceClient` for the peers' own APIs (peers-and-auth.md: it isn't in the reference).
  - `LocalOnlyApps`: the local-only apps instead of `inventory-service-example`, with the resources Aspire adds for them
    (`<name>-installer`, `<name>-browser-logs`: TUnit names them in its "dropped relationship to removed resource"
    lines). Peers and their stores stay. On the first run, TUnit's `Starting application with resources: [...]` line
    should list the API, its peers and their dependencies (plus Aspire's `__dotnet-project-build` and
    `<project>-rebuilder`). When the AppHost computes names (`$"{prefix}-api"`), take them from that line.
  - Keep the rest: one-shots skipped (`ShouldWaitForResource`), the loop that makes every container session-only
    (no persistence, fixed name or named volume, so the developer's `aspire run` data is never touched), the
    in-process start and health wait, the tolerant dispose. Readiness beyond health, file stores and settings only
    the tests set: test-patterns.md.
- **`Clients/ApiClient.cs`**: one method per endpoint the tests call, returning `HttpResponseMessage`. Use the API's
  DTOs when they're public, otherwise anonymous objects, and the API's JSON options (an enum converter it registers;
  its Newtonsoft settings if it uses Newtonsoft). A test's auth goes on its own `HttpClient`
  (`App.ApiClient(token, scheme)`), never on the shared handler (the reference turns its cookies off for that reason).
- **Broker clients**: copy `KafkaClient` (with the right message type), or write the same thing for the broker from the
  dependency map. Read only the messages whose trace header contains `Activity.Current.TraceId`.
- **`Stubs/<Service>Stub.cs`**: one per third party. Its setups match what the API really sends (method, path, query,
  body). `Initialize()` holds the mocks every test needs, such as an OAuth token endpoint. gRPC: `DefineGrpcMock`
  (dependencies.md, gRPC).

Add both projects to the solution (or to the functional tests' own one) and `TestResults/` to `.gitignore` if it's
missing; build-and-solution.md, Adding projects, has the `dotnet sln add` flags and what to check after it.

## 8. Write the tests

Follow the reference's style (`OrderTests.cs`): `[ClassDataSource<ApiFixture>(Shared = SharedType.PerTestSession)]`,
`Should_<Expected>_When_<Condition>`, Arrange-Act-Assert, TUnit assertions, `IdGenerator.GetStringId()` for every key a
test creates, so parallel tests never collide (unique within a run, which is enough: each run starts from empty stores).
Use the repo's own code style (`.editorconfig`) over the reference's.

**Health** (`HealthTests.cs`): one test per health endpoint (`/health`, or liveness and readiness separately). It
expects 200, and `Healthy` when the body says so. This proves the system starts and the wiring is complete.

**Happy paths**: pick 2 to 6 by judgment. Choose the product's core journeys (README, the most logic, what the
endpoints are named after), preferring ones that cross first-party boundaries, so that between them they touch every
dependency in the AppHost:
- a write and a read back (create, then GET it) for each database,
- a flow that calls each third party, stubbed for the current trace,
- a flow that publishes to each topic or queue, with the message read back for the current trace,
- for each message the API consumes, the real producer sending it (a peer's API call); only when no peer can be driven
  to send it, the test produces one with its trace context (dependencies.md, Messages the API consumes),
- data arranged in peers through their own APIs, with the effects polled where their reads lag (peers-and-auth.md,
  Tests).

Tenants, restarts, calls from background jobs, server-generated sequences: test-patterns.md.

Assert the status, the meaningful body fields, and the side effect. Don't write tests the user didn't ask for (edge
cases, validation). Do mention the flows you left out.

## 9. Run, fix, repeat

The test runs are your feedback loop. Run them, read each failure, fix the root cause, run again.

1. `dotnet build <sln>`: fix every error and warning in the new code.
2. `dotnet test <tests csproj>` (or `dotnet run --project <tests csproj>`, build-and-solution.md, Test runner). The
   first run pulls images and builds the API: allow 10 minutes, and run it in the background if needed.
3. Check that each test is one trace: `curl -s 'http://localhost:18888/api/telemetry/traces?limit=500'` (OTLP JSON)
   should show the API's and the peers' spans under the test's trace id.
4. When it's green, run `TESTS_API_HOST=InProcess` and then `TESTS_API_HOST=Container`.
5. `dotnet run --project <AppHost> --launch-profile http` in the background (the default `https` profile also trusts
   dev certificates, and `UseHttpsRedirection` answers health on http with a 307). Poll the API's health URL (its
   launchSettings port) with `curl -sL` until it returns 200 or 5 minutes pass, then stop it: `dotnet run` hands off to
   `aspire run` and ignores SIGINT, so send SIGTERM to the `aspire run` process and check that its containers are gone.
   A parameter left without a value makes it wait: report that, it's not a failure. If the full AppHost can't run on
   this machine (memory), say so.

To re-run only the failing tests: `--treenode-filter "/*/*/<Class>/<Test>"` (with `dotnet run --project`, after a
`--`). Traces are at http://localhost:18888, and the resource logs are in the test output. Look a failure up in
[troubleshooting.md](references/troubleshooting.md).

Fix the wiring, never the evidence: don't weaken assertions, delete tests, turn off instrumentation, or change the
API's behaviour or config keys to get green. If a test exposes a real bug in the API or a peer, leave the test, report
it, and don't patch it. After about five rounds on the same failure without progress, stop and report what you saw.

## 10. Report

Keep it short:
- the reference commit used (from step 1),
- what was created (paths) and what changed in the API and the peers (packages, instrumentation, health),
- results per mode (passed/failed/incompatible, plus anything skipped and why),
- the happy paths written, the services each one ran through and any step the test played, and the flows you left out,
- open items: parameters without a value, auth, bugs found, a runtime or SDK the user needs,
- how to run: `dotnet test <tests csproj>`, `TESTS_API_HOST=InProcess|Container`, `aspire run`, and the dashboard at
  http://localhost:18888. Container mode leaves the previous images untagged on every run: `docker image prune`.

If the repo has an `AGENTS.md` or `CLAUDE.md`, add a short "Functional tests" section with those commands. Don't commit.
