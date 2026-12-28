// The first-VM1 owner's end of an observation. No login, issuer, credentials,
// endpoint selection, approval, workflow dispatch or maintenance operation.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Mcp.Vm1.Qualification
{
    internal sealed class FirstOwnerObservation
    {
        const string Repository = "repo_a3c7aaa6-9fb9-4d06-ba79-29f3c4cf1767";
        const string Previous = "1e9cf46ad49287450d03ca697655e141abc89aed";
        const string Pilot = "6c163088-33eb-4f0a-bc73-38c0bd6e2e53";
        const int Silence = 10_000;
        readonly string owner, operation, action, main;
        readonly long accessDeadline;
        readonly CancellationTokenSource closed = new();
        int used;

        static InvalidOperationException Ended() => new("VM1 observation unavailable");
        static void Check(bool valid) { if (!valid) throw Ended(); }
        static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        static bool Id(string s) => s?.Length == 36 &&
            Regex.IsMatch(s, @"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z");
        static bool Hex(string s, int size = 64) => s?.Length == size &&
            s != new string('0',size) && Regex.IsMatch(s, @"\A[0-9a-f]+\z");
        static long Time(string s)
        {
            Check(Regex.IsMatch(s, @"\A[1-9][0-9]{12}\z"));
            return long.Parse(s, CultureInfo.InvariantCulture);
        }

        // Pin these independently, before the protected handoff. Never take
        // the expected owner or these selections from the delivered proposal.
        internal FirstOwnerObservation(string ownerId, string operationId, string phase, string mainSha,
                                       long sessionExpiresAt)
        {
            Check(ownerId?.Length == 40 && ownerId.StartsWith("usr_",StringComparison.Ordinal) && Id(ownerId[4..]));
            Check(Id(operationId) && operationId != Pilot && phase is "prepare" or "activate" or "revert");
            Check(Hex(mainSha,40) && mainSha != Previous && sessionExpiresAt > Now());
            (owner,operation,action,main,accessDeadline) = (ownerId,operationId,phase,mainSha,sessionExpiresAt);
        }

        long Bind(string proposal, string pin)
        {
            Check(proposal?.Length <= 320 && Hex(pin));
            string[] p = proposal.Split('.');
            Check(p.Length == 9 && p[0] == "first-v2" && p[1] == operation && p[2] == action &&
                  p[3] == main && Hex(p[4]) && Hex(p[5]) && Id(p[8]));
            long issued = Time(p[6]), until = Time(p[7]), now = Now();
            Check(issued <= now && now < until && until - issued <= 1_800_000 && now < accessDeadline);
            object[] scope = { "vm1-first-session-v2", Repository, owner, operation, action,
                               Previous, main, p[4], p[5], issued, until };
            Check(Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(scope))).ToLowerInvariant() == pin);
            return Math.Min(until,accessDeadline);
        }

        static void Close(WebSocket peer)
        {
            // Cleanup exceptions may carry details of the private connection.
            try { peer?.Abort(); } catch (Exception) { }
            try { peer?.Dispose(); } catch (Exception) { }
        }

        static async Task Discard(Task<WebSocket> pending)
        {
            try { Close(await pending.ConfigureAwait(false)); } catch (Exception) { }
        }

        static async Task<string> Frame(WebSocket socket, CancellationToken token)
        {
            var buffer = new byte[256];
            int total = 0;
            for (;;)
            {
                Check(total < buffer.Length);
                var part = await socket.ReceiveAsync(buffer.AsMemory(total), token)
                    .AsTask().WaitAsync(token).ConfigureAwait(false);
                Check(part.MessageType == WebSocketMessageType.Text && part.Count > 0);
                total += part.Count;
                if (part.EndOfMessage) return new UTF8Encoding(false,true).GetString(buffer,0,total);
            }
        }

        // Only a trusted owner process supplies the one authenticated upgrade.
        // The callback owns the pending request, must honor cancellation and
        // transfers exclusive ownership of the resulting socket to this method.
        internal async Task Observe(string proposal, string pin, CancellationToken withdrawn,
                                    Func<string,CancellationToken,Task<WebSocket>> upgrade)
        {
            if (Interlocked.Exchange(ref used,1) != 0) { closed.Cancel(); throw Ended(); }
            WebSocket socket = null;
            try
            {
                Check(withdrawn.CanBeCanceled);
                using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(withdrawn,closed.Token);
                long start = Now(), deadline = Bind(proposal,pin), last = start;
                var elapsed = Stopwatch.StartNew();
                long remaining = deadline - start;
                Check(remaining > 0);
                lifetime.CancelAfter(TimeSpan.FromMilliseconds(remaining));
                var seen = new HashSet<string>(StringComparer.Ordinal) { proposal.Split('.')[5] };
                string observation = null;
                for (int seq = 1; seq <= 65_536; seq++)
                {
                    using var window = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                    window.CancelAfter(Silence);
                    long begin = elapsed.ElapsedMilliseconds;
                    void Live()
                    {
                        long now = Now();
                        Check(now >= last && now < deadline && elapsed.ElapsedMilliseconds < remaining &&
                              elapsed.ElapsedMilliseconds - begin < Silence && !window.IsCancellationRequested);
                        last = now;
                    }
                    Live();
                    if (seq == 1)
                    {
                        var pending = upgrade(proposal,window.Token);
                        try { socket = await pending.WaitAsync(window.Token).ConfigureAwait(false); }
                        catch { _ = Discard(pending); throw; }
                        Live();
                        Check(socket.SubProtocol == null);
                    }
                    Check(socket.State == WebSocketState.Open);
                    string raw = await Frame(socket,window.Token).ConfigureAwait(false);
                    using var doc = JsonDocument.Parse(raw, new JsonDocumentOptions { MaxDepth = 2 });
                    var row = doc.RootElement;
                    Check(row.GetArrayLength() == 5);
                    string id = row[1].GetString(), nonce = row[4].GetString();
                    Check(Id(id) && (seq == 1 || id == observation) &&
                          Hex(nonce) && nonce != pin && seen.Add(nonce));
                    observation = id;
                    object[] fields = { "vm1-owner-probe-v1", id, pin, seq, nonce };
                    Check(raw == JsonSerializer.Serialize(fields));
                    fields[0] = "vm1-owner-ack-v1";
                    var reply = JsonSerializer.SerializeToUtf8Bytes(fields);
                    Live();
                    Check(socket.State == WebSocketState.Open);
                    await socket.SendAsync(reply.AsMemory(),WebSocketMessageType.Text,true,window.Token)
                        .AsTask().WaitAsync(window.Token).ConfigureAwait(false);
                    Live();
                }
            }
            catch (Exception) { throw Ended(); }
            finally
            {
                closed.Cancel();
                Close(socket);
            }
        }
    }
}
