# Container mode

The AppHost's `ApiContainer` switch runs the API, and every first-party peer, from its image instead of as a process:
Container mode tests what ships, the images talking to each other over the container network. The tests turn it on with
`TESTS_API_HOST=Container`, and `aspire run -- --ApiContainer true` does the same for a developer. Aspire mode runs them
all as processes; InProcess moves only the API into the test process.

## The image

- **SDK publish** (the reference's): `dotnet publish -t:PublishContainer`, as a one-shot `<name>-image` resource the
  container waits for. Its image is the API's `ContainerRepository`, otherwise its `AssemblyName` lowercased with `.`
  → `-` (`TodoApp.Web` → `todoapp-web`).
- **A Dockerfile**: replace the body of `ApiContainer()` with `builder.AddDockerfile("<name>", <context>,
  <dockerfile>)`. The context is the compose `build.context`, or the folder the Dockerfile's `COPY` lines expect.
- **Both exist** (a Dockerfile and SDK container properties such as `ContainerRepository`, `ContainerFamily` in the
  `.csproj`): ask in step 4 which image CI ships. Prefer the SDK publish when the Dockerfile restores the whole solution
  inside its build (minutes per run, and a 1 GB SDK image), or is a CI pipeline (it runs tests, lint or an npm build);
  say in the report how its image differs. Pass the properties the Dockerfile's API stage uses
  (`-p:SkipSpaPublish=true`), or the publish runs the SPA's `npm ci` and production build on every run.
- An API that bundles a SPA runs `npm install` and a production build in that publish: Node must be new enough
  (troubleshooting.md, Machine).

## Ports

- The container port is the Dockerfile's `EXPOSE`/`ASPNETCORE_HTTP_PORTS`, otherwise 8080. The host port is the API's
  launchSettings HTTP port.
- An https-only launch profile: add `.WithHttpEndpoint(name: "http")` to the project and name it in
  `WithHttpHealthCheck(path, endpointName: "http")`, so the tests and Container mode need no dev certificate; the
  container then takes the https port's number.
- An API that ignores `ASPNETCORE_HTTP_PORTS` (its own listen setting such as `BTCPAY_BIND`, or a configuration it
  rebuilds with `Configuration.Sources.Clear()`) listens on loopback inside the container and is never healthy. Set
  the key it honours to `0.0.0.0:<container port>` (`ASPNETCORE_URLS=http://+:8080`, `BTCPAY_BIND=0.0.0.0:8080`).
- An API that pins its ports in code in some environment (`ConfigureKestrel`, `Listen*`, `UseUrls`) ignores Aspire's
  there: run it in an environment that honours them, or report it.

## Environment

The container gets the environment the project gets from its launch profile. The reference sets
`ASPNETCORE_ENVIRONMENT=Development`; also give it the launch profile's other `environmentVariables` the API needs
(whatever selects its mode, such as `EX_AppMode`, feature flags), and the Dockerfile's `ENV` lines when you use the SDK
publish instead. If the AppHost sets the environment some other way (`WithAspNetCoreEnvironment()`), do it in `Wire`,
so both modes get it. If the API's Development startup can't run in a container (pinned Kestrel ports, dev certificate
files, an SPA proxy), use the environment its Dockerfile uses and pass the keys that environment lacks.

SDK images run as the non-root `app` user: point file stores, logs and SQLite at a writable path (`/tmp/...`) in the
container branch.

## Addresses

- Third parties on this machine (WireMock in the tests, a local stand-in for `aspire run`): rewrite `localhost` to
  `host.docker.internal` in every third-party URL parameter (loop over all of them; the reference has one). If a peer
  project uses the same third party, rewrite the container's environment value instead of the parameter: a host
  process can't resolve `host.docker.internal` everywhere.
- Brokers with separate container listeners (Kafka): keep the reference's internal endpoint.
- Peers: endpoint references give the container a reachable address by themselves (peers-and-auth.md, AppHost).
- URLs the API hands back to clients (presigned storage URLs, public file links, callbacks) must reach the host too:
  compose often has a separate public-URL key for them (`PresignServiceUrl`); set it in `Wire`.

## Resources that use the API

If other resources use the API's builder (`WaitFor(api)`, `WithReference(api)`, helper methods), use what `Wire`
returns, typed `IResourceBuilder<IResourceWithEndpoints>` (both branches give it; `Wire<T>` needs its `class`
constraint for that). Replace `WithReference(api)` with `WithReference(api.GetEndpoint("http"))`, because a container has
no service discovery (keep the project reference in the project branch when an app needs its https endpoint), widen
helper parameters typed `DotnetProjectResource`, and build the AppHost in both modes.

## Peers

Every first-party service goes through the same switch (worked on booking-microservices: Identity, Flight, Passenger
and Booking as four images):

- One helper per service, `Service(name, ...)`: a project or a container, then the same wiring for both. Wiring every
  service needs goes in a generic `Common<T>` (references, waits, health check); each service's own keys come as an
  `Action<IResourceBuilder<IResourceWithEnvironment>>` (both builders convert to it), and the helper returns
  `IResourceBuilder<IResourceWithEndpoints>`, which `GetEndpoint` and `WaitFor` take.
- One image publish at a time: chain each `<name>-image` executable on the previous one's `WaitForCompletion`. They
  build the same shared projects, and parallel builds collide on their `obj` folders.
- A peer's host port: its launchSettings HTTP port, as for the API, so a local-only app that calls it on a fixed
  `localhost` port (a gateway) still finds it under `aspire run`.
- gRPC between containers: a container has no dev certificate, and Kestrel serves HTTP/2 without TLS (h2c) only on a
  port that speaks nothing else. Give each container a second endpoint, `WithHttpEndpoint(targetPort: 8081, name:
  "grpc")`, with `Kestrel__Endpoints__Http__Url=http://+:8080`, `Kestrel__Endpoints__Grpc__Url=http://+:8081` and
  `Kestrel__Endpoints__Grpc__Protocols=Http2`, and hand callers `GetEndpoint("grpc")` in container mode (`https` for
  projects).
- A service that writes under `/app` (Duende IdentityServer's signing keys, a `keys/` folder): SDK images run as the
  non-root `app` user. Publish with `-p:ContainerUser=root` when its Dockerfile runs as root anyway (no `USER` line),
  and say so; otherwise point the path at `/tmp`.
- Memory: four .NET containers next to the stores need a VM of about 6 GB (troubleshooting.md, Machine).

## Pinned host ports

The tests' builder randomizes proxied ports, pinned ones included. An endpoint with `isProxied: false` keeps its
fixed port, which collides with the developer's `aspire run` and with parallel CI jobs: clear it in `ApiFixture`'s
container loop (`endpoint.Port = null`), once `Wire` hands the API every address (turn `localhost:<port>` literals in
the AppHost into endpoint expressions first).
