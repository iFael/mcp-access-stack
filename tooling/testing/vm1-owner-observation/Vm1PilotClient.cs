// Observacao do titular, sem permissao de troca. Uso unico no Windows com PowerShell 7.6+.
// Nenhuma configuracao ou credencial de entrada. Login no navegador do titular.
// O registro do cliente e persistente. As duas revogacoes sao solicitadas ao servidor.
// Nao inicia operacoes de manutencao nem fornece uma autorizacao para a VM1.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;

public static class Vm1PilotClient
{
    const string Origin = "https://mcp-access-stack.rafaeldamasio77.workers.dev";
    const string Resource = Origin + "/mcp";
    const string Scope = "workspaces:read";
    const string RepositoryId = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
    const string Trial = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53";
    const string ClientName = "VM1 - observacao sem troca - 6c163088";
    const string Legacy = "1e9cf46ad49287450d03ca697655e141abc89aed";
    const string Reference = "419385503a9f9c47d8613d5ec183f94940d85564";
    const string Plan = "7ed081807a45d5a4b0be1c87538f40819d03c337df131cac533e91c1e05e9fe5";
    static int used;

    static void Require(bool ok) { if (!ok) throw new InvalidOperationException(); }
    static string Value(JsonElement data, string name) => data.GetProperty(name).GetString();
    static bool Only(JsonElement data, string name, string value)
    {
        JsonElement a = data.GetProperty(name);
        return a.GetArrayLength() == 1 && a[0].GetString() == value;
    }
    static string Base64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_');
    static string Nonce(int size = 32) => Base64Url(RandomNumberGenerator.GetBytes(size));
    static StringContent Json(object data) => new StringContent(JsonSerializer.Serialize(data), Encoding.UTF8, "application/json");
    // Uma conexao por chamada. O transporte do .NET pode repetir um GET
    // quando o servidor fecha a conexao antes de responder ao upgrade.
    static SocketsHttpHandler OneConnection()
    {
        int connected = 0;
        return new SocketsHttpHandler {
            AllowAutoRedirect = false, UseProxy = false, UseCookies = false, Credentials = null, PreAuthenticate = false,
            AutomaticDecompression = DecompressionMethods.None, ConnectTimeout = TimeSpan.FromSeconds(6), ActivityHeadersPropagator = null,
            ConnectCallback = async (request, stop) => {
                Require(request.DnsEndPoint.Host == new Uri(Origin).Host && request.DnsEndPoint.Port == 443);
                Require(Interlocked.Exchange(ref connected, 1) == 0);
                var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try
                {
                    await socket.ConnectAsync(request.DnsEndPoint, stop).ConfigureAwait(false);
                    return new NetworkStream(socket, true);
                }
                catch { socket.Dispose(); throw; }
            }
        };
    }
    static HttpClient OneRequest() => new HttpClient(OneConnection()) {
        Timeout = TimeSpan.FromSeconds(18), MaxResponseContentBufferSize = 524288
    };
    static JsonElement Request(string path, HttpContent body = null, int expected = 200)
    {
        using var http = OneRequest();
        using var msg = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, Origin + path);
        msg.Headers.Accept.ParseAdd("application/json");
        msg.Content = body;
        using var r = http.SendAsync(msg).GetAwaiter().GetResult();
        Require((int)r.StatusCode == expected && r.Content.Headers.ContentType?.MediaType == "application/json");
        byte[] bytes = r.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult();
        try
        {
            using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 48, AllowDuplicateProperties = false });
            Require(doc.RootElement.ValueKind == JsonValueKind.Object);
            return doc.RootElement.Clone();
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }
    static void Discover()
    {
        var a = Request("/.well-known/oauth-authorization-server");
        Require(Value(a, "issuer") == Origin + "/" && Value(a, "authorization_endpoint") == Origin + "/authorize"
            && Value(a, "registration_endpoint") == Origin + "/register" && Value(a, "token_endpoint") == Origin + "/token"
            && Value(a, "revocation_endpoint") == Origin + "/revoke" && Only(a, "code_challenge_methods_supported", "S256")
            && Only(a, "scopes_supported", Scope) && Only(a, "response_types_supported", "code")
            && Only(a, "token_endpoint_auth_methods_supported", "none"));
        var b = Request("/.well-known/oauth-protected-resource");
        Require(Value(b, "resource") == Resource && Only(b, "authorization_servers", Origin + "/") && Only(b, "scopes_supported", Scope));
    }
    static string Register(string redirect)
    {
        var r = Request("/register", Json(new {
            client_name = ClientName, redirect_uris = new[] { redirect }, token_endpoint_auth_method = "none",
            grant_types = new[] { "authorization_code" }, response_types = new[] { "code" }
        }), 201);
        string id = Value(r, "client_id");
        Require(Regex.IsMatch(id, @"\Amcp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z")
            && Value(r, "client_name") == ClientName && Only(r, "redirect_uris", redirect)
            && Value(r, "token_endpoint_auth_method") == "none" && Only(r, "grant_types", "authorization_code")
            && Only(r, "response_types", "code") && !r.TryGetProperty("client_secret", out _));
        return id;
    }
    // O sistema operacional so recebe a URL local sem codigo, estado ou segredos.
    static void Launch(string address)
    {
        Process.Start(new ProcessStartInfo(address) { UseShellExecute = true });
    }
    static string Target(NetworkStream stream, string host, CancellationToken stop)
    {
        var bytes = new byte[16384];
        int n = 0;
        using var read = CancellationTokenSource.CreateLinkedTokenSource(stop);
        read.CancelAfter(TimeSpan.FromSeconds(3));
        while (n < bytes.Length)
        {
            int count = stream.ReadAsync(bytes.AsMemory(n), read.Token).AsTask().GetAwaiter().GetResult();
            if (count == 0) return null;
            n += count;
            if (n >= 4 && bytes[n-4]==13 && bytes[n-3]==10 && bytes[n-2]==13 && bytes[n-1]==10) break;
        }
        string[] lines = Encoding.ASCII.GetString(bytes, 0, n).Split("\r\n");
        Require(lines.Length >= 4 && lines[^1] == "" && lines[^2] == "");
        string[] first = lines[0].Split(' ');
        Require(first.Length == 3 && first[0] == "GET" && first[2] == "HTTP/1.1");
        var hosts = lines.Where(l => l.StartsWith("Host:",StringComparison.OrdinalIgnoreCase)).ToArray();
        Require(hosts.Length == 1 && hosts[0].Substring(5).Trim() == host);
        return first[1];
    }
    static void Page(NetworkStream stream, string status, string message, string location = null, bool clear = false)
    {
        string nonce = Nonce();
        string page = "<!doctype html><meta charset=utf-8><title>MCP V3</title>" +
            (clear ? "<script nonce='" + nonce + "'>history.replaceState(null,'','/concluido')</script>" : "") +
            "<p>" + message + "</p>";
        string headers = "HTTP/1.1 " + status + "\r\nConnection: close\r\nCache-Control: no-store\r\n" +
            "Content-Type: text/html; charset=utf-8\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n" +
            "Content-Security-Policy: default-src 'none'; script-src 'nonce-" + nonce + "'; base-uri 'none'; frame-ancestors 'none'\r\n" +
            (location == null ? "" : "Location: " + location + "\r\n") +
            "Content-Length: " + page.Length.ToString(CultureInfo.InvariantCulture) + "\r\n\r\n";
        stream.WriteTimeout = 1800;
        stream.Write(Encoding.ASCII.GetBytes(headers + page));
    }
    static string Authorize(TcpListener listener, string host, string redirect, string id, string verifier)
    {
        string state = Nonce();
        string challenge = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));
        using var f = new FormUrlEncodedContent(new Dictionary<string, string> {
            ["client_id"]=id, ["redirect_uri"]=redirect, ["response_type"]="code", ["scope"]=Scope, ["resource"]=Resource,
            ["state"]=state, ["code_challenge_method"]="S256", ["code_challenge"]=challenge
        });
        string address = Origin + "/authorize?" + f.ReadAsStringAsync().GetAwaiter().GetResult();
        using var wait = new CancellationTokenSource(TimeSpan.FromMinutes(4));
        Launch("http://127.0.0.1:" + host.Split(':')[1] + "/start");
        bool started = false;
        for (int i = 0; i < 18; ++i)
        {
            using var socket = listener.AcceptTcpClientAsync(wait.Token).AsTask().GetAwaiter().GetResult();
            Require(((IPEndPoint)socket.Client.RemoteEndPoint).Address.Equals(IPAddress.Loopback));
            using var stream = socket.GetStream();
            string path;
            try { path = Target(stream, host, wait.Token); }
            catch (OperationCanceledException) when (!wait.IsCancellationRequested) { continue; }
            if (path == null) continue;
            if (path == "/start" && !started)
            {
                Page(stream, "302 Found", "Login no MCP V3.", address);
                started = true;
                continue;
            }
            if (!path.StartsWith("/callback?", StringComparison.Ordinal))
            {
                Page(stream, "404 Not Found", "Pagina indisponivel.");
                continue;
            }
            var values = Regex.Match(path, @"\A/callback\?code=(code-[A-Za-z0-9_-]{43})&state=([A-Za-z0-9_-]{43})\z");
            bool ok = started && values.Success && CryptographicOperations.FixedTimeEquals(
                Encoding.ASCII.GetBytes(values.Groups[2].Value), Encoding.ASCII.GetBytes(state));
            Page(stream, ok ? "200 OK" : "400 Bad Request", ok ?
                "Retorno recebido. Feche esta aba e aguarde o resultado no PowerShell." :
                "Retorno recusado. Feche esta aba e volte ao PowerShell.", null, true);
            Require(ok && !wait.IsCancellationRequested);
            return values.Groups[1].Value;
        }
        throw new InvalidOperationException();
    }
    static int Revoke(string token)
    {
        if (string.IsNullOrEmpty(token)) return 0;
        try
        {
            using var http = OneRequest();
            using var body = new FormUrlEncodedContent(new Dictionary<string,string> { ["token"] = token });
            using var r = http.PostAsync(Origin + "/revoke", body).GetAwaiter().GetResult();
            return (int)r.StatusCode == 200 && r.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult().Length == 0 ? 200 : -1;
        }
        catch { return -1; }
    }
    static string Digest(object[] values) =>
        Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(values))).ToLowerInvariant();
    static bool UUID(string value) => Regex.IsMatch(value, @"\A[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z");

    // Confere o escopo recebido por HTTPS. A autenticacao e a verificacao
    // da assinatura cabem ao gateway na abertura e antes de cada resposta.
    static string ExpectedScope(string access, string id, string challenge)
    {
        Require(access.Length <= 16384);
        string[] parts = access.Split('.');
        Require(parts.Length == 3 && parts.All(v => Regex.IsMatch(v, @"\A[A-Za-z0-9_-]+\z")));
        string b64 = parts[1].Replace('-','+').Replace('_','/');
        byte[] plain = Convert.FromBase64String(b64.PadRight((b64.Length+3)/4*4,'='));
        try
        {
            using var doc = JsonDocument.Parse(plain, new JsonDocumentOptions { MaxDepth = 5, AllowDuplicateProperties = false });
            var data = doc.RootElement;
            string user = Value(data,"user_id");
            long issued = checked(data.GetProperty("iat").GetInt64()*1000);
            Require(issued > 0 && checked(issued+3600000) == checked(data.GetProperty("exp").GetInt64()*1000));
            Require(Value(data,"iss") == Origin + "/" && Value(data,"aud") == Resource &&
                Value(data,"sub") == "user:" + user && user.StartsWith("usr_",StringComparison.Ordinal) && UUID(user[4..]) &&
                Value(data,"client_id") == id && Value(data,"scope") == Scope &&
                Value(data,"owner_scope") == "owner" && UUID(Value(data,"jti")));
            Require(Digest(new object[]{"vm1-observation-only-v1",RepositoryId,Trial,"prepare",Legacy,Reference,3,90}) == Plan);
            return Digest(new object[]{"vm1-first-session-v2",RepositoryId,user,Trial,"prepare",Legacy,Reference,
                Plan,challenge,issued,issued+90000});
        }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }

    static string Frame(ClientWebSocket socket, CancellationToken stop)
    {
        byte[] frame = new byte[384];
        int usedBytes = 0;
        for (int i=0; i<12 && usedBytes < frame.Length; ++i)
        {
            var part = socket.ReceiveAsync(new ArraySegment<byte>(frame, usedBytes, frame.Length-usedBytes),stop).GetAwaiter().GetResult();
            Require(part.MessageType == WebSocketMessageType.Text && part.Count > 0);
            usedBytes += part.Count;
            if (part.EndOfMessage) return new UTF8Encoding(false,true).GetString(frame,0,usedBytes);
        }
        throw new InvalidOperationException();
    }

    static void Observe(string access, string challenge, string scope, ref int sent)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(32));
        using var socket = new ClientWebSocket();
        using var invoker = new HttpMessageInvoker(OneConnection(), true);
        socket.Options.SetRequestHeader("Authorization","Bearer " + access);
        socket.Options.SetRequestHeader("X-MCP-VM1-Observation", Trial + "." + challenge);
        var uri = new UriBuilder(Resource) { Scheme = "wss" }.Uri;
        socket.ConnectAsync(uri,invoker,limit.Token).GetAwaiter().GetResult();
        Require(socket.State == WebSocketState.Open && socket.SubProtocol == null);
        var seen = new HashSet<string>(StringComparer.Ordinal) { challenge, new string('0',64) };
        string observation = null;
        for (int n=1; n<=3; n++)
        {
            string raw = Frame(socket,limit.Token);
            using var doc = JsonDocument.Parse(raw, new JsonDocumentOptions{MaxDepth=2,AllowDuplicateProperties=false});
            var q = doc.RootElement;
            Require(q.GetArrayLength()==5);
            string current = q[1].GetString(), nonce = q[4].GetString();
            Require(UUID(current) && (n==1 || current==observation) &&
                Regex.IsMatch(nonce,@"\A[0-9a-f]{64}\z") && seen.Add(nonce));
            observation = current;
            Require(raw == JsonSerializer.Serialize(new object[]{"vm1-owner-probe-v1",observation,scope,n,nonce}));
            byte[] reply = JsonSerializer.SerializeToUtf8Bytes(new object[]{"vm1-owner-ack-v1",observation,scope,n,nonce});
            socket.SendAsync(new ArraySegment<byte>(reply), WebSocketMessageType.Text, true, limit.Token).GetAwaiter().GetResult();
            sent++;
        }
        string finish = Frame(socket,limit.Token);
        Require(finish == JsonSerializer.Serialize(new object[]{"vm1-owner-observed-v1",observation,scope,3,false}));
    }
    static string Token(JsonElement pair, string field) => pair.TryGetProperty(field, out var v) &&
        v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    public static string Run()
    {
        if (Interlocked.Exchange(ref used,1) != 0) return "MCP_V3 BLOQUEADO FASE=USO_UNICO";
        string phase = "AMBIENTE";
        int count = 0, renewal = 0, logout = 0;
        bool ok = false, registered = false;
        try
        {
            Require(OperatingSystem.IsWindows() && Environment.Version.Major >= 10);
            phase = "METADADOS";
            Discover();
            phase = "RETORNO_LOCAL";
            using var listener = new TcpListener(IPAddress.Loopback, 0) { ExclusiveAddressUse = true };
            listener.Start(4);
            string host = "127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port.ToString(CultureInfo.InvariantCulture);
            string redirect = "http://127.0.0.1:" + host.Split(':')[1] + "/callback";
            string verifier = Nonce(48);
            phase = "CADASTRO";
            string id = Register(redirect);
            registered = true;
            phase = "LOGIN";
            string code = Authorize(listener, host, redirect, id, verifier);
            listener.Stop();
            string access = null, refresh = null;
            try
            {
                var elapsed = Stopwatch.StartNew();
                phase = "SESSAO";
                var pair = Request("/token", new FormUrlEncodedContent(new Dictionary<string,string> {
                    ["grant_type"]="authorization_code", ["client_id"]=id, ["code"]=code, ["resource"]=Resource,
                    ["redirect_uri"]=redirect, ["code_verifier"]=verifier
                }));
                access = Token(pair,"access_token");
                refresh = Token(pair,"refresh_token");
                phase = "REVOGAR_RENOVACAO";
                renewal = Revoke(refresh);
                refresh = null;
                Require(renewal == 200);
                phase = "ESCOPO";
                Require(!string.IsNullOrEmpty(access) && Value(pair,"token_type") == "bearer" && Value(pair,"scope") == Scope
                    && pair.GetProperty("expires_in").GetInt32() == 3600);
                pair = default;
                string challenge = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
                string scope = ExpectedScope(access,id,challenge);
                Require(elapsed.Elapsed < TimeSpan.FromSeconds(40));
                phase = "OBSERVACAO";
                Observe(access,challenge,scope,ref count);
                Require(elapsed.Elapsed < TimeSpan.FromSeconds(80));
                phase = "REVOGAR_SESSAO";
                ok = true;
            }
            finally
            {
                if (refresh != null) renewal = Revoke(refresh);
                logout = Revoke(access);
                refresh = access = null;
            }
        }
        catch { ok = false; }
        string revocations = " RENOVACAO=" + renewal + " SAIDA=" + logout;
        if (ok && renewal == 200 && logout == 200 && count == 3)
            return "MCP_V3 OK CONFIRMACOES=3 AUTORIZA=NAO" + revocations;
        return "MCP_V3 BLOQUEADO FASE=" + phase + " CADASTRO=" + (registered ? "SIM" : phase == "CADASTRO" ? "INCERTO" : "NAO") +
            " RESPOSTAS_ENVIADAS=" + count + revocations;
    }
}
