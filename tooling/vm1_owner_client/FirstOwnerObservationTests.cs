// In-memory tests only. No login, connection, filesystem or approval.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Mcp.Vm1.Qualification;

public static class FirstOwnerObservationTests
{
    const string Repo = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
    const string Prior = "1e9cf46ad49287450d03ca697655e141abc89aed";
    static string Id() => Guid.NewGuid().ToString("D");
    static string Hex(int count = 32) => Convert.ToHexString(RandomNumberGenerator.GetBytes(count)).ToLowerInvariant();
    static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    static void Expect(bool valid) { if (!valid) throw new Exception("Unexpected observation result"); }
    const string Denial = "VM1 observation unavailable";

    sealed class Trial
    {
        internal string User = "usr_" + Id(), Operation = Id(), Phase = "prepare", Main = Hex(20);
        internal string Intent = Hex(), Challenge = Hex(), Attempt = Id(), Observation = Id();
        internal long Issued = Now-1000, Until = Now+90000;
        internal string Proposal => string.Join(".", "first-v2", Operation, Phase, Main,
                                                Intent, Challenge, Issued, Until, Attempt);
        internal string Pin => Convert.ToHexString(SHA256.HashData(
            JsonSerializer.SerializeToUtf8Bytes(new object[] { "vm1-first-session-v2", Repo, User, Operation,
                Phase, Prior, Main, Intent, Challenge, Issued, Until }))).ToLowerInvariant();
        internal string Probe(int seq, string nonce = null) =>
            JsonSerializer.Serialize(new object[] { "vm1-owner-probe-v1", Observation, Pin, seq, nonce ?? Hex() });
        internal FirstOwnerObservation Client(long expires = 0) =>
            new(User, Operation, Phase, Main, expires == 0 ? Until : expires);
    }

    sealed class Peer : WebSocket
    {
        public readonly Queue<byte[]> Input = new();
        public readonly List<string> Replies = new();
        public bool Block, Binary, Disposed, Aborted, Unresponsive;
        public readonly TaskCompletionSource<bool> Released = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Opens;
        public Action Interrupt;
        public override WebSocketState State => Aborted ? WebSocketState.Aborted : WebSocketState.Open;
        public override string SubProtocol => null;
        public override WebSocketCloseStatus? CloseStatus => null;
        public override string CloseStatusDescription => null;
        public override void Abort() { Aborted = true; }
        public override void Dispose() { Disposed = true; Released.TrySetResult(true); }
        public override Task CloseAsync(WebSocketCloseStatus status,string note,CancellationToken token)
            => throw new NotSupportedException();
        public override Task CloseOutputAsync(WebSocketCloseStatus status,string note,CancellationToken token)
            => throw new NotSupportedException();
        public Task<WebSocket> Open(string proposal, CancellationToken token)
        {
            Opens++;
            return Task.FromResult<WebSocket>(this);
        }
        public void Add(string text) => Input.Enqueue(Encoding.UTF8.GetBytes(text));
        public override async Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer,CancellationToken token)
        {
            if (Unresponsive) await Released.Task;
            if (Block) await Task.Delay(Timeout.Infinite, token);
            if (Input.Count == 0) return new(0, WebSocketMessageType.Close, true);
            byte[] bytes = Input.Peek();
            int take = Math.Min(Math.Min(buffer.Count,17),bytes.Length-offset);
            bytes.AsSpan(offset,take).CopyTo(buffer.AsSpan());
            offset += take;
            bool end = bytes.Length == offset;
            if (end) { Input.Dequeue(); offset = 0; Interrupt?.Invoke(); }
            return new(take, Binary ? WebSocketMessageType.Binary : WebSocketMessageType.Text,end);
        }
        int offset;
        public override Task SendAsync(ArraySegment<byte> b,WebSocketMessageType type,bool end,CancellationToken token)
        {
            Expect(end && type == WebSocketMessageType.Text && !token.IsCancellationRequested);
            Replies.Add(Encoding.UTF8.GetString(b));
            return Task.CompletedTask;
        }
    }

    static async Task Refused(Task call)
    {
        try { await call.WaitAsync(TimeSpan.FromSeconds(3)); }
        catch (InvalidOperationException e) when (e.Message == Denial && e.InnerException == null) { return; }
        throw new Exception("Expected terminal loss");
    }

    sealed class Session : IFirstOwnerSession
    {
        public string OwnerId { get; set; }
        public string Resource { get; set; } = "https://mcp-access-stack.rafaeldamasio77.workers.dev/mcp";
        public string Scope { get; set; } = "workspaces:read";
        public long ExpiresAt { get; set; }
        public CancellationToken Withdrawn { get; set; }
        public Func<string,CancellationToken,Task<WebSocket>> Open;
        public Task<WebSocket> Upgrade(string proposal, CancellationToken token) => Open(proposal,token);
        internal Session(Trial t, Peer peer, CancellationToken token)
        {
            OwnerId = t.User;
            ExpiresAt = t.Until;
            Withdrawn = token;
            Open = peer.Open;
        }
    }

    sealed class Delivery : MemoryStream
    {
        public override bool CanSeek => false;
        public readonly TaskCompletionSource<int> More = new(TaskCreationOptions.RunContinuationsAsynchronously);
        const int Width = 17;
        public Delivery(string wire) : base(Encoding.UTF8.GetBytes(wire),false) {}
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer,CancellationToken token = default)
        {
            int count = await base.ReadAsync(buffer[..Math.Min(Width,buffer.Length)],token);
            return count > 0 ? count : await More.Task.WaitAsync(token);
        }
    }

    static async Task<int> Handoffs()
    {
        int cases = 0;
        static string Wire(Trial t) => JsonSerializer.Serialize(new[] { t.Proposal,t.Pin }) + "\n";
        foreach (string mode in new[] { "session","sender","eof","extra","read-error","duplicate","expiry" })
        {
            var t = new Trial();
            var p = new Peer();
            using var owner = new CancellationTokenSource();
            using var source = new CancellationTokenSource();
            var session = new Session(t,p,owner.Token);
            if (mode == "expiry") session.ExpiresAt = Now+350;
            var bound = new FirstOwnerHandoff(session,t.Operation,t.Phase,t.Main);
            p.Add(t.Probe(1));
            p.Interrupt = () => p.Block = true;
            using var input = new Delivery(Wire(t));
            var run = bound.Observe(input,source.Token);
            Expect(p.Opens == 1 && p.Replies.Count == 1 && !run.IsCompleted);
            if (mode == "session") owner.Cancel();
            if (mode == "sender") source.Cancel();
            if (mode == "eof") input.More.SetResult(0);
            if (mode == "extra") input.More.SetResult(1);
            if (mode == "read-error") input.More.SetException(new IOException(t.Proposal));
            if (mode == "duplicate") await Refused(bound.Observe(new Delivery(Wire(t)),source.Token));
            await Refused(run);
            Expect(p.Opens == 1 && p.Replies.Count == 1 && p.Aborted && p.Disposed && !input.CanRead);
            cases++;
        }
        foreach (string mode in new[] { "empty","truncated","line","extra","multiple","oversize","stale","owner",
                                        "resource","scope","rotation","deadline","missing","withdrawn","unbound",
                                        "shared","file","invalid","error" })
        {
            var t = new Trial();
            var p = new Peer();
            using var owner = new CancellationTokenSource();
            using var source = new CancellationTokenSource();
            var session = new Session(t,p,owner.Token);
            var bound = new FirstOwnerHandoff(session,t.Operation,t.Phase,t.Main);
            string wire = Wire(t);
            if (mode == "empty") wire = "";
            if (mode == "truncated") wire = wire.TrimEnd();
            if (mode == "line") wire = wire.TrimEnd() + "\r\n";
            if (mode == "extra") wire += "!";
            if (mode == "multiple") wire += wire;
            if (mode == "oversize") wire = new string('a',600) + "\n";
            if (mode == "stale") wire = wire.Replace(t.Pin,Hex());
            if (mode == "owner") session.OwnerId = "usr_" + Id();
            if (mode == "resource") session.Resource += "?other";
            if (mode == "scope") session.Scope += " other";
            if (mode == "rotation") session.Withdrawn = source.Token;
            if (mode == "deadline") session.ExpiresAt++;
            if (mode == "missing") source.Cancel();
            if (mode == "withdrawn") owner.Cancel();
            if (mode == "invalid") wire = "[null,null]\n";
            using var input = new Delivery(wire);
            if (mode == "error") input.More.SetException(new IOException(t.Pin));
            else if (mode is "empty" or "truncated") input.More.SetResult(0);
            var lost = mode == "unbound" ? CancellationToken.None : mode == "shared" ? owner.Token : source.Token;
            await Refused(bound.Observe(mode == "file" ? new MemoryStream(Encoding.UTF8.GetBytes(wire),false) : input,lost));
            await Refused(bound.Observe(new Delivery(Wire(t)),source.Token));
            Expect(p.Opens == 0);
            cases++;
        }
        foreach (bool pending in new[] { false,true })
        {
            var t = new Trial();
            var p = new Peer();
            using var owner = new CancellationTokenSource();
            using var source = new CancellationTokenSource();
            var session = new Session(t,p,owner.Token);
            var late = new TaskCompletionSource<WebSocket>(TaskCreationOptions.RunContinuationsAsynchronously);
            CancellationToken opening = default;
            session.Open = (proposal,token) => { opening = token; return late.Task; };
            var bound = new FirstOwnerHandoff(session,t.Operation,t.Phase,t.Main);
            using var input = new Delivery(pending ? Wire(t) : "");
            var run = bound.Observe(input,source.Token);
            if (pending) input.More.SetResult(0);
            else owner.Cancel();
            await Refused(run);
            Expect(!input.CanRead && opening.IsCancellationRequested == pending);
            if (pending)
            {
                late.SetResult(p);
                await p.Released.Task.WaitAsync(TimeSpan.FromSeconds(2));
                Expect(p.Aborted && p.Disposed);
            }
            cases++;
        }
        return cases;
    }

    static async Task<int> Exercise()
    {
        int cases = 0;
        using var signal = new CancellationTokenSource();
        foreach (string phase in new[] { "prepare", "activate", "revert" })
        {
            var t = new Trial { Phase = phase };
            var client = t.Client();
            var p = new Peer();
            string one = t.Probe(1), two = t.Probe(2);
            p.Add(one);
            p.Add(two);
            await Refused(client.Observe(t.Proposal,t.Pin,signal.Token,p.Open));
            Expect(p.Replies.Count == 2 && p.Replies[0] == one.Replace("probe","ack") &&
                   p.Replies[1] == two.Replace("probe","ack") && p.Aborted && p.Disposed);
            await Refused(client.Observe(t.Proposal,t.Pin,signal.Token,p.Open));
            Expect(p.Opens == 1);
            cases++;
        }

        foreach (Action<Trial> change in new Action<Trial>[] {
            t => t.Operation=Id(), t => t.User="usr_"+Id(), t => t.Phase="activate", t => t.Main=Hex(20),
            t => t.Issued=Now+5000, t => t.Until=Now-1, t => t.Until=t.Issued+1800001,
            t => t.Challenge=new string('0',64), t => t.Attempt="invalid", t => t.Intent+="\n"
        })
        {
            var t = new Trial();
            var client = t.Client();
            change(t);
            var p = new Peer();
            await Refused(client.Observe(t.Proposal,t.Pin,signal.Token,p.Open));
            Expect(p.Opens == 0);
            cases++;
        }

        foreach (Func<Trial,string,string> change in new Func<Trial,string,string>[] {
            (t,n) => t.Probe(2,n), (t,n) => t.Probe(1), (t,n) => t.Probe(3),
            (t,n) => t.Probe(2).Replace(t.Pin,Hex()), (t,n) => t.Probe(2).Replace(t.Observation,Id()),
            (t,n) => t.Probe(2,t.Pin), (t,n) => t.Probe(2,t.Challenge),
            (t,n) => t.Probe(2).Replace("probe","ack"), (t,n) => t.Probe(2) + " ",
            (t,n) => t.Probe(2,new string('0',64)), (t,n) => t.Probe(2,"a"), (t,n) => new string('x',257),
            (t,n) => "null", (t,n) => "[]", (t,n) => "{\"approval\":true}"
        })
        {
            var t = new Trial();
            var p = new Peer();
            string nonce = Hex();
            p.Add(t.Probe(1,nonce));
            p.Add(change(t,nonce));
            p.Add(t.Probe(2));
            await Refused(t.Client().Observe(t.Proposal,t.Pin,signal.Token,p.Open));
            Expect(p.Opens == 1 && p.Replies.Count == 1 && p.Aborted && p.Disposed);
            cases++;
        }

        foreach (string mode in new[] { "invalid-text","binary","revoked","expired","duplicate","cancel","stale-pin","unresponsive" })
        {
            var t = new Trial();
            var p = new Peer();
            using var stop = new CancellationTokenSource();
            if (mode == "unresponsive") p.Unresponsive = true;
            if (mode == "binary") p.Binary = true;
            if (mode == "invalid-text") p.Input.Enqueue(new byte[] {255});
            if (mode == "revoked") p.Interrupt = stop.Cancel;
            if (mode is "expired" or "duplicate" or "cancel") p.Block = true;
            var client = t.Client(mode == "expired" ? Now + 300 : t.Until);
            p.Add(t.Probe(1));
            var task = client.Observe(t.Proposal,mode == "stale-pin" ? Hex() : t.Pin,stop.Token,p.Open);
            if (mode == "duplicate") await Refused(client.Observe(t.Proposal,t.Pin,stop.Token,p.Open));
            if (mode is "cancel" or "unresponsive") stop.Cancel();
            await Refused(task);
            Expect(p.Replies.Count == 0);
            Expect(mode == "stale-pin" ? p.Opens == 0 : p.Opens == 1 && p.Aborted && p.Disposed);
            cases++;
        }
        {
            var t = new Trial();
            var client = t.Client();
            using var stop = new CancellationTokenSource();
            var p = new Peer();
            var pending = new TaskCompletionSource<WebSocket>(TaskCreationOptions.RunContinuationsAsynchronously);
            var run = client.Observe(t.Proposal,t.Pin,stop.Token,(_,_) => pending.Task);
            stop.Cancel();
            await Refused(run);
            pending.SetResult(p);
            await p.Released.Task.WaitAsync(TimeSpan.FromSeconds(2));
            Expect(p.Aborted && p.Disposed && p.Replies.Count == 0);
            cases++;
        }
        return cases + await Handoffs();
    }

    public static int Run() => Exercise().GetAwaiter().GetResult();
}
