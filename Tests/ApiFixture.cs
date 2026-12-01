extern alias apphost;

using System.Diagnostics;
using Aspire.Hosting;
using Aspire.Hosting.ApplicationModel;
using Aspire.Hosting.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using OpenTelemetry;
using Tests.Clients;
using Tests.Fixtures;
using Tests.Stubs;
using TUnit.Aspire;

namespace Tests;

// Test overlay on the AppHost: the topology, schema, topic and wiring all come from AppHost.cs.
// This class only says what differs in a test - fakes for third parties, where telemetry goes, where the API runs.
public class ApiFixture : AspireFixture<apphost::Projects.AppHost>
{
  private const string ApiName = "api"; // the API's resource name in the AppHost
  private const string HealthPath = "/health"; // as in the AppHost's WithHttpHealthCheck

  [ClassDataSource<AspireDashboardFixture>(Shared = SharedType.PerTestSession)]
  public required AspireDashboardFixture AspireDashboard { get; init; }

  [ClassDataSource<WireMockFixture>(Shared = SharedType.PerTestSession)]
  public required WireMockFixture Wiremock { get; init; }

  [ClassDataSource<InventoryServiceStub>(Shared = SharedType.PerTestSession)]
  public required InventoryServiceStub InventoryStub { get; init; }

  // A test's auth goes on its own HttpClient, never on the shared handler.
  public ApiClient ApiClient(string? accessToken = null, string scheme = "Bearer")
  {
    var client = _createHttpClient();
    if (accessToken is not null) client.DefaultRequestHeaders.Authorization = new(scheme, accessToken);
    return new(client);
  }
  public KafkaClient KafkaClient(string topic) => new(_kafkaBootstrapServers, topic);

  public static ApiHost Mode => TestsConfiguration.ApiHost;
  private IResource _api = null!;
  private LocalAppFixture? _inProcessApi;
  private Func<HttpClient> _createHttpClient = null!;
  private string _kafkaBootstrapServers = null!;

  // The first run pulls images and builds the API; in Container mode the image build counts too.
  protected override TimeSpan ResourceTimeout => TimeSpan.FromMinutes(Mode == ApiHost.Container ? 10 : 3);

  // Container: the AppHost's own container mode (it builds the image and runs it). An arg, because the AppHost reads it
  // while building the model, before ConfigureBuilder.
  protected override string[] Args => Mode == ApiHost.Container ? ["--ApiContainer=true"] : [];

  // One-shots something waits to complete (the API's image build, a migrator, a seeder - the API's or a peer's): they exit
  // when done and never report healthy. Whoever waits for them covers them.
  private string[] _completions = [];
  protected override bool ShouldWaitForResource(IResource resource) => !_completions.Contains(resource.Name) && base.ShouldWaitForResource(resource);

  // Started by `aspire run`, not by the tests: UIs, dev tools, stand-ins for third parties (WireMock fakes those).
  private static readonly string[] LocalOnlyApps = ["inventory-service-example"];

  // The in-process host replaces the AppHost's project (TUnit also drops its children and edges to it).
  protected override IEnumerable<string> ResourcesToRemove() => Mode == ApiHost.InProcess ? [.. LocalOnlyApps, ApiName] : LocalOnlyApps;

  protected override void ConfigureBuilder(IDistributedApplicationTestingBuilder builder)
  {
    ConfigureExternalServicesAddresses(builder);
    
    builder.Configuration["ASPIRE_DASHBOARD_OTLP_ENDPOINT_URL"] = AspireDashboardFixture.OtlpGrpcEndpoint;

    // A persistent container, a fixed container name or a named data volume would be the developer's own `aspire run`
    // one: the tests would recreate it with their passwords and write into its data. Each test run gets fresh ones,
    // removed when it ends (no lifetime annotation is Session). IsContainer: emulators (Azurite) are containers too.
#pragma warning disable ASPIREPERSISTENCE001
    foreach (var container in builder.Resources.Where(r => r.IsContainer()))
      foreach (var annotation in container.Annotations.Where(a => a is PersistenceAnnotation or ContainerLifetimeAnnotation
                 or ContainerNameAnnotation or ContainerMountAnnotation { Type: ContainerMountType.Volume, Source.Length: > 0 }).ToList())
        container.Annotations.Remove(annotation);
#pragma warning restore ASPIREPERSISTENCE001

    _api = builder.Resources.Single(r => r.Name == ApiName);
    _completions = [.. builder.Resources.SelectMany(r => r.Annotations.OfType<WaitAnnotation>())
      .Where(w => w.WaitType == WaitType.WaitForCompletion).Select(w => w.Resource.Name).Distinct()];

    // Health checks fail by design while containers boot; TUnit reports any resource that never becomes healthy.
    builder.Services.AddLogging(logging => logging.AddFilter("Microsoft.Extensions.Diagnostics.HealthChecks", LogLevel.None));
  }

  public override async Task InitializeAsync()
  {
    // Keep Aspire's own HTTP traffic (DCP, health checks, OTLP forwarding) out of the test traces. Suppression stops
    // recording, not propagation: without clearing the current activity, the health-check loops started here would
    // send the traceparent of whichever test started this fixture, for the whole session.
    Activity.Current = null;
    using (SuppressInstrumentationScope.Begin())
    {
      await base.InitializeAsync();

      _kafkaBootstrapServers = (await GetConnectionStringAsync("kafka"))!;

      if (Mode == ApiHost.InProcess)
      {
        // The project is removed, so nothing waited for what it waits for (a migrator's completion): wait here, with the
        // same limit (a dependency that was removed too would otherwise hang the session).
        using var timeout = new CancellationTokenSource(ResourceTimeout);
        await App.ResourceNotifications.WaitForDependenciesAsync(_api, timeout.Token);
        _inProcessApi = new LocalAppFixture(await ApiHosts.InProcessEnvironmentAsync(_api, App));
      }
      else
      {
        // Not CreateHttpClient(ApiName), whose factory Aspire's health checks share. ApiTracingHandler makes the call's span
        // and sends its traceparent, so .NET's own (a second span per call) is off: ActivityHeadersPropagator = null.
        // Every test's client shares this handler, so no cookies: one test's login would be every test's. Auth goes on the
        // test's own HttpClient (an Authorization or Cookie header), as in InProcess mode, which has no cookie jar either.
        // No redirects followed either, like the in-process client: a 302 reads the same in every host.
        var handler = new ApiTracingHandler { InnerHandler = new SocketsHttpHandler { ActivityHeadersPropagator = null, UseCookies = false, AllowAutoRedirect = false } };
        var url = App.GetEndpoint(ApiName, "http"); // by name: a project with an https profile has both
        _createHttpClient = () => new HttpClient(handler, disposeHandler: false) { BaseAddress = url };
      }
    }

    if (_inProcessApi is not null)
    {
      // Started here, once: WebApplicationFactory starts on the first CreateClient, and parallel first calls would each
      // start a host (each running the API's startup work - migrations, consumers - at the same time). Outside the
      // suppression: the API's hosted services keep the context they start in, and suppressed they'd never trace their
      // background work (consumers, deliveries). Its startup work shows as traces of their own, as in Aspire mode.
      _inProcessApi.StartServer();
      using (SuppressInstrumentationScope.Begin())
      using (var client = _inProcessApi.Server.CreateClient())
        await WaitUntilHealthyAsync(client);
      _createHttpClient = _inProcessApi.CreateClient;
    }
  }

  // Aspire waits for the AppHost's health check; in-process, the same wait before the first test calls (an API with
  // startup work - migrations, seeding, index creation - answers 503 until it is done).
  private async Task WaitUntilHealthyAsync(HttpClient client)
  {
    var deadline = DateTime.UtcNow + ResourceTimeout;
    while (true)
    {
      using var response = await client.GetAsync(HealthPath);
      if (response.StatusCode == System.Net.HttpStatusCode.OK) return;
      if (DateTime.UtcNow > deadline) throw new TimeoutException($"The in-process API answered {(int)response.StatusCode}, not 200, on {HealthPath} after {ResourceTimeout}.");
      await Task.Delay(500);
    }
  }

  public override async ValueTask DisposeAsync()
  {
    // An API whose background work doesn't stop cleanly on shutdown would otherwise fail the last test with it.
    if (_inProcessApi is not null)
      try { await _inProcessApi.DisposeAsync(); }
      catch (Exception e) { Console.WriteLine($"In-process API shutdown failed (reported, not failing the tests): {e}"); }
    await base.DisposeAsync();
  }
  
  private void ConfigureExternalServicesAddresses(IDistributedApplicationTestingBuilder builder)
  {
    foreach (var external in builder.Resources.OfType<ExternalServiceResource>())
    {
      var parameter = external.UrlParameter ?? throw new InvalidOperationException($"External service '{external.Name}' has a fixed URL the tests can't fake; give it a URL parameter.");
      // A gRPC API (named <name>-grpc in the AppHost) gets WireMock's HTTP/2 port.
      builder.Configuration[$"Parameters:{parameter.Name}"] = external.Name.EndsWith("-grpc") ? Wiremock.GrpcUrlForApi : Wiremock.UrlForApi;
    }
  }
}
