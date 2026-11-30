# OpenTelemetry edge cases

SKILL.md step 6 covers the usual API. This is for one that already exports somewhere, builds its own providers, or
can't be edited. The same applies to every first-party peer the journeys cross.

- **TUnit's receiver takes only http/protobuf.** In the tests TUnit points each service at its own receiver through
  `OTEL_*`. So don't turn on the API's own OTLP switch for Aspire or the tests: options bound from a config section or
  set in code (`Bind(options)`, `o.Endpoint = ...`) skip the `/v1/<signal>` path http/protobuf needs, and a code-set
  gRPC protocol sends nothing. TUnit's hint is "produced console output but sent no correlated OpenTelemetry logs".
- **An existing exporter** (Azure Monitor, a vendor): keep it. If `UseOtlpExporter()` clashes with it, add
  `AddOtlpExporter()` per signal, only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- **An existing unnamed `AddOtlpExporter(o => o.Endpoint = ...)`**: a second unnamed one shares its options (the fixed
  endpoint wins). Add a named one, `AddOtlpExporter("aspire", _ => { })`, which reads `OTEL_*`.
- **Its own `Sdk.CreateTracerProviderBuilder()`**: add the exporter there; `UseOtlpExporter()` on
  `services.AddOpenTelemetry()` never reaches that provider.
- **A log exporter added in the logging builder** (`AddLogging(b => b.AddOpenTelemetry(o => o.AddOtlpExporter(...)))`)
  crashes startup over http/protobuf with a circular `ILoggerFactory` dependency: set
  `options.HttpClientFactory = () => new HttpClient()` in its configure delegate.
- **Code you can't edit** (a submodule, a shared library): reach its provider with
  `services.ConfigureOpenTelemetryTracerProvider(...)` from the repo's own code.
- **A service name set in code** (`AddService("Booking Service")`): traces won't carry the resource name. Report it.
- **Generic Host with `Startup`**: the `ApplicationStopping` flush goes in `Startup.Configure`
  (`app.ApplicationServices`).
- **A sampler that drops spans** (a ratio below 1 that isn't parent-based) hides the test traces: tell the user rather
  than change it.
- **Aspire client integrations** (`AddNpgsqlDbContext`/`EnrichNpgsqlDbContext`, `AddRabbitMQClient`,
  `AddRedisClient`, ...) trace their client already: adding its instrumentation again shows every call twice. The same
  for EF Core's instrumentation next to an instrumented driver.
- **Instrumentation for another client generation**: check each instrumentation package matches the client it
  instruments (`OpenTelemetry.Instrumentation.ElasticsearchClient` is for NEST; `Elastic.Clients.Elasticsearch` traces
  through `AddSource("Elastic.Transport")`).
- **`TUNIT_OTEL_MAX_EXTERNAL_SPANS`**: a chatty API (EF Core + Npgsql, polling jobs) hits TUnit's cap of 100 external
  spans per test; raise it if the report needs more.
