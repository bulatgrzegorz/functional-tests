# Test patterns

For services that need more than a write and a read back. Each one keeps the suite parallel-safe and every test in its
own trace.

## Tenants

Find how the tenant is resolved (header, claim, host, route; after sign-in the token's claim usually wins). Take at
least two tenants from seed data, or create them once per session, never per test when provisioning is slow; keep the
seeded identities in one file that names the AppHost resource that seeds them. Make one happy path a cross-tenant
check: create as A, read as A, read as B gets 404/403. The check must use an operation both tenants may call (a plan
that gates a feature answers 426 for the other tenant, which proves nothing).

## Restarts

Durable state across restarts (resumable workflows, an outbox, schedulers, sagas): a `[NotInParallel]` test restarts the
API in between. Add `RestartApiAsync()` to `ApiFixture`:

- InProcess: keep the environment `ApiHosts.InProcessEnvironmentAsync` returned in a field (the reference passes it
  inline), dispose `LocalAppFixture`, create a new one from it, `StartServer()` it (outside `SuppressInstrumentationScope`,
  as the reference does), `WaitUntilHealthyAsync`, and swap `_createHttpClient`. Clients created before the restart
  point at the disposed server: create them after it.
- Aspire and Container: `App.ResourceCommands.ExecuteCommandAsync(ApiName, KnownResourceCommands.RestartCommand)`, check
  `Success` and throw with `Message` (`ErrorMessage` is obsolete in Aspire 17), then
  `App.ResourceNotifications.WaitForResourceHealthyAsync(ApiName)` with a `ResourceTimeout` token.

Never restart infrastructure: the point is that the stores keep the state.

## Calls from background work

Calls the API makes from a queue or job that drops the trace (webhooks, outbox relays, schedulers): give each test a
path or key of its own (`/webhooks/{appId}`), define that stub with `MatchTrace = false`, and assert on what WireMock
received, filtered by that path: `App.Wiremock.GetRequestsAsync()` from a test (`WireMock.GetRequestsAsync()` inside a
stub). Poll with a timeout sized from the job's interval, inside `SuppressInstrumentationScope` so the polling doesn't
fill the test's trace. Report that the trace stops there.

URLs users configure at runtime (webhook targets, callbacks, per-tenant endpoints) are data, not config: the test gives
`WireMock.UrlForApi` (right for every API host) plus its own path through the API. An SSRF filter that blocks private
addresses needs WireMock's host allow-listed the way the repo's test compose does (a setting only the tests set, below).

## Server-generated sequences

`count + 1`, `MAX + 1`, a unique "number" column: they collide across parallel tests whatever their keys. Put the tests
that create them in one scope under `[NotInParallel("<scope>")]`, or give each its own scope (a tenant, an account).

## Readiness beyond health

If health answers 200 before the API can serve (a node it syncs with, a warm-up: BTCPay's `synchronized`), wait for
that signal too, in every mode, before the first test: in `ApiFixture.InitializeAsync`, after the reference's waits.

## Settings only the tests set

A setting the tests need but `aspire run` must not get (an SSRF allow-list for WireMock, a temp path for a file store):
not a parameter, because an empty one counts as missing and `aspire run` stops to ask. Read it from configuration in a
callback, and set it in `ApiFixture.ConfigureBuilder`:

```csharp
api.WithEnvironment(ctx =>
{
    if (builder.Configuration["SsrfExceptions"] is { Length: > 0 } hosts) ctx.EnvironmentVariables["BTCPAY_SSRFEXCEPTIONS"] = hosts;
});
```

File stores and data directories: a local store (assets, uploads) or a data directory in the user's home
(`~/.btcpayserver`) is the one `aspire run` uses, in Aspire and InProcess modes. Point it at a temp path this way, or
report it.

## Secrets the API needs

A secret the API needs to start or the tests need to sign in (a signing key, a bootstrap admin password):
`builder.AddParameter("<name>", new GenerateParameterDefault { MinLength = 48, Special = false }, secret: true,
persist: true)`, passed in `Wire`. `ApiFixture.ConfigureBuilder` sets `Parameters:<name>` to a per-run value the tests
know, so nothing lands in the developer's secrets. Tell the user the first `aspire run` stores the generated values in
`~/.aspire/secrets/<UserSecretsId>/`.
