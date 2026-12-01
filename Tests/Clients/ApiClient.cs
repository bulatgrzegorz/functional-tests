namespace Tests.Clients;

public class ApiClient(HttpClient client)
{
    public Task<HttpResponseMessage> PostOrder(string sku, int quantity) => client.PostAsJsonAsync("/api/orders", new { Sku = sku, Quantity = quantity });
    public Task<HttpResponseMessage> GetReservations(string sku) => client.GetAsync($"/api/reservations/{sku}");
}