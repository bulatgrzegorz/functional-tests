using System.Net;
using Google.Protobuf;
using Grpc.Core;
using Inventory.Grpc;
using Tests.Fixtures;

namespace Tests.Stubs;

public class InventoryServiceStub : ExternalServiceStub
{
    protected override Task Initialize() => Task.CompletedTask;

    public Task SetupInventory(string sku, InventoryResponse response)
    {
        return DefineMock(new WireMockFixture.MockedRequest()
            {
                Method = WireMockFixture.Method.Get,
                Path = $"/inventory/{sku}",
            },
            new WireMockFixture.MockedResponse()
            {
                StatusCode = (int)HttpStatusCode.OK,
                Body = response
            });
    }

    public Task SetupReservation(string sku, string reservationId) =>
        DefineGrpcMock(new ReserveRequest { Sku = sku }, new ReserveReply { ReservationId = reservationId });

    public Task SetupReservations(string sku, params string[] reservationIds) =>
        DefineGrpcMock(new ListReservationsRequest { Sku = sku },
            [.. reservationIds.Select(id => new ReserveReply { ReservationId = id })]);

    public Task SetupReservationRefused(string sku) =>
        DefineGrpcMock(new ReserveRequest { Sku = sku }, StatusCode.FailedPrecondition);
}
