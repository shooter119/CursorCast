using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using CursorCast.Crypto;
using CursorCast.Input;

namespace CursorCast.Net
{
    /// <summary>
    /// Zero-dependency Huawei Cloud IoTDA MQTT-over-WSS (TCP 443) client for Windows desktop.
    /// Listens on zero local ports and only opens a single standard outbound TLS 443 connection.
    /// </summary>
    public sealed class IotdaMqttClient : IMessageClient
    {
        private const int DedupCapacity = 128;

        private readonly AppConfig _config;
        private readonly LockMonitor _lockMonitor;
        private readonly InputDispatcher _dispatcher;
        private readonly Action<ConnectionState> _onStateChanged;
        private readonly byte[] _encKey;
        private readonly string _upTopic;
        private readonly string _downTopic;

        private readonly Queue<string> _seenOrder = new Queue<string>(DedupCapacity);
        private readonly HashSet<string> _seenSet = new HashSet<string>();
        private readonly SemaphoreSlim _sendLock = new SemaphoreSlim(1, 1);

        private CancellationTokenSource _cts;
        private Task _loopTask;
        private ClientWebSocket _activeWs;
        private int _packetIdSeq = 1;
        private volatile bool _isMqttReady;

        private sealed class PlainPayloadDto
        {
            public string type { get; set; }
            public string text { get; set; }
            public string key { get; set; }
        }

        public IotdaMqttClient(
            AppConfig config,
            LockMonitor lockMonitor,
            InputDispatcher dispatcher,
            Action<ConnectionState> onStateChanged)
        {
            _config = config;
            _lockMonitor = lockMonitor;
            _dispatcher = dispatcher;
            _onStateChanged = onStateChanged;

            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            try
            {
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)12288;
            }
            catch
            {
            }

            byte[] masterKey = Hkdf.Base64UrlDecode(config.master_key);
            byte[] kAuth;
            Hkdf.DeriveKeys(masterKey, out kAuth, out _encKey);

            string devId = config.iotda.device_id.Trim();
            _upTopic = string.IsNullOrWhiteSpace(config.iotda.up_topic)
                ? "$oc/devices/" + devId + "/sys/messages/up"
                : config.iotda.up_topic.Trim();
            _downTopic = string.IsNullOrWhiteSpace(config.iotda.down_topic)
                ? "cc/to_desktop"
                : config.iotda.down_topic.Trim();

            _lockMonitor.LockStateChanged += OnLockStateChanged;
        }

        public void Start()
        {
            _cts = new CancellationTokenSource();
            _loopTask = Task.Run(() => RunLoopAsync(_cts.Token));
        }

        private void OnLockStateChanged(bool locked)
        {
            if (!_isMqttReady || _cts == null || _cts.IsCancellationRequested) return;
            NotifyState(locked ? ConnectionState.Locked : ConnectionState.Online);
            Task.Run(async () =>
            {
                try
                {
                    await PublishStatusAsync(_cts.Token).ConfigureAwait(false);
                }
                catch
                {
                }
            });
        }

        private void NotifyState(ConnectionState state)
        {
            var cb = _onStateChanged;
            if (cb != null) cb(state);
        }

        private int NextPacketId()
        {
            int next = Interlocked.Increment(ref _packetIdSeq);
            int normalized = (next & 0xFFFF);
            return normalized == 0 ? 1 : normalized;
        }

        private async Task RunLoopAsync(CancellationToken ct)
        {
            int backoffMs = 1000;

            while (!ct.IsCancellationRequested)
            {
                ClientWebSocket ws = null;
                CancellationTokenSource connCts = null;
                try
                {
                    IotdaCredentials creds = MqttCodec.BuildIotdaCredentials(
                        _config.iotda.endpoint,
                        _config.iotda.device_id,
                        _config.iotda.device_secret,
                        DateTime.UtcNow);

                    ws = new ClientWebSocket();
                    ws.Options.AddSubProtocol("mqtt");
                    ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(30);

                    await ws.ConnectAsync(new Uri(creds.Url), ct).ConfigureAwait(false);
                    _activeWs = ws;
                    _isMqttReady = false;

                    byte[] connectPkt = MqttCodec.BuildConnect(creds.ClientId, creds.Username, creds.Password, 45);
                    await SendFrameAsync(ws, connectPkt, ct).ConfigureAwait(false);

                    connCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    Task heartbeatTask = null;

                    var rxBuf = new MemoryStream();
                    byte[] recvChunk = new byte[8192];

                    while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                    {
                        WebSocketReceiveResult res = await ws.ReceiveAsync(new ArraySegment<byte>(recvChunk), ct).ConfigureAwait(false);
                        if (res.MessageType == WebSocketMessageType.Close)
                        {
                            break;
                        }
                        if (res.Count > 0)
                        {
                            rxBuf.Write(recvChunk, 0, res.Count);
                        }

                        byte[] raw = rxBuf.ToArray();
                        int consumedTotal = 0;

                        while (consumedTotal < raw.Length)
                        {
                            byte[] slice = consumedTotal == 0 ? raw : SubArray(raw, consumedTotal);
                            MqttPacket pkt;
                            int consumed;
                            if (!MqttCodec.TryParsePacket(slice, slice.Length, out pkt, out consumed))
                            {
                                break;
                            }
                            consumedTotal += consumed;

                            if (pkt.PacketType == MqttCodec.TypeConnAck)
                            {
                                if (pkt.ConnAckCode != 0)
                                {
                                    throw new InvalidOperationException("IoTDA MQTT CONNACK rejected: " + pkt.ConnAckCode);
                                }
                                _isMqttReady = true;
                                backoffMs = 1000;
                                byte[] subPkt = MqttCodec.BuildSubscribe(NextPacketId(), _downTopic, 1);
                                await SendFrameAsync(ws, subPkt, ct).ConfigureAwait(false);

                                bool locked = _lockMonitor.IsWorkstationLocked();
                                NotifyState(locked ? ConnectionState.Locked : ConnectionState.Online);
                                await PublishStatusAsync(ct).ConfigureAwait(false);

                                if (heartbeatTask == null)
                                {
                                    heartbeatTask = Task.Run(() => RunHeartbeatAsync(ws, connCts.Token));
                                }
                            }
                            else if (pkt.PacketType == MqttCodec.TypePublish)
                            {
                                if (pkt.Qos == 1 && pkt.PacketId > 0)
                                {
                                    await SendFrameAsync(ws, MqttCodec.BuildPubAck(pkt.PacketId), ct).ConfigureAwait(false);
                                }
                                await HandleIncomingPayloadAsync(pkt.Payload, ct).ConfigureAwait(false);
                            }
                        }

                        if (consumedTotal > 0)
                        {
                            int remaining = raw.Length - consumedTotal;
                            rxBuf.SetLength(0);
                            if (remaining > 0)
                            {
                                rxBuf.Write(raw, consumedTotal, remaining);
                            }
                        }
                    }

                    if (connCts != null) connCts.Cancel();
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch
                {
                    // Fall through to reconnect with exponential backoff
                }
                finally
                {
                    _isMqttReady = false;
                    _activeWs = null;
                    if (connCts != null)
                    {
                        try { connCts.Cancel(); } catch { }
                        connCts.Dispose();
                    }
                    if (ws != null)
                    {
                        try { ws.Dispose(); } catch { }
                    }
                }

                if (ct.IsCancellationRequested) break;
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

        private async Task RunHeartbeatAsync(ClientWebSocket ws, CancellationToken ct)
        {
            int tick = 0;
            while (!ct.IsCancellationRequested && ws.State == WebSocketState.Open)
            {
                try
                {
                    await Task.Delay(12000, ct).ConfigureAwait(false);
                    if (ct.IsCancellationRequested || ws.State != WebSocketState.Open) break;

                    tick++;
                    await PublishStatusAsync(ct).ConfigureAwait(false);
                    if (tick % 2 == 0)
                    {
                        await SendFrameAsync(ws, MqttCodec.BuildPingReq(), ct).ConfigureAwait(false);
                    }
                }
                catch
                {
                    break;
                }
            }
        }

        private async Task HandleIncomingPayloadAsync(string rawPayload, CancellationToken ct)
        {
            Dictionary<string, object> env = MqttCodec.UnwrapIotdaEnvelope(rawPayload);
            if (env == null) return;

            string kind = GetString(env, "kind");
            if (string.Equals(kind, "ping", StringComparison.OrdinalIgnoreCase))
            {
                await PublishStatusAsync(ct).ConfigureAwait(false);
                return;
            }

            string msgId = GetString(env, "msg_id");
            string ivStr = GetString(env, "iv");
            string ctStr = GetString(env, "ciphertext");
            long seq = GetLong(env, "seq");

            if (string.IsNullOrEmpty(msgId) || string.IsNullOrEmpty(ivStr) || string.IsNullOrEmpty(ctStr))
            {
                return;
            }

            if (IsDuplicate(msgId))
            {
                await PublishAckAsync(msgId, "duplicate", "", ct).ConfigureAwait(false);
                return;
            }

            var serializer = new JavaScriptSerializer();
            PlainPayloadDto payload;
            try
            {
                byte[] iv = Hkdf.Base64UrlDecode(ivStr);
                byte[] ctWithTag = Hkdf.Base64UrlDecode(ctStr);
                byte[] aad = Encoding.UTF8.GetBytes(msgId + ":" + seq.ToString(CultureInfo.InvariantCulture));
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
                await PublishAckAsync(msgId, "decrypt_failed", "", ct).ConfigureAwait(false);
                return;
            }

            RecordSeen(msgId);

            DispatchResult result;
            if (string.Equals(payload.type, "key", StringComparison.OrdinalIgnoreCase))
            {
                result = _dispatcher.DispatchKey(payload.key);
            }
            else
            {
                result = _dispatcher.DispatchText(payload.text);
            }

            await PublishAckAsync(msgId, result.Status, result.Detail ?? "", ct).ConfigureAwait(false);
        }

        private string WrapUpPayload(string innerJson)
        {
            if (_upTopic.EndsWith("/sys/messages/up", StringComparison.Ordinal))
            {
                var serializer = new JavaScriptSerializer();
                return serializer.Serialize(new { content = innerJson });
            }
            return innerJson;
        }

        private async Task PublishStatusAsync(CancellationToken ct)
        {
            ClientWebSocket ws = _activeWs;
            if (ws == null || ws.State != WebSocketState.Open || !_isMqttReady) return;

            bool locked = _lockMonitor.IsWorkstationLocked();
            string stateStr = locked ? "locked" : "online";
            long ts = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            string json = "{\"kind\":\"status\",\"pc_state\":\"" + stateStr + "\",\"ts\":" + ts.ToString(CultureInfo.InvariantCulture) + "}";
            byte[] pkt = MqttCodec.BuildPublish(_upTopic, WrapUpPayload(json), 0, 0);
            await SendFrameAsync(ws, pkt, ct).ConfigureAwait(false);
        }

        private async Task PublishAckAsync(string msgId, string status, string detail, CancellationToken ct)
        {
            ClientWebSocket ws = _activeWs;
            if (ws == null || ws.State != WebSocketState.Open || !_isMqttReady) return;

            var serializer = new JavaScriptSerializer();
            string json = serializer.Serialize(new
            {
                kind = "ack",
                msg_id = msgId,
                status = status,
                detail = detail
            });
            byte[] pkt = MqttCodec.BuildPublish(_upTopic, WrapUpPayload(json), 1, NextPacketId());
            await SendFrameAsync(ws, pkt, ct).ConfigureAwait(false);
        }

        private async Task SendFrameAsync(ClientWebSocket ws, byte[] data, CancellationToken ct)
        {
            await _sendLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (ws.State == WebSocketState.Open)
                {
                    await ws.SendAsync(new ArraySegment<byte>(data), WebSocketMessageType.Binary, true, ct).ConfigureAwait(false);
                }
            }
            finally
            {
                _sendLock.Release();
            }
        }

        private bool IsDuplicate(string msgId)
        {
            return _seenSet.Contains(msgId);
        }

        private void RecordSeen(string msgId)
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
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToString(val, CultureInfo.InvariantCulture);
            }
            return string.Empty;
        }

        private static long GetLong(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                try
                {
                    return Convert.ToInt64(val, CultureInfo.InvariantCulture);
                }
                catch
                {
                    return 0;
                }
            }
            return 0;
        }

        private static byte[] SubArray(byte[] src, int offset)
        {
            int len = src.Length - offset;
            byte[] dst = new byte[len];
            Buffer.BlockCopy(src, offset, dst, 0, len);
            return dst;
        }

        public void Dispose()
        {
            _lockMonitor.LockStateChanged -= OnLockStateChanged;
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
            _sendLock.Dispose();
        }
    }
}
