# Dependency map

What you find in the client repo, and what it becomes: the AppHost resource, how `Wire` hands it to the API, the
OpenTelemetry line the API needs, and what the tests use. Aspire hosting packages use the same version as
`Aspire.Hosting.AppHost` in the reference. For every other package, look up the current stable version with
`dotnet package search <id> --exact-match` instead of trusting the names below blindly. If an integration's API
differs from what is written here, the package's docs win.

The rule behind the test column: **a test reads only what carries its own trace id** (`Activity.Current.TraceId`).
That is how tests run in parallel against one broker with no cleanup. For each broker, find where its instrumentation
writes the trace context (the `traceparent` header, or the field named below) and filter on it, as
`Tests/Clients/KafkaClient.cs` does.

## Databases and caches

| Found | AppHost (package → call) | OpenTelemetry in the API |
| --- | --- | --- |
| PostgreSQL: `Npgsql`, `Npgsql.EntityFrameworkCore.PostgreSQL`, image `postgres`/`postgis` | `Aspire.Hosting.PostgreSQL` → `AddPostgres("postgres").WithInitFiles(dir).AddDatabase("<db>")` | `Npgsql.OpenTelemetry` (on the version of the `Npgsql` the API resolves: a newer major pulls a newer Npgsql under EF Core) → `AddNpgsql()` |
| SQL Server: `Microsoft.Data.SqlClient`, EF SqlServer, image `mssql/server` | `Aspire.Hosting.SqlServer` → `AddSqlServer("sql").AddDatabase("<db>")`; scripts in `OnResourceReady` | `OpenTelemetry.Instrumentation.SqlClient` → `AddSqlClientInstrumentation()` |
| MySQL/MariaDB: `MySqlConnector`, Pomelo | `Aspire.Hosting.MySql` → `AddMySql("mysql").WithInitFiles(dir).AddDatabase("<db>")` | `AddSource("MySqlConnector")` (built into MySqlConnector) |
| EventStoreDB/KurrentDB: `EventStore.Client.Grpc.*`, `KurrentDB.Client` | `CommunityToolkit.Aspire.Hosting.KurrentDB` (formerly `.EventStore`); the `*-bookworm-slim` images are amd64 only, use the `*-arm64v8` tag on ARM64; wants ~1 GB | `EventStore.Client.Extensions.OpenTelemetry` → `AddEventStoreClientInstrumentation()` |
| MongoDB: `MongoDB.Driver` | `Aspire.Hosting.MongoDB` → `AddMongoDB("mongo").AddDatabase("<db>")` | the driver's own tracing if this version has it, otherwise `MongoDB.Driver.Core.Extensions.DiagnosticSources` (subscriber + `AddSource`) |
| EF Core with a driver that has no instrumentation | — | `OpenTelemetry.Instrumentation.EntityFrameworkCore` → `AddEntityFrameworkCoreInstrumentation()` (prerelease; skip it when the driver is instrumented, or every query shows up twice) |
| Redis/Valkey/Garnet: `StackExchange.Redis`, `Microsoft.Extensions.Caching.StackExchangeRedis` | `Aspire.Hosting.Redis` → `AddRedis("redis")` (or `.Valkey`, `.Garnet`) | `OpenTelemetry.Instrumentation.StackExchangeRedis` → `AddRedisInstrumentation()` |
| Elasticsearch/OpenSearch: `Elastic.Clients.Elasticsearch` | `Aspire.Hosting.Elasticsearch` → `AddElasticsearch("search")`; OpenSearch → `AddContainer` | `AddSource("Elastic.Transport")` |
| Azure Storage (blobs, queues, tables): `Azure.Storage.*`, `Azure.Data.Tables` | `Aspire.Hosting.Azure.Storage` → `AddAzureStorage("storage").RunAsEmulator()` + `.AddBlobs`/`.AddQueues`/`.AddTables` | Azure SDK sources, see below |
| Cosmos DB: `Microsoft.Azure.Cosmos` | `Aspire.Hosting.Azure.CosmosDB` → `AddAzureCosmosDB("cosmos").RunAsPreviewEmulator()` | `AddSource("Azure.Cosmos.Operation")` |
| AWS (S3, SQS, SNS, DynamoDB): `AWSSDK.*` | LocalStack: `AddContainer("localstack", "localstack/localstack", <tag>)` with endpoint 4566 (or a community LocalStack integration); the API gets `ServiceURL` | `OpenTelemetry.Instrumentation.AWS` → `AddAWSInstrumentation()` |

Wiring: databases and caches usually take `WithReference(resource, "<ConnectionStringName>")`. If the API reads host,
port and password separately, pass each one with `WithEnvironment("Key", resource.Resource.PrimaryEndpoint.Property(EndpointProperty.Host))`
(and `Port`, and the resource's password parameter).

Schema: if the API migrates on startup, the AppHost does nothing. If compose mounts SQL files, use `WithInitFiles`. If
migrations only run from a CLI (`dotnet ef database update`, a migrator project), add the migrator as a resource that
the API `WaitForCompletion`s, the way the reference waits for `api-image`. An `AddExecutable` works for a CLI.

Test side: the tests rarely need the database itself. Assert through the API. When the only effect is a row, query it
with the connection string from `App.GetConnectionStringAsync("<db>")`, filtered by the test's own ids.

## Messaging

| Found | AppHost | OpenTelemetry in the API | Test client (read for the current trace) |
| --- | --- | --- | --- |
| Kafka: `Confluent.Kafka` | `Aspire.Hosting.Kafka` → `AddKafka("kafka")`, topics in `OnResourceReady` (reference) | `Confluent.Kafka.Extensions.OpenTelemetry` → `AddConfluentKafkaInstrumentation()`, and `BuildWithInstrumentation()` on every producer and consumer (`Confluent.Kafka.Extensions.Diagnostics`) | reference `KafkaClient`: a fresh group id, `Earliest`, trace from the message headers |
| RabbitMQ: `RabbitMQ.Client` | `Aspire.Hosting.RabbitMQ` → `AddRabbitMQ("rabbitmq")` | v7+: `AddSource("RabbitMQ.Client.Publisher", "RabbitMQ.Client.Subscriber")` or `RabbitMQ.Client.OpenTelemetry`; v6 has none, so propose the upgrade | a server-named exclusive queue bound to the exchange/routing key before the test acts; declare the exchange exactly as the API does (name, type, durable), or RabbitMQ answers `PRECONDITION_FAILED`; trace from `BasicProperties.Headers["traceparent"]` (bytes) |
| MassTransit | the transport's resource (RabbitMQ, Service Bus, …) | `AddSource("MassTransit")` | the transport's client as above; check a captured message for the header that carries the trace |
| Wolverine | the transport's resource | `AddSource("Wolverine")` | RabbitMQ conventional routing publishes to a durable fanout exchange named after the message's full type name: bind a test queue to it. The trace is in the `parent-id` header (traceparent format). To publish one as a peer would: the message type in the AMQP `type` property (not a header, or it lands in `wolverine-dead-letter-queue`), `parent-id` = `Activity.Current.Id`, JSON body |
| Azure Service Bus: `Azure.Messaging.ServiceBus` | `Aspire.Hosting.Azure.ServiceBus` → `AddAzureServiceBus("sb").RunAsEmulator()` + `.AddServiceBusQueue`/`.AddServiceBusTopic(...).AddServiceBusSubscription` for each one the API uses | Azure SDK sources, see below | a receiver on the queue, or on a test subscription; trace from `ApplicationProperties["Diagnostic-Id"]` (traceparent format) |
| NATS: `NATS.Net` | `Aspire.Hosting.Nats` → `AddNats("nats")` | the client's tracing if this version has it | subscribe; trace from the message headers |

Azure SDK tracing: `AppContext.SetSwitch("Azure.Experimental.EnableActivitySource", true)` before the clients are
created, then `AddSource("Azure.*")`.

Messages the API consumes: let the real producer send it (a peer's API call that publishes it). Only when no peer can
be driven to send it, the test produces one with the trace context in its headers, so the API's consumer span joins
the test's trace: `DistributedContextPropagator.Current.Inject(Activity.Current, headers, (carrier, key, value) => ...)`
(Wolverine: the `type` property and `parent-id`, in its row above). Then poll for the effect with a timeout sized from
the consumer: a handler that delays or a single-dispatch consumer can need a minute.

Topics and queues: create the ones the API expects but doesn't declare itself in `OnResourceReady` (Kafka, as in the
reference) or with the integration's declaration API (Service Bus). Ignore any that come from compose helper
containers.

## HTTP and gRPC: first-party peers and third parties

A peer in this repo (a project of the same product) runs in the tests, wired by its endpoint: peers-and-auth.md. The
rest of this section is for third parties, and for peers in a run scoped to one service.

A third party (outside the product) is `AddExternalService("<name>", AddParameter("<name>-url"))`, faked in the tests
by WireMock through the reference's `ApiFixture`. No per-service test wiring is needed. HTTP client instrumentation
(`AddHttpClientInstrumentation()`) covers named, typed and Refit clients, and gRPC clients too (they run on HttpClient).

- OAuth client credentials (the API fetches a token first): the token endpoint is a third party too. Stub it in that
  stub's `Initialize()` with a fake token, so every test gets it.
- gRPC: WireMock serves it on a port of its own (gRPC over `http://` needs HTTP/2 without TLS, h2c, which a port that
  also serves HTTP/1.1 can't offer). The reference has it built in; unary calls and server streams pass on all three API
  hosts:
  - AppHost: the third party's gRPC API is its own `AddExternalService("<name>-grpc", AddParameter("<name>-grpc-url"))`,
    next to its REST one if it has one. `ApiFixture` gives a `-grpc` name `WireMockFixture.GrpcUrlForApi`: nothing
    else to wire.
  - `Tests.csproj`: link each `.proto` the API compiles for that client, at the path protoc gave it
    (`<Message>.Descriptor.File.Name`: relative to the project, or to the `Protobuf` item's `ProtoRoot`), copied to the
    output, as the reference does. WireMock decodes requests with it; without it every mock that matches a request
    fails.
  - Stub: `DefineGrpcMock(new <Request> { ... }, new <Reply> { ... })` with the API's generated messages, several
    replies for a server stream, or `DefineGrpcMock(request, StatusCode.<Code>)` for an error. The RPC is the one
    taking that request (and returning that reply) among the services of the messages' `.proto` files. When two RPCs
    share those types, or the service is in another `.proto` than both (`google.protobuf.Empty` in, a status out),
    name it:
    `WireMock.DefineGrpcMock(<Service>.Descriptor.FindMethodByName("<Method>"), request, [replies])`.
  - Matching: only the request fields that are set; unset ones match anything, so a field can't be matched against its
    default (`0`, `""`), and `new <Request>()` matches any call. Replies go as raw gRPC frames, so any reply type works.
    Untested in a matched request: int64 fields and well-known types (`Timestamp`).
  - A gRPC call outside the test's trace (background work): `DefineGrpcMock` always matches the trace, so add a
    `MatchTrace` parameter when an API needs one. To assert what was sent, read `WireMock.GetRequestsAsync()`, filter
    by path and a value the test owns, and parse the body after its 5-byte frame header with `<Request>.Parser`.
  - Streaming limits (WireMock.Net 2.x source): it answers once, after reading the whole request. A server stream's
    replies arrive together: no delay between them, no replies followed by an error. A client stream matches only an
    empty request (`new <Request>()`) or a single message: WireMock.Net decodes everything after the first frame header
    as one message, so a second one fails the match and the client gets WireMock's 404 (`Unimplemented`). A
    bidirectional call gets its reply only after the client finishes sending.
  - Beyond that (a delay between replies, matching a client stream's messages, a back-and-forth bidirectional call),
    check the current docs before deciding: WireMock.Net's (https://wiremock.org/dotnet/request-matching-protobuf/ and
    its release notes; support may have grown), and WireMock (Java)'s gRPC extension (https://wiremock.org/docs/grpc/,
    examples in https://github.com/wiremock/wiremock-grpc-demos), which matches any message of a client stream but
    also sends one reply and answers a bidirectional call only after the client finishes. Moving to it means another
    container, its own mapping format and descriptor files instead of the `.proto`. Ask the user before switching
    servers or adding a fake gRPC service to the tests; until then stay on WireMock.Net and report the test that
    couldn't be written.
- An `AddExternalService` with a fixed URL (no parameter) can't be faked, and `ApiFixture` fails the session on
  purpose. Always use a parameter.

## Identity providers

JwtBearer with an `Authority` (Keycloak, Entra, IdentityServer, the product's own identity service) or a symmetric key in
config: how the tests get a token, and the WireMock identity provider recipe, are in peers-and-auth.md, Auth.

## Anything else in compose

`builder.AddContainer("<name>", "<image>", "<tag>")` with `.WithEnvironment(...)`, `.WithHttpEndpoint(targetPort: <port>)` or
`.WithEndpoint(targetPort: <port>, scheme: "tcp")`, and `.WithBindMount(...)` for its init files. Hand it to the API
with `WithEnvironment("<Key>", container.GetEndpoint("<endpoint>"))`. Examples: Mailpit/MailHog for SMTP, MinIO for S3,
Seq (drop it: the tests have their own dashboard).

## Local-only apps (`aspire run` only, removed in the tests)

| Found | AppHost |
| --- | --- |
| Vite app (`vite` in `package.json`) | `Aspire.Hosting.JavaScript` → `AddViteApp("web", "../web")` |
| Other npm apps (next, angular, react-scripts) | `Aspire.Hosting.JavaScript` → `AddJavaScriptApp("web", "../web", "<script>")` |
| Blazor Server, MVC or Razor UI projects (not the product's services: those are peers, and run) | `AddDotnetProject("<name>", "<path>.csproj")` |

Hand the app the API's URL under the env name it reads (`VITE_API_URL`, `services__api__http__0`, …), from the
endpoint both API modes have (`http`: the container has no `https`). Add the app's resource name to `LocalOnlyApps` in
`ApiFixture`, with the resources Aspire adds for it: `<name>-installer` for `WithNpm`/`WithYarn`/`WithPnpm` and the
JavaScript apps, `<name>-browser-logs` for `WithBrowserLogs()`. Dev-tool sidecars (`WithPgAdmin` → `pgadmin`, RedisInsight,
Kafka UI, a Mailpit UI) are local-only too.
