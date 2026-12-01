# AGENTS.md - Developer Guidelines

This file provides agentic coding agents with essential information about building, testing, and coding standards for this functional tests repository.

## Build & Test Commands

### .NET / MSBuild Setup
- **.NET SDK Version**: net11.0
- **Test Framework**: TUnit + TUnit.Aspire on top of the Aspire AppHost (PostgreSQL, Kafka); Testcontainers for WireMock and the dashboard
- **Aspire**: 17.0 — DCP and the dashboard come from the Aspire CLI bundle; the AppHost build fetches it via `dnx aspire.cli` when `aspire` is not on PATH, so the CLI is optional
- **Test Runner**: Microsoft.Testing.Platform

### Running Tests
```bash
# Run all tests
dotnet test Tests/Tests.csproj

# Run a single test class (TUnit on Microsoft.Testing.Platform: --treenode-filter, not VSTest's --filter)
dotnet test Tests/Tests.csproj --treenode-filter "/*/*/OrderTests/*"

# Run a single test method
dotnet test Tests/Tests.csproj --treenode-filter "/*/*/OrderTests/Should_RejectOrder_When_InventoryIsInsufficient"

# Run with verbose output
dotnet test Tests/Tests.csproj -v detailed

# Choose where the API runs: Aspire (default) | InProcess (debugging) | Container (CI, published image)
# Set ApiHost in Tests/appsettings.json, or TESTS_API_HOST, which overrides the file
TESTS_API_HOST=Container dotnet test Tests/Tests.csproj

# Run the app itself (Parameters:inventory-service-url in AppHost/appsettings.json points at the example InventoryService)
dotnet run --project AppHost   # same as: aspire run --apphost AppHost/AppHost.csproj
dotnet run --project AppHost -- --ApiContainer true   # API from its published image (dotnet publish -t:PublishContainer), not a process
```

### Building
```bash
# Build entire solution
dotnet build FunctionalTests.sln

# Build specific project
dotnet build Api/Api.csproj
dotnet build Tests/Tests.csproj
```

## Code Style Guidelines

### Imports & Namespacing
- **Implicit Usings**: Enabled (`ImplicitUsings=enable` in both .csproj files)
- **Nullable Reference Types**: Enabled (`Nullable=enable`)
- Group imports logically: System, Microsoft, OpenTelemetry, then application namespaces
- Use file-scoped namespaces: `namespace Tests;` (single-line, no braces)
- Order: System.* → Framework → Libraries → Application

### Formatting & Conventions
- **Indentation**: 2 spaces (see OrderTests.cs, GlobalSetup.cs)
- **Braces**: K&R style (opening brace on same line)
- **Spacing**: Single blank line between logical sections
- **Line Length**: No strict limit, but prefer readability (~120 chars is reasonable)
- **Naming**: PascalCase for classes, methods, properties; camelCase for local variables

### Types & Declarations
- Use **records** for DTOs/request-response models (e.g., `CreateOrderRequest`, `InventoryResponse`)
- Use **required properties** with init-only setters for fixtures: `public required ApiFixture App {get; init;}`
- Prefer **nullable reference types** over null coalescing for safety
- Use **string.IsNullOrEmpty()** for string validation (see Program.cs:23)
- Declare private fields with underscore prefix: `private IAsyncDisposable? _app`

### Error Handling
- **Exceptions**: Catch and re-throw only when adding context
- **Async/Await**: Use async patterns throughout (IAsyncInitializer, IAsyncDisposable)
- **Null Checks**: Leverage nullable reference types; use pattern matching where possible
- **Validation**: Return appropriate HTTP status codes (422 for business logic, 404 for not found)

### Naming Conventions
- **Test Methods**: `Should_<Expected>_When_<Condition>()` (e.g., `Should_RejectOrder_When_InventoryIsInsufficient`)
- **Fixtures**: Suffix with `Fixture` (e.g., `ApiFixture`, `WireMockFixture`)
- **Stubs**: Suffix with `Stub` (e.g., `InventoryServiceStub`)
- **Clients**: Suffix with `Client` (e.g., `ApiClient`)
- **Configuration**: Singleton/static classes for configuration (e.g., `TestsConfiguration`)

### Dependency Injection & Fixtures
- Use **ClassDataSource** attribute for TUnit fixture injection:
  ```csharp
  [ClassDataSource<ApiFixture>(Shared = SharedType.PerTestSession)]
  public required ApiFixture App { get; init; }
  ```
- Implement **IAsyncInitializer** and **IAsyncDisposable** for infrastructure lifecycle management
- Fixtures orchestrate multiple containers (PostgreSQL, Kafka, WireMock, Aspire Dashboard)
- Use `SuppressInstrumentationScope` to avoid double-tracing during setup

### Testing Patterns
- **Arrange-Act-Assert**: Structure tests clearly with these sections
- **Per-Test Isolation**: TUnit opens a `test case` span per test, each in its own trace
- **Shared Infrastructure**: Leverage PerTestSession sharing to reuse containers across tests
- **Stubs & Mocks**: Use WireMock for external service stubbing; trace-scoped via `traceparent` header. For a call the API makes outside the test's trace (a queue, a scheduled job), set `MatchTrace = false` on a path the test owns and assert on `WireMockFixture.GetRequestsAsync()`
- **gRPC stubs**: in an `ExternalServiceStub`, `DefineGrpcMock(request, response)` (a server stream: several responses, sent together) or `DefineGrpcMock(request, status)` with the API's generated messages: the RPC is the one taking that request (and returning that response), and the request's set fields are matched (unset ones match anything). WireMock serves gRPC on its own HTTP/2 port and decodes requests with the `.proto`, so link it into `Tests/` at its path in the API project (see `Tests.csproj`)
- Use **TUnit assertions**: `await Assert.That(response.StatusCode).IsEqualTo(HttpStatusCode.OK)`

### OpenTelemetry & Observability
- Test-side spans (`TUnit`, `TUnit.Lifecycle`, HttpClient) are exported by `TUnit.OpenTelemetry` (via TUnit.Aspire) as "functional-tests"; `GlobalSetup.cs` only points it at the dashboard (`DOTNET_DASHBOARD_OTLP_ENDPOINT_URL`, fixed ports) - don't build a TracerProvider or create per-test activities by hand
- Add instrumentation for: AspNetCore, Http, Kafka, Npgsql
- The API takes OTLP endpoint/protocol/service name from `OTEL_*` env (`UseOtlpExporter()`); never hard-code them - Aspire and TUnit.Aspire set them per host. In the tests TUnit.Aspire points the API at its own receiver, which accepts only http/protobuf (`aspire run` uses gRPC): an exporter with a protocol or endpoint set in code sends the tests nothing
- TUnit sets test span status and records exceptions itself; hooks run inside their own spans, so `Activity.Current` in a hook is the hook span
- Every test call to the API goes through `Clients/ApiTracingHandler` (all three API hosts): one client span per call (source `Tests.Api`, added with `TUnitOpenTelemetry.Configure` in `GlobalSetup.cs`) with the request and response bodies, and the `traceparent` header. .NET's own HttpClient span is off for that client (`ActivityHeadersPropagator = null`), so there is one span per call. Tests need no code for it
- In-process API stays on `WebApplicationFactory<T>` (TUnit 1.83's `TestWebApplicationFactory<T>` hung when parallel tests made their first call together)

### Module Organization
- **skills/add-functional-tests/**: the skill that ports this design into a client's service (`.claude-plugin/` publishes it as a plugin). Every run clones this repo from GitHub (`main`) as its reference, so a pushed change reaches clients on their next run: check that SKILL.md and its `references/` still describe it
- **AppHost/**: Aspire AppHost - the single source of truth for the system
  - PostgreSQL + `ordersdb` (schema in `Database/orders.sql`), Kafka (+ `orders-topic` created on ResourceReady)
  - Third-party APIs as `AddExternalService(name, <name>-url parameter)`: a test/stage URL per environment, WireMock in the tests. `InventoryService/` is an example third party only, started by the AppHost so `aspire run` has something to call (`AppHost/appsettings.json` points `inventory-service-url` at it); a real API has no such project
  - A third party's gRPC API is a separate `AddExternalService` named `<name>-grpc` (gRPC without TLS needs an HTTP/2-only port, so its own URL); the suffix gets it WireMock's gRPC port in the tests
  - Binds resources to the API's config keys (`ConnectionStrings__Database`, `Kafka__ConnectionString`, `InventoryService__BaseUrl`, `InventoryService__GrpcUrl`)
- **Api/**: Minimal .NET API with POST `/api/orders` (inventory over REST, a stock reservation over gRPC, `Protos/inventory.proto`), GET `/api/reservations/{sku}` (a gRPC server stream) and `/health`
- **Tests/**: Functional test suite, an overlay on the AppHost
  - `ApiFixture.cs`: `AspireFixture<AppHost>` - only what differs in a test: every external service pointed at WireMock, dashboard OTLP, API host; local-only apps removed (`LocalOnlyApps`); every container session-only (no persistence, fixed name or named volume, so `aspire run`'s data is never touched); one-shot resources not waited for; the in-process API started once and waited for on `HealthPath`; a test's auth on its own `HttpClient` (`ApiClient(token, scheme)`, no cookies on the shared handler)
  - `Fixtures/ApiHosts.cs`: re-hosts the AppHost's `api` in-process by replaying its environment callbacks; Container mode passes `--ApiContainer=true` to the AppHost instead
  - `Fixtures/`: WireMock and dashboard containers, `LocalAppFixture` (WebApplicationFactory), `TestsConfiguration`
  - `Clients/`: Typed HTTP clients for the API under test
  - `Stubs/`: Domain-specific WireMock stubs, one `ExternalServiceStub` per third party (`Initialize` + setups; TUnit injects WireMock)
  - `GlobalSetup.cs`: TUnit hooks - telemetry endpoint before discovery, test span naming/trimming

## Key Testing Architecture

### Infrastructure Management
- **Aspire** (via the AppHost) runs PostgreSQL, Kafka and the API; change infrastructure in `AppHost.cs`, not in the tests
- **Testcontainers** run what the tests own: WireMock (fakes for third parties) and the reused Aspire Dashboard
- **API hosts** (`ApiHost` in `Tests/appsettings.json`, or `TESTS_API_HOST`): `Aspire` launched like `aspire run`; `InProcess` via WebApplicationFactory; `Container` as the published image on Aspire's network, run as Development like the project
- A new third party needs no test wiring: `ApiFixture` points every `ExternalServiceResource` URL parameter at WireMock (a `-grpc` one at its gRPC port). Add an `ExternalServiceStub` for its mocks and inject it into `ApiFixture` with `ClassDataSource`. An external service with a fixed URL (no parameter) fails the session fast

### Parallel Test Isolation
- Each test runs in its own trace (TUnit `test case` span)
- WireMock stubs are scoped by `traceparent` header to prevent cross-test interference
- Fixtures use `Shared = SharedType.PerTestSession` to reuse expensive infrastructure

### Configuration
- `ApiHost` in `Tests/appsettings.json` selects the API host (read from the project folder, so no rebuild); the `TESTS_API_HOST` env var overrides it (see `TestsConfiguration.cs`)
- `TraceBodies` (default `true`) puts request and response bodies on the API call spans (only `text/*` and JSON content types, cut at 16 KB; files, other binary bodies and bodies with a larger `Content-Length` are never read); `TESTS_TRACE_BODIES` overrides it
- The API's configuration always comes from the AppHost model; tests only set every external service URL parameter to WireMock and set `ASPIRE_DASHBOARD_OTLP_ENDPOINT_URL` (`ApiFixture.ConfigureBuilder` also makes the containers session-only)

---

**Generated**: For automated agents operating in functional-tests repository
