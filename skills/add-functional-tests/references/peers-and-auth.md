# First-party peers and auth

## What a peer is

A first-party peer is another service of the same product, in this repo, that the API works with: it calls the peer
(HTTP, gRPC), takes tokens from it, or exchanges messages with it. A worker of the API's own service (same code, same
stores and queues, often behind a `RunJobsInProcess`-style switch) is a peer too. Peers run in the tests for real, with
their stores, so the tests cover the real contracts: a gRPC schema, an event's shape, a token's issuer. Bugs that only
show when the services meet (a shared queue, a startup order, a crash on an empty database) show up here and nowhere
else.

Map, before you ask: who calls whom, under which config key, who publishes and consumes each message, and which
service issues and which validate the tokens.

## AppHost

- A resource each (`AddDotnetProject`), with its own databases and brokers, `WithHttpHealthCheck` on its health path,
  and `WaitFor(peer)` from every resource that calls it.
- Hand every service the address of each peer it calls from the peer's endpoint, under the key it reads:
  `WithEnvironment("Grpc__FlightAddress", flight.GetEndpoint("https"))`. Never rely on a fixed `localhost:<port>` in a
  peer's appsettings: the tests' builder gives projects random ports, even ones the AppHost pins. A container caller
  gets a reachable address from the endpoint reference by itself (Aspire 17: `https://aspire.dev.internal:<port>`
  through its container tunnel, with the dev certificate trusted).
- The identity service's endpoint goes to every service that validates its tokens (`Jwt__Authority` or its key on all
  of them, the identity service included), not only to the API. Keep its issuer fixed (`IssuerUri`), so a token reads
  the same from every address.
- gRPC between projects goes over the peer's https endpoint: its http one also serves HTTP/1.1, so there is no h2c.
  Between containers (Container mode runs every peer from its image): an HTTP/2-only port, container-mode.md, Peers.
- Instrument every peer the journeys cross (SKILL.md step 6), or its part of each trace stays empty.

## ApiFixture

Peers and their stores are not in `LocalOnlyApps`. To arrange data in them and check effects, add a client for their
own APIs. It is not in the reference:

```csharp
// The peers' own APIs, to arrange data and check effects. Every mode: peers always run as Aspire resources.
private static readonly ApiTracingHandler PeerHandler = new()
{
  InnerHandler = new SocketsHttpHandler { ActivityHeadersPropagator = null, UseCookies = false, AllowAutoRedirect = false },
};

public HttpClient ServiceClient(string resource, string endpoint = "http", string? token = null)
{
  var client = new HttpClient(PeerHandler, disposeHandler: false) { BaseAddress = App.GetEndpoint(resource, endpoint) };
  if (token is not null) client.DefaultRequestHeaders.Authorization = new("Bearer", token);
  return client;
}
```

InProcess mode: the API is in memory, so no peer can reach it. TUnit's "dropped environment variable" and "dropped
endpoint reference" lines name the peers that lost their address for it. A journey through a peer that calls the API
back (a gateway in front of it, a callback, gRPC to the API) is InProcess-incompatible: report it, keep the test.

## Tests

- Arrange data through the peers' own APIs or their supported seed setup, with the test's own keys
  (`IdGenerator.GetStringId()`). Respect their column limits and uniqueness rules: a peer's 400 is usually the test's
  data (a 16-character key in a 10-character column, a model name that must be unique).
- Peers' reads can be eventually consistent: a read model updated after the write, a consumer that creates a record
  from an event. Poll for the state you need before acting and for the effect after, with a timeout and a failure
  message that says what was last seen (the last status and body).
- When a peer's entry point can't be driven headlessly (an endpoint that takes only its own cookie), the test plays
  that one step (publishes the peer's event on the broker, dependencies.md) and the report says so.
- In the report, say which services each journey ran through and which step, if any, the test played.

## Scoped to one service

Only when the user asked to test one service on its own (step 4, Scope). The peers still run under `aspire run`; in
the tests they are removed and faked:

- The API's keys for each peer become `AddExternalService("<peer>-<kind>", AddParameter("<peer>-<kind>-url"))`, named
  by what it is (`identity-authority`, `flight-grpc`): resource names are global, and a database is often named after
  the service. Set the parameter's default in code with `??=`, from the same choice the AppHost makes (its launch
  profile, http or https), so `aspire run` still reaches the real peer and the tests override it.
- `LocalOnlyApps` lists the peers. TUnit drops env values that point at a removed resource, which is why the edge to
  each peer must be a parameter.
- The test plays the peers that talk to the API over a broker: it publishes what they would send, with its trace, and
  reads what the API sends them.
- A peer that is the identity service becomes the WireMock identity provider below. gRPC peers: dependencies.md, gRPC.

## Auth

The question in step 4, with its options in this order (offer the ones that fit):

1. **The product's own identity service, for real** (Recommended when there is one): tests get tokens from its token
   endpoint with a grant its config already defines (a password grant for a seeded user, client credentials), asking
   for every scope the services' policies check. If no grant works headlessly, offer *a WireMock stand-in for it*
   (below) or *a test client added to its config*.
2. **The API's own login**, when the API is its own identity provider (ASP.NET Identity `MapIdentityApi`, an in-app
   token endpoint, OpenIddict): each test registers and signs in as its own user, or as a bootstrap admin the AppHost
   configures when there is no sign-up (a secret parameter, test-patterns.md, Secrets the API needs).
3. **The API's own Development seed data**: fixed users and keys it creates at startup. Reference its constants from
   the API assembly; don't copy them.
4. **WireMock as the identity provider** (below), for an external IdP.
5. **A test client against a real test IdP** (a tenant the team owns for testing).
6. **Only anonymous happy paths for now.**

Never turn auth off in the API to make tests pass. A token goes on the test's own `HttpClient`
(`App.ApiClient(token, scheme)`; the scheme is `Bearer` unless the API uses its own, like `token <key>`).

Multi-tenant APIs: test-patterns.md, Tenants.

### WireMock as the identity provider

Worked against Duende IdentityServer's API side. The Authority is an external service like any other, so `ApiFixture`
points it at WireMock. An `IdentityProviderStub : ExternalServiceStub`:

- `Initialize()` stubs `GET /.well-known/openid-configuration` (`issuer`, `jwks_uri`) and the JWKS. They go in
  `Initialize`, not per test: JwtBearer fetches them once, outside any test's trace, and caches them.
- The issuer is `WireMock.UrlForApi`. JwtBearer accepts the discovery issuer even when the API pins `ValidIssuers` to
  its Authority URL.
- One `RsaSecurityKey(RSA.Create(2048)) { KeyId = ... }` per session; the JWKS serves it
  (`JsonWebKeyConverter.ConvertFromRSASecurityKey`: `kty`, `kid`, `n`, `e`, `alg = RS256`).
- `CreateToken(...)` signs with `JsonWebTokenHandler` (it comes with JwtBearer through the API reference): issuer,
  the audience and scopes the API checks, `sub` and the claims its endpoints read.
- An http WireMock URL needs `RequireHttpsMetadata = false` in the API's Development config. If the API forces https
  metadata, report it rather than change it.
- A symmetric key in config instead of an Authority: sign with that key, read the way the API reads it; no stub.

For `aspire run`, `Aspire.Hosting.Keycloak` (`AddKeycloak(...).WithRealmImport(dir)`) can stand in when compose already
runs Keycloak.
