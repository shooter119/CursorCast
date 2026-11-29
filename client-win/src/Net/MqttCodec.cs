using System;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace CursorCast.Net
{
    public sealed class IotdaCredentials
    {
        public string Url { get; set; }
        public string ClientId { get; set; }
        public string Username { get; set; }
        public string Password { get; set; }
        public string Timestamp { get; set; }
    }

    public sealed class MqttPacket
    {
        public int PacketType { get; set; }
        public int Qos { get; set; }
        public int PacketId { get; set; }
        public int ConnAckCode { get; set; }
        public string Topic { get; set; }
        public string Payload { get; set; }
    }

    public static class MqttCodec
    {
        public const int TypeConnect = 1;
        public const int TypeConnAck = 2;
        public const int TypePublish = 3;
        public const int TypePubAck = 4;
        public const int TypeSubscribe = 8;
        public const int TypeSubAck = 9;
        public const int TypePingReq = 12;
        public const int TypePingResp = 13;
        public const int TypeDisconnect = 14;

        public static string NormalizeEndpoint(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
            string s = raw.Trim();
            if (s.StartsWith("wss://", StringComparison.OrdinalIgnoreCase)) s = s.Substring(6);
            else if (s.StartsWith("ws://", StringComparison.OrdinalIgnoreCase)) s = s.Substring(5);
            else if (s.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) s = s.Substring(8);
            else if (s.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) s = s.Substring(7);

            int slash = s.IndexOf('/');
            if (slash >= 0) s = s.Substring(0, slash);
            if (s.EndsWith(":443", StringComparison.Ordinal)) s = s.Substring(0, s.Length - 4);
            return s.Trim();
        }

        public static string FormatTimestamp(DateTime utcNow)
        {
            return utcNow.ToUniversalTime().ToString("yyyyMMddHH", CultureInfo.InvariantCulture);
        }

        public static IotdaCredentials BuildIotdaCredentials(
            string endpoint,
            string deviceId,
            string deviceSecret,
            DateTime utcNow)
        {
            string host = NormalizeEndpoint(endpoint);
            string id = (deviceId ?? string.Empty).Trim();
            string secret = (deviceSecret ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(host) || string.IsNullOrEmpty(id) || string.IsNullOrEmpty(secret))
            {
                throw new ArgumentException("华为云 IoTDA 配置不完整（endpoint / device_id / device_secret 均不能为空）");
            }

            string ts = FormatTimestamp(utcNow);
            byte[] keyBytes = Encoding.UTF8.GetBytes(ts);
            byte[] dataBytes = Encoding.UTF8.GetBytes(secret);
            string password;
            using (var hmac = new HMACSHA256(keyBytes))
            {
                byte[] digest = hmac.ComputeHash(dataBytes);
                password = ToLowerHex(digest);
            }

            return new IotdaCredentials
            {
                Url = "wss://" + host + ":443/mqtt",
                ClientId = id + "_0_0_" + ts,
                Username = id,
                Password = password,
                Timestamp = ts
            };
        }

        public static byte[] EncodeRemainingLength(int length)
        {
            if (length < 0 || length > 268435455)
            {
                throw new ArgumentOutOfRangeException("length");
            }
            var list = new List<byte>(4);
            int x = length;
            do
            {
                int encodedByte = x % 128;
                x /= 128;
                if (x > 0) encodedByte |= 0x80;
                list.Add((byte)encodedByte);
            } while (x > 0);
            return list.ToArray();
        }

        public static bool TryDecodeRemainingLength(byte[] buf, int offset, int count, out int value, out int bytesRead)
        {
            value = 0;
            bytesRead = 0;
            int multiplier = 1;
            while (true)
            {
                if (offset + bytesRead >= count)
                {
                    return false;
                }
                byte encodedByte = buf[offset + bytesRead];
                bytesRead++;
                value += (encodedByte & 0x7F) * multiplier;
                if ((encodedByte & 0x80) == 0)
                {
                    return true;
                }
                multiplier *= 128;
                if (bytesRead >= 4)
                {
                    throw new FormatException("Malformed MQTT remaining length");
                }
            }
        }

        public static byte[] BuildConnect(string clientId, string username, string password, int keepAliveSec)
        {
            var body = new List<byte>(128);
            // Protocol Name "MQTT", Level 4 (3.1.1), Flags: CleanSession|Username|Password (0xC2)
            body.Add(0x00);
            body.Add(0x04);
            body.Add((byte)'M');
            body.Add((byte)'Q');
            body.Add((byte)'T');
            body.Add((byte)'T');
            body.Add(0x04);
            body.Add(0xC2);
            body.Add((byte)((keepAliveSec >> 8) & 0xFF));
            body.Add((byte)(keepAliveSec & 0xFF));

            AppendUtf8Field(body, clientId);
            AppendUtf8Field(body, username);
            AppendUtf8Field(body, password);
            return WrapPacket(0x10, body);
        }

        public static byte[] BuildSubscribe(int packetId, string topic, byte qos)
        {
            var body = new List<byte>(64);
            body.Add((byte)((packetId >> 8) & 0xFF));
            body.Add((byte)(packetId & 0xFF));
            AppendUtf8Field(body, topic);
            body.Add(qos);
            return WrapPacket(0x82, body);
        }

        public static byte[] BuildPublish(string topic, string payloadText, int qos, int packetId)
        {
            byte header = (byte)(qos == 1 ? 0x32 : 0x30);
            byte[] payloadBytes = Encoding.UTF8.GetBytes(payloadText ?? string.Empty);
            var body = new List<byte>(topic.Length + payloadBytes.Length + 8);
            AppendUtf8Field(body, topic);
            if (qos == 1)
            {
                body.Add((byte)((packetId >> 8) & 0xFF));
                body.Add((byte)(packetId & 0xFF));
            }
            body.AddRange(payloadBytes);
            return WrapPacket(header, body);
        }

        public static byte[] BuildPubAck(int packetId)
        {
            return new byte[] { 0x40, 0x02, (byte)((packetId >> 8) & 0xFF), (byte)(packetId & 0xFF) };
        }

        public static byte[] BuildPingReq()
        {
            return new byte[] { 0xC0, 0x00 };
        }

        public static byte[] BuildDisconnect()
        {
            return new byte[] { 0xE0, 0x00 };
        }

        public static bool TryParsePacket(byte[] buf, int count, out MqttPacket packet, out int consumed)
        {
            packet = null;
            consumed = 0;
            if (count < 2) return false;

            int remLen;
            int remBytes;
            if (!TryDecodeRemainingLength(buf, 1, count, out remLen, out remBytes))
            {
                return false;
            }

            int totalLen = 1 + remBytes + remLen;
            if (count < totalLen) return false;

            byte header = buf[0];
            int packetType = (header >> 4) & 0x0F;
            int bodyStart = 1 + remBytes;

            var pkt = new MqttPacket { PacketType = packetType };

            if (packetType == TypeConnAck)
            {
                pkt.ConnAckCode = remLen >= 2 ? buf[bodyStart + 1] : 255;
            }
            else if (packetType == TypePublish)
            {
                int qos = (header >> 1) & 0x03;
                pkt.Qos = qos;
                if (remLen >= 2)
                {
                    int topicLen = (buf[bodyStart] << 8) | buf[bodyStart + 1];
                    int pos = bodyStart + 2;
                    if (pos + topicLen <= totalLen)
                    {
                        pkt.Topic = Encoding.UTF8.GetString(buf, pos, topicLen);
                        pos += topicLen;
                        if (qos > 0 && pos + 2 <= totalLen)
                        {
                            pkt.PacketId = (buf[pos] << 8) | buf[pos + 1];
                            pos += 2;
                        }
                        pkt.Payload = Encoding.UTF8.GetString(buf, pos, totalLen - pos);
                    }
                }
            }
            else if (packetType == TypePubAck || packetType == TypeSubAck)
            {
                if (remLen >= 2)
                {
                    pkt.PacketId = (buf[bodyStart] << 8) | buf[bodyStart + 1];
                }
            }

            packet = pkt;
            consumed = totalLen;
            return true;
        }

        /// <summary>
        /// Unwraps Huawei Cloud IoTDA rule-engine M2M forwarding envelopes (raw, content, payload, notify_data.body.content).
        /// </summary>
        public static Dictionary<string, object> UnwrapIotdaEnvelope(string rawJson)
        {
            if (string.IsNullOrWhiteSpace(rawJson)) return null;
            var serializer = new JavaScriptSerializer();
            object current;
            try
            {
                current = serializer.DeserializeObject(rawJson);
            }
            catch
            {
                return null;
            }

            for (int depth = 0; depth < 5; depth++)
            {
                var str = current as string;
                if (str != null)
                {
                    try
                    {
                        current = serializer.DeserializeObject(str);
                        continue;
                    }
                    catch
                    {
                        return null;
                    }
                }

                var dict = current as Dictionary<string, object>;
                if (dict == null) return null;

                if (dict.ContainsKey("kind") || dict.ContainsKey("msg_id") || dict.ContainsKey("ciphertext"))
                {
                    return dict;
                }

                object next;
                if (dict.TryGetValue("content", out next) && next != null)
                {
                    current = next;
                    continue;
                }
                if (dict.TryGetValue("payload", out next) && next != null)
                {
                    current = next;
                    continue;
                }
                object notifyObj;
                if (dict.TryGetValue("notify_data", out notifyObj))
                {
                    var notifyDict = notifyObj as Dictionary<string, object>;
                    object bodyObj;
                    if (notifyDict != null && notifyDict.TryGetValue("body", out bodyObj))
                    {
                        var bodyDict = bodyObj as Dictionary<string, object>;
                        object contentObj;
                        if (bodyDict != null && bodyDict.TryGetValue("content", out contentObj) && contentObj != null)
                        {
                            current = contentObj;
                            continue;
                        }
                    }
                }
                return dict;
            }
            return null;
        }

        private static void AppendUtf8Field(List<byte> target, string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text ?? string.Empty);
            target.Add((byte)((bytes.Length >> 8) & 0xFF));
            target.Add((byte)(bytes.Length & 0xFF));
            target.AddRange(bytes);
        }

        private static byte[] WrapPacket(byte headerByte, List<byte> body)
        {
            byte[] rem = EncodeRemainingLength(body.Count);
            byte[] outBuf = new byte[1 + rem.Length + body.Count];
            outBuf[0] = headerByte;
            Buffer.BlockCopy(rem, 0, outBuf, 1, rem.Length);
            body.CopyTo(outBuf, 1 + rem.Length);
            return outBuf;
        }

        private static string ToLowerHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            for (int i = 0; i < bytes.Length; i++)
            {
                sb.Append(bytes[i].ToString("x2", CultureInfo.InvariantCulture));
            }
            return sb.ToString();
        }
    }
}
