using Grpc.Core;
using Inventory.Grpc;
using OpenTelemetry;
using OpenTelemetry.Trace;

// Stand-in for the third-party inventory service the API calls, so `aspire run` works end to end on a laptop.
// The tests never run it: they point the API at a WireMock fake they control per test.
var builder = WebApplication.CreateBuilder(args);

builder.Services.AddOpenTelemetry()
    .WithTracing(tracing => tracing.AddAspNetCoreInstrumentation())
    .UseOtlpExporter(); // endpoint and service name come from OTEL_* set by Aspire

builder.Services.AddGrpc();

var app = builder.Build();

app.MapGet("/inventory/{sku}", (string sku) => new
{
    Inventory = sku switch
    {
        "SKU-001" => 100, 
        "SKU-002" => 0, 
        _ => 5
    }
});

// gRPC without TLS needs an HTTP/2-only port: the "grpc" endpoint in appsettings.json.
app.MapGrpcService<ReservationsService>();

app.Run();

class ReservationsService : Reservations.ReservationsBase
{
    public override Task<ReserveReply> Reserve(ReserveRequest request, ServerCallContext context) =>
        Task.FromResult(new ReserveReply { ReservationId = Guid.NewGuid().ToString() });

    public override async Task ListReservations(ListReservationsRequest request, IServerStreamWriter<ReserveReply> responseStream,
        ServerCallContext context)
    {
        foreach (var _ in Enumerable.Range(0, 2))
            await responseStream.WriteAsync(new ReserveReply { ReservationId = Guid.NewGuid().ToString() });
    }
}
