// Disabled adapter inside the trusted owner application. The session owns
// authentication, revocation and a single non-redirecting issuer upgrade.
using System;
using System.Diagnostics;
using System.IO;
using System.Net.WebSockets;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Mcp.Vm1.Qualification
{
    internal interface IFirstOwnerSession
    {
        string OwnerId { get; }
        string Resource { get; }
        string Scope { get; }
        long ExpiresAt { get; }
        CancellationToken Withdrawn { get; }
        Task<WebSocket> Upgrade(string proposal, CancellationToken cancellation);
    }

    internal sealed class FirstOwnerHandoff
    {
        const string Resource = "https://mcp-access-stack.rafaeldamasio77.workers.dev/mcp";
        const int Silence = 10_000;
        readonly FirstOwnerObservation responder;
        readonly CancellationToken withdrawn;
        readonly CancellationTokenSource closed = new();
        readonly long deadline;
        Func<string,CancellationToken,Task<WebSocket>> upgrade;

        static InvalidOperationException Ended() => new("VM1 observation unavailable");
        static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        static void Stop(CancellationTokenSource source)
        {
            try { source.Cancel(); } catch (Exception) { }
        }

        // Capture the existing session and the owner's selections before
        // the independent parent can deliver anything. No refresh or retry.
        internal FirstOwnerHandoff(IFirstOwnerSession session, string operation, string phase, string main)
        {
            try
            {
                withdrawn = session.Withdrawn;
                deadline = session.ExpiresAt;
                string owner = session.OwnerId;
                responder = new FirstOwnerObservation(owner,operation,phase,main,deadline);
                bool Current() => session.Resource == Resource && session.Scope == "workspaces:read" &&
                    session.OwnerId == owner && session.ExpiresAt == deadline && session.Withdrawn == withdrawn &&
                    withdrawn.CanBeCanceled && !withdrawn.IsCancellationRequested && Now() < deadline;
                if (!Current()) throw Ended();
                upgrade = (proposal,token) =>
                {
                    if (!Current() || token.IsCancellationRequested) throw Ended();
                    return session.Upgrade(proposal,token);
                };
            }
            catch (Exception) { throw Ended(); }
        }

        static async Task<(string proposal,string pin)> Read(Stream input, CancellationToken token)
        {
            // Compact [proposal,digest] and one LF. Never buffer a second record.
            var bytes = new byte[320 + 64 + 8];
            int total = 0;
            while (total < bytes.Length)
            {
                int count = await input.ReadAsync(bytes.AsMemory(total),token)
                    .AsTask().WaitAsync(token).ConfigureAwait(false);
                if (count <= 0) throw Ended();
                int end = Array.IndexOf(bytes,(byte)'\n',total,count);
                total += count;
                if (end < 0) continue;
                if (end != total - 1) throw Ended();
                using var doc = JsonDocument.Parse(bytes.AsMemory(0,end),new JsonDocumentOptions { MaxDepth = 1 });
                var row = doc.RootElement;
                if (row.GetArrayLength() != 2) throw Ended();
                string proposal = row[0].GetString(), pin = row[1].GetString();
                if (!bytes.AsSpan(0,end).SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(new[] { proposal,pin })))
                    throw Ended();
                return (proposal,pin);
            }
            throw Ended();
        }

        // EOF, any extra byte or any read error is a withdrawal, even while
        // the upgrade is pending or the gateway is between probes.
        static async Task Watch(Stream input, CancellationTokenSource active)
        {
            try
            {
                await input.ReadAsync(new byte[1].AsMemory(),active.Token)
                    .AsTask().WaitAsync(active.Token).ConfigureAwait(false);
            }
            catch (Exception) { }
            Stop(active);
        }

        // Exclusive read end of an independently authenticated private stream.
        // Its custodian must signal loss even if a blocked read cannot detect it.
        internal async Task Observe(Stream input, CancellationToken lost)
        {
            var open = Interlocked.Exchange(ref upgrade,null);
            try
            {
                if (open == null || !lost.CanBeCanceled || lost == withdrawn ||
                    !input.CanRead || input.CanWrite || input.CanSeek) throw Ended();
                using var active = CancellationTokenSource.CreateLinkedTokenSource(withdrawn,lost,closed.Token);
                active.Token.ThrowIfCancellationRequested();
                long start = Now(), budget = Math.Min(Silence,deadline - start);
                if (budget <= 0) throw Ended();
                var elapsed = Stopwatch.StartNew();
                active.CancelAfter(TimeSpan.FromMilliseconds(budget));
                var (proposal,pin) = await Read(input,active.Token).ConfigureAwait(false);
                active.CancelAfter(Timeout.Infinite);
                var watch = Watch(input,active);
                try
                {
                    long now = Now();
                    if (now < start || now >= deadline || elapsed.ElapsedMilliseconds >= budget) throw Ended();
                    active.Token.ThrowIfCancellationRequested();
                    await responder.Observe(proposal,pin,active.Token,open).ConfigureAwait(false);
                }
                finally
                {
                    Stop(active);
                    await watch.ConfigureAwait(false);
                }
            }
            catch (Exception) { throw Ended(); }
            finally
            {
                Stop(closed);
                try { input?.Dispose(); } catch (Exception) { }
            }
        }
    }
}
