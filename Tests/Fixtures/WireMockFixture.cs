using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;
using Google.Protobuf;
using Google.Protobuf.Reflection;
using Grpc.Core;
using Microsoft.AspNetCore.WebUtilities;
using WireMock.Admin.Mappings;
using WireMock.Admin.Requests;
using WireMock.Net.Testcontainers;

namespace Tests.Fixtures;

public class WireMockFixture : FixtureBase
{
    // gRPC without TLS needs HTTP/2 from the first byte, which a port serving HTTP/1.1 can't offer: a second port.
    private const int GrpcPort = 9090;
    private WireMockContainer _container = null!;
    public string UrlForApi => ForApi(_container.GetPublicUrl());
    public string GrpcUrlForApi => ForApi(_container.GetMappedPublicUrl(GrpcPort));

    // Containers on Aspire's network reach the host-published port through the Docker host alias.
    private static string ForApi(string url) =>
        (ApiFixture.Mode == ApiHost.Container ? new UriBuilder(url) { Host = "host.docker.internal" }.Uri.ToString() : url).TrimEnd('/');
    
    protected override async Task Initialize()
    {
        _container = new WireMockContainerBuilder().AddUrl($"grpc://*:{GrpcPort}").Build();
        // Testcontainers waits for the port with no timeout; a lost port forward (Podman) would hang the session silently.
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try
        {
            await _container.StartAsync(timeout.Token);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested)
        {
            throw new InvalidOperationException("WireMock didn't become ready in 3 minutes (a lost container port forward?); rerun.");
        }
    }
    
    public override async ValueTask DisposeAsync()
    {
        try
        {
            await _container.DisposeAsync();
        }
        catch
        {
            // ignored
        }
    }

    public async Task DefineMock(MockedRequest request, MockedResponse response)
    {
        var adminClient = _container.CreateWireMockAdminClient();

        var mappingModel = new MappingModelBuilder()
            .WithRequest(r =>
                r.WithAddress(request.Path)
                    .WithMethod(request.Method)
                    .WithBody(request.Body, request.BodyMatcher)
                    .WithHeaders(request.Headers, request.MatchTrace)
                    .WithConfiguration(request.Configure)
                    .Build())
            .WithResponse(r =>
                r.WithBody(response.Body)
                    .WithStatusCode(response.StatusCode)
                    .WithHeaders(response.Headers.ToDictionary(x => x.Key, x => (object)x.Value))
                    .WithConfiguration(response.Configure)
                    .Build())
            .Build();
        
        var mappingResponse = await adminClient.PostMappingAsync(mappingModel);
        if(!string.IsNullOrWhiteSpace(mappingResponse.Error)) throw new InvalidOperationException(mappingResponse.Error);
    }
    
    // A gRPC call to the RPC that takes this request (and returns these responses): a POST to /<package>.<Service>/<Method>,
    // matched on the request fields that are set (none set: any request), answered with the response message (several for
    // a server stream, sent together), or with a status alone (the grpc-status trailer, over HTTP 200).
    public Task DefineGrpcMock(IMessage request, params IMessage[] responses) =>
        DefineGrpcMock(GrpcMethod(request, responses.FirstOrDefault()), request, responses);
    public Task DefineGrpcMock(IMessage request, StatusCode status) => DefineGrpcMock(GrpcMethod(request, null), request, [], status);

    // Names the RPC itself, for when its messages don't identify it: two RPCs with the same request and reply types, or a
    // service in another .proto than both messages (google.protobuf.Empty in). From a stub, look the RPC up once by its
    // name in the .proto, and pass it to each mock of that RPC:
    //
    //   private static readonly MethodDescriptor Reserve = Reservations.Descriptor.FindMethodByName("Reserve");
    //
    //   public Task SetupReservation(string sku, string reservationId) =>
    //       WireMock.DefineGrpcMock(Reserve, new ReserveRequest { Sku = sku }, [new ReserveReply { ReservationId = reservationId }]);
    //
    //   public Task SetupReservationRefused(string sku) =>
    //       WireMock.DefineGrpcMock(Reserve, new ReserveRequest { Sku = sku }, [], StatusCode.FailedPrecondition);
    private Task DefineGrpcMock(MethodDescriptor method, IMessage request, IMessage[] responses, StatusCode status = StatusCode.OK)
    {
        // WireMock decodes the request with the .proto, linked into Tests at the path protoc gave it, and its C# type names.
        var proto = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, method.File.Name));
        return DefineMock(new MockedRequest()
            {
                Method = Method.Post,
                Path = $"/{method.Service.FullName}/{method.Name}",
                Configure = request.CalculateSize() == 0 ? null : r => r.WithBody(b => b.WithMatcher(m => m
                    .WithName("ProtoBufMatcher")
                    .WithPattern(proto)
                    .WithProtoBufMessageType(method.InputType.ClrType.FullName)
                    .WithContentMatcher(c => c.WithName("JsonPartialMatcher").WithPattern(ProtoJson.Format(request))))),
            },
            new MockedResponse()
            {
                StatusCode = 200,
                Headers = [("Content-Type", "application/grpc")],
                Configure = r => (responses.Length == 0 ? r : r.WithBodyAsBytes(GrpcFrames(responses)))
                    .WithTrailingHeaders(new Dictionary<string, object> { ["grpc-status"] = ((int)status).ToString() })
            });
    }

    // The RPC taking this request (and returning this reply), from the services of the .proto files the messages come from.
    // shortcut: misses a service in another .proto than both messages (google.protobuf.Empty in, status only); pass the
    // method then.
    private static MethodDescriptor GrpcMethod(IMessage request, IMessage? response)
    {
        var methods = new[]
            {
                request.Descriptor.File, 
                response?.Descriptor.File
            }.OfType<FileDescriptor>()
            .Distinct()
            .SelectMany(f => f.Services)
            .SelectMany(s => s.Methods)
            .Where(m => 
                m.InputType == request.Descriptor && 
                (response is null || m.OutputType == response.Descriptor))
            .ToList();
        
        return methods.Count == 1 ? 
            methods[0] : 
            throw new InvalidOperationException(
            $"{methods.Count} RPCs take {request.Descriptor.FullName}{(response is null ? "" : $" and return {response.Descriptor.FullName}")}: pass the method to DefineGrpcMock.");
    }

    // The HTTP body of a gRPC reply, built here so WireMock sends it byte for byte. gRPC puts each message in a frame:
    //
    //   [0]            1 byte   compressed flag: 0, not compressed
    //   [1..4]         4 bytes  message length, big-endian
    //   [5..5+length]           the message, protobuf-encoded
    //
    // The frames go back to back: one for a unary reply, one per message of a server stream, none for a status alone.
    // The call's status isn't in the body: it's the grpc-status trailer, sent after it.
    private static byte[] GrpcFrames(IMessage[] messages) =>
    [
        .. messages.SelectMany(m =>
        {
            var frame = new byte[5 + m.CalculateSize()];
            BinaryPrimitives.WriteInt32BigEndian(frame.AsSpan(1), frame.Length - 5);
            m.WriteTo(frame.AsSpan(5));
            return frame;
        })
    ];

    // Protobuf JSON as WireMock's request matching reads it: the proto's field names, enums as numbers.
    // shortcut: int64 fields (strings in protobuf JSON) and well-known types (Timestamp) are untested in request matching;
    // check them when a contract uses one.
    private static readonly JsonFormatter ProtoJson =
        new(JsonFormatter.Settings.Default.WithPreserveProtoFieldNames(true).WithFormatEnumsAsIntegers(true));

    // What the API sent: for calls a stub can't match by the test's trace (background work, binary bodies), filter these
    // by a path or key the test owns.
    public async Task<IList<LogEntryModel>> GetRequestsAsync() => await _container.CreateWireMockAdminClient().GetRequestsAsync();

    public class MockedRequest
    {
        public required Method Method { get; init; } = Method.Get;
        public string Path { get; init; } = string.Empty;
        public object? Body { get; init; }
        public BodyMatcher BodyMatcher { get; init; } = BodyMatcher.Exact;
        public List<(string Key, string Value)> Headers { get; init; } = [];
        // Off for calls the API makes outside the test's trace (a queue, a scheduled job): match a path the test owns.
        public bool MatchTrace { get; init; } = true;
        public Func<RequestModelBuilder, RequestModelBuilder>? Configure { get; init; } = null;
    }

    public class MockedResponse
    {
        public required int StatusCode { get; init; }
        public List<(string Key, string Value)> Headers { get; init; } = [];
        public object? Body { get; init; }
        public Func<ResponseModelBuilder, ResponseModelBuilder>? Configure { get; init; } = null;
    }
    
    public enum Method{Get, Post, Delete, Put, Patch, Head, Options, Trace}
    public enum BodyMatcher{Exact, JsonPartialWildcard, Regex}


}

public static class MockBuilderExtensions
{
    extension(ResponseModelBuilder responseModelBuilder)
    {
        public ResponseModelBuilder WithConfiguration(Func<ResponseModelBuilder, ResponseModelBuilder>? configure)
        {
            return configure is null ? responseModelBuilder : configure.Invoke(responseModelBuilder);
        }
        
        public ResponseModelBuilder WithBody(object? body)
        {
            if(body is null) return responseModelBuilder;

            var bodyPattern = body switch
            {
                string value => value,
                _ => JsonSerializer.Serialize(body)
            };
            
            responseModelBuilder = responseModelBuilder.WithBody(bodyPattern);
            
            return responseModelBuilder;
        }
    }

    extension(RequestModelBuilder requestModelBuilder)
    {
        public RequestModelBuilder WithConfiguration(Func<RequestModelBuilder, RequestModelBuilder>? configure)
        {
            return configure is null ? requestModelBuilder : configure.Invoke(requestModelBuilder);
        }

        public RequestModelBuilder WithMethod(WireMockFixture.Method method)
        {
            return method switch
            {
                WireMockFixture.Method.Get => requestModelBuilder.UsingGet(),
                WireMockFixture.Method.Post => requestModelBuilder.UsingPost(),
                WireMockFixture.Method.Delete => requestModelBuilder.UsingDelete(),
                WireMockFixture.Method.Put => requestModelBuilder.UsingPut(),
                WireMockFixture.Method.Patch => requestModelBuilder.UsingPatch(),
                WireMockFixture.Method.Head => requestModelBuilder.UsingHead(),
                WireMockFixture.Method.Options => requestModelBuilder.UsingOptions(),
                WireMockFixture.Method.Trace => requestModelBuilder.UsingTrace(),
                _ => throw new ArgumentOutOfRangeException(nameof(method), method, null)
            };
        }

        public RequestModelBuilder WithAddress(string url)
        {
            ArgumentNullException.ThrowIfNull(url);
            
            var pathParts = url.Split('?', 2,  StringSplitOptions.RemoveEmptyEntries);
            
            requestModelBuilder = requestModelBuilder.WithPath(pathParts[0]);
            if(pathParts.Length <= 1 || string.IsNullOrWhiteSpace(pathParts[1])) return requestModelBuilder;
            
            var @params = QueryHelpers.ParseQuery(pathParts[1]).Select(x =>
            {
                return new ParamModel()
                {
                    IgnoreCase = true,
                    Name = x.Key,
                    Matchers = x.Value.Select(v => new MatcherModel()
                    {
                        IgnoreCase = true,
                        Name = "WildcardMatcher",
                        Pattern = v
                    }).ToArray()
                };
            });
            
            requestModelBuilder = requestModelBuilder.WithParams(@params.ToList);
            
            return requestModelBuilder;
        }

        public RequestModelBuilder WithHeaders(List<(string Key, string Value)> headers, bool matchTrace)
        {
            List<HeaderModel> headerModels = [];

            if (matchTrace && Activity.Current is not null)
            {
                var traceId = Activity.Current.TraceId.ToString();
                headerModels.Add(new HeaderModel()
                {
                    Name = "traceparent",
                    IgnoreCase = true,
                    Matchers = [
                    new MatcherModel()
                    {
                        IgnoreCase = true,
                        Name = "WildcardMatcher",
                        Pattern = $"*{traceId}*"
                    }]
                });
            }

            if (headers is { Count: > 0 })
            {
                headerModels.AddRange(headers.Select(x => new HeaderModel()
                {
                    Name = x.Key,
                    IgnoreCase = true,
                    Matchers = [
                        new MatcherModel()
                        {
                            IgnoreCase = true,
                            Name = "WildcardMatcher",
                            Pattern = x.Value
                        }
                    ]
                }));
            }
            
            if(headerModels.Count == 0) return requestModelBuilder;
            
            requestModelBuilder = requestModelBuilder.WithHeaders(headerModels);
            
            return requestModelBuilder;
        }

        public RequestModelBuilder WithBody(object? body, WireMockFixture.BodyMatcher bodyMatcher)
        {
            if(body is null) return requestModelBuilder;

            var matcherName = bodyMatcher switch
            {
                WireMockFixture.BodyMatcher.Exact => "ExactMatcher",
                WireMockFixture.BodyMatcher.JsonPartialWildcard => "JsonPartialWildcardMatcher",
                WireMockFixture.BodyMatcher.Regex => "RegexMatcher",
                _ => throw new ArgumentOutOfRangeException(nameof(bodyMatcher), bodyMatcher, null)
            };

            var bodyPattern = body switch
            {
                string value => value,
                _ => JsonSerializer.Serialize(body)
            };

            requestModelBuilder = requestModelBuilder.WithBody(x =>
            {
                x.WithMatcher(mb => mb
                    .WithName(matcherName)
                    .WithPattern(bodyPattern)
                    .WithIgnoreCase(true));
            });

            return requestModelBuilder;
        }
    }
}