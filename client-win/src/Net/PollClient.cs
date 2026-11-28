using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using CursorCast.Crypto;
using CursorCast.Input;

namespace CursorCast.Net
{
    public enum ConnectionState
    {
        Online,
        Locked,
        Reconnecting,
        Unconfigured
    }

    public sealed class PollClient : IDisposable
    {
        private const int DedupCapacity = 128;

        private readonly AppConfig _config;
        private readonly LockMonitor _lockMonitor;
        private readonly InputDispatcher _dispatcher;
        private readonly Action<ConnectionState> _onStateChanged;
        private readonly HttpClient _http;
        private readonly RequestSigner _signer;
        private readonly byte[] _encKey;
        private readonly string _basePath;
        private readonly string _pollUrl;
        private readonly string _ackUrl;
        private readonly string _pollPath;
        private readonly string _ackPath;

        private readonly Queue<string> _seenOrder = new Queue<string>(DedupCapacity);
        private readonly HashSet<string> _seenSet = new HashSet<string>();
        private long _lastSeq = 0;

        private CancellationTokenSource _cts;
        private Task _loopTask;

        private sealed class PollResponseDto
        {
            public List<WireMessageDto> messages { get; set; }
        }

        private sealed class WireMessageDto
        {
            public string msg_id { get; set; }
            public long seq { get; set; }
            public string iv { get; set; }
            public string ciphertext { get; set; }
        }

        private sealed class PlainPayloadDto
        {
            public string type { get; set; }
            public string text { get; set; }
            public string key { get; set; }
        }

        public PollClient(
            AppConfig config,
            LockMonitor lockMonitor,
            InputDispatcher dispatcher,
            Action<ConnectionState> onStateChanged)
        {
            _config = config;
            _lockMonitor = lockMonitor;
            _dispatcher = dispatcher;
            _onStateChanged = onStateChanged;

            // Enforce TLS 1.2+ (12288 = TLS 1.3 on modern Windows)
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)12288;

            byte[] masterKey = Hkdf.Base64UrlDecode(config.master_key);
            byte[] kAuth;
            Hkdf.DeriveKeys(masterKey, out kAuth, out _encKey);
            _signer = new RequestSigner(kAuth);

            var baseUri = new Uri(config.server_url.TrimEnd('/'));
            _basePath = baseUri.AbsolutePath.TrimEnd('/');
            _pollPath = _basePath + "/api/v1/poll";
            _ackPath = _basePath + "/api/v1/ack";
            _pollUrl = config.server_url.TrimEnd('/') + "/api/v1/poll";
            _ackUrl = config.server_url.TrimEnd('/') + "/api/v1/ack";

            _http = new HttpClient
            {
                Timeout = TimeSpan.FromSeconds(30)
            };
        }

        public void Start()
        {
            _cts = new CancellationTokenSource();
            _loopTask = Task.Run(() => RunLoopAsync(_cts.Token));
        }

        private void NotifyState(ConnectionState state)
        {
            var cb = _onStateChanged;
            if (cb != null) cb(state);
        }

        private async Task RunLoopAsync(CancellationToken ct)
        {
            int backoffMs = 1000;
            var serializer = new JavaScriptSerializer();

            while (!ct.IsCancellationRequested)
            {
                try
                {
                    bool locked = _lockMonitor.IsWorkstationLocked();
                    string stateStr = locked ? "locked" : "online";
                    int timeoutSec = locked ? 5 : _config.poll_timeout_sec;
                    string reqBody = "{\"state\":\"" + stateStr + "\",\"timeout_sec\":" + timeoutSec + "}";

                    HttpResponseMessage resp = await PostSignedAsync(_pollUrl, _pollPath, reqBody, ct).ConfigureAwait(false);
                    using (resp)
                    {
                        if (!resp.IsSuccessStatusCode)
                        {
                            throw new HttpRequestException("Poll HTTP " + (int)resp.StatusCode);
                        }

                        backoffMs = 1000;
                        NotifyState(locked ? ConnectionState.Locked : ConnectionState.Online);

                        string bodyStr = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
                        var parsed = serializer.Deserialize<PollResponseDto>(bodyStr);
                        if (parsed != null && parsed.messages != null && parsed.messages.Count > 0)
                        {
                            foreach (var msg in parsed.messages)
                            {
                                await HandleMessageAsync(msg, serializer, ct).ConfigureAwait(false);
                            }
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch
                {
                    NotifyState(ConnectionState.Reconnecting);
                    try
                    {
                        await Task.Delay(backoffMs, ct).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                    backoffMs = Math.Min(backoffMs * 2, 15000);
                }
            }
        }

        private async Task HandleMessageAsync(WireMessageDto msg, JavaScriptSerializer serializer, CancellationToken ct)
        {
            if (msg == null || string.IsNullOrEmpty(msg.msg_id))
            {
                return;
            }

            if (IsDuplicate(msg.msg_id, msg.seq))
            {
                await SendAckAsync(msg.msg_id, "duplicate", "", ct).ConfigureAwait(false);
                return;
            }

            PlainPayloadDto payload;
            try
            {
                byte[] iv = Hkdf.Base64UrlDecode(msg.iv);
                byte[] ctWithTag = Hkdf.Base64UrlDecode(msg.ciphertext);
                byte[] aad = Encoding.UTF8.GetBytes(msg.msg_id + ":" + msg.seq);
                byte[] plainBytes = AesGcmCng.Decrypt(_encKey, iv, ctWithTag, aad);
                string plainJson = Encoding.UTF8.GetString(plainBytes);
                payload = serializer.Deserialize<PlainPayloadDto>(plainJson);
                if (payload == null)
                {
                    throw new FormatException("Empty payload");
                }
            }
            catch
            {
                await SendAckAsync(msg.msg_id, "decrypt_failed", "", ct).ConfigureAwait(false);
                return;
            }

            RecordSeen(msg.msg_id, msg.seq);

            DispatchResult result;
            if (string.Equals(payload.type, "key", StringComparison.OrdinalIgnoreCase))
            {
                result = _dispatcher.DispatchKey(payload.key);
            }
            else
            {
                result = _dispatcher.DispatchText(payload.text);
            }

            await SendAckAsync(msg.msg_id, result.Status, result.Detail ?? "", ct).ConfigureAwait(false);
        }

        private bool IsDuplicate(string msgId, long seq)
        {
            if (_seenSet.Contains(msgId))
            {
                return true;
            }
            if (seq > 0 && seq <= _lastSeq && _seenSet.Count > 0)
            {
                // Allow a fresh mobile session (seq reset to 1) while blocking stale replays
                if (_lastSeq - seq < 32)
                {
                    return true;
                }
            }
            return false;
        }

        private void RecordSeen(string msgId, long seq)
        {
            if (_seenSet.Add(msgId))
            {
                _seenOrder.Enqueue(msgId);
                while (_seenOrder.Count > DedupCapacity)
                {
                    string oldest = _seenOrder.Dequeue();
                    _seenSet.Remove(oldest);
                }
            }
            if (seq > 0)
            {
                _lastSeq = seq;
            }
        }

        private async Task SendAckAsync(string msgId, string status, string detail, CancellationToken ct)
        {
            try
            {
                var serializer = new JavaScriptSerializer();
                string json = serializer.Serialize(new
                {
                    msg_id = msgId,
                    status = status,
                    detail = detail
                });
                using (await PostSignedAsync(_ackUrl, _ackPath, json, ct).ConfigureAwait(false))
                {
                }
            }
            catch
            {
                // Best-effort ACK; next poll continues cleanly
            }
        }

        private Task<HttpResponseMessage> PostSignedAsync(string url, string path, string jsonBody, CancellationToken ct)
        {
            byte[] bodyBytes = Encoding.UTF8.GetBytes(jsonBody);
            string ts = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString();
            string nonce = RequestSigner.GenerateNonce();
            string sig = _signer.Sign("POST", path, ts, nonce, bodyBytes);

            var req = new HttpRequestMessage(HttpMethod.Post, url)
            {
                Content = new ByteArrayContent(bodyBytes)
            };
            req.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            req.Headers.Add(RequestSigner.HeaderRole, RequestSigner.RoleDesktop);
            req.Headers.Add(RequestSigner.HeaderTimestamp, ts);
            req.Headers.Add(RequestSigner.HeaderNonce, nonce);
            req.Headers.Add(RequestSigner.HeaderSignature, sig);

            return _http.SendAsync(req, ct);
        }

        public void Dispose()
        {
            if (_cts != null)
            {
                _cts.Cancel();
                try
                {
                    if (_loopTask != null) _loopTask.Wait(1500);
                }
                catch
                {
                }
                _cts.Dispose();
                _cts = null;
            }
            _http.Dispose();
        }
    }
}
