using System;
using System.Collections.Generic;
using System.Text;
using CursorCast.Crypto;

namespace CursorCast
{
    public static class PairingLinkBuilder
    {
        private const string DefaultMobileDownTopic = "cc/to_mobile";

        /// <summary>
        /// Normalizes an IoTDA endpoint by stripping any scheme prefix (e.g. wss://, https://),
        /// trailing path, and default :443 port.
        /// </summary>
        public static string NormalizeEndpoint(string endpoint)
        {
            if (string.IsNullOrWhiteSpace(endpoint))
            {
                return string.Empty;
            }

            string s = endpoint.Trim();
            int schemeIdx = s.IndexOf("://", StringComparison.Ordinal);
            if (schemeIdx >= 0)
            {
                s = s.Substring(schemeIdx + 3);
            }

            int slashIdx = s.IndexOf('/');
            if (slashIdx >= 0)
            {
                s = s.Substring(0, slashIdx);
            }

            int queryIdx = s.IndexOf('?');
            if (queryIdx >= 0)
            {
                s = s.Substring(0, queryIdx);
            }

            if (s.EndsWith(":443", StringComparison.Ordinal))
            {
                s = s.Substring(0, s.Length - 4);
            }

            return s.Trim();
        }

        /// <summary>
        /// Builds the compact JSON payload for IoTDA mobile pairing:
        /// {"k":"...","e":"...","d":"...","s":"..."} with optional "u" and "t" when non-default.
        /// </summary>
        public static string BuildCompactIotdaJson(
            string masterKey,
            string endpoint,
            string mobileDeviceId,
            string mobileDeviceSecret,
            string mobileUpTopic,
            string mobileDownTopic)
        {
            string k = (masterKey ?? string.Empty).Trim();
            string e = NormalizeEndpoint(endpoint);
            string d = (mobileDeviceId ?? string.Empty).Trim();
            string s = (mobileDeviceSecret ?? string.Empty).Trim();
            string u = (mobileUpTopic ?? string.Empty).Trim();
            string t = (mobileDownTopic ?? string.Empty).Trim();

            var sb = new StringBuilder(256);
            sb.Append("{\"k\":\"");
            AppendJsonEscaped(sb, k);
            sb.Append("\",\"e\":\"");
            AppendJsonEscaped(sb, e);
            sb.Append("\",\"d\":\"");
            AppendJsonEscaped(sb, d);
            sb.Append("\",\"s\":\"");
            AppendJsonEscaped(sb, s);
            sb.Append('"');

            string defaultUpTopic = "$oc/devices/" + d + "/sys/messages/up";
            if (!string.IsNullOrEmpty(u) && !string.Equals(u, defaultUpTopic, StringComparison.Ordinal))
            {
                sb.Append(",\"u\":\"");
                AppendJsonEscaped(sb, u);
                sb.Append('"');
            }

            if (!string.IsNullOrEmpty(t) && !string.Equals(t, DefaultMobileDownTopic, StringComparison.Ordinal))
            {
                sb.Append(",\"t\":\"");
                AppendJsonEscaped(sb, t);
                sb.Append('"');
            }

            sb.Append('}');
            return sb.ToString();
        }

        /// <summary>
        /// Builds the full IoTDA pairing URL: {webUrl}/#cfg={base64url(json)}
        /// </summary>
        public static string BuildIotdaPairingUrl(
            string webUrl,
            string masterKey,
            string endpoint,
            string mobileDeviceId,
            string mobileDeviceSecret,
            string mobileUpTopic,
            string mobileDownTopic)
        {
            string normalizedWebUrl = NormalizeBaseUrl(webUrl);
            string json = BuildCompactIotdaJson(
                masterKey,
                endpoint,
                mobileDeviceId,
                mobileDeviceSecret,
                mobileUpTopic,
                mobileDownTopic);
            string encoded = Hkdf.Base64UrlEncode(Encoding.UTF8.GetBytes(json));
            return normalizedWebUrl + "/#cfg=" + encoded;
        }

        /// <summary>
        /// Builds the Relay pairing URL: {serverUrl}/#k={masterKey}
        /// </summary>
        public static string BuildRelayPairingUrl(string serverUrl, string masterKey)
        {
            string normalizedServerUrl = NormalizeBaseUrl(serverUrl);
            string key = (masterKey ?? string.Empty).Trim();
            return normalizedServerUrl + "/#k=" + key;
        }

        public static string NormalizeBaseUrl(string rawUrl)
        {
            if (string.IsNullOrWhiteSpace(rawUrl))
            {
                return string.Empty;
            }
            return rawUrl.Trim().TrimEnd('/');
        }

#if NETFRAMEWORK
        public static bool TryBuildPairingUrl(
            AppConfig config,
            out string url,
            out string displayHost,
            out string error)
        {
            url = null;
            displayHost = null;
            error = null;

            if (config == null)
            {
                error = "未加载到有效配置，请检查 cursorcast.json。";
                return false;
            }

            if (string.IsNullOrWhiteSpace(config.master_key) || config.master_key.Contains("REPLACE_WITH"))
            {
                error = "配置缺少有效的 master_key，请在 cursorcast.json 中补齐后再试。";
                return false;
            }

            if (config.UseIotda())
            {
                var iotda = config.iotda;
                var missing = new List<string>();
                if (iotda == null || string.IsNullOrWhiteSpace(iotda.web_url) || iotda.web_url.Contains("REPLACE_WITH"))
                {
                    missing.Add("iotda.web_url（手机端网页地址，例如 https://cast.fireman119.xyz）");
                }
                if (iotda == null || string.IsNullOrWhiteSpace(iotda.endpoint) || iotda.endpoint.Contains("REPLACE_WITH"))
                {
                    missing.Add("iotda.endpoint");
                }
                if (iotda == null || string.IsNullOrWhiteSpace(iotda.mobile_device_id) || iotda.mobile_device_id.Contains("REPLACE_WITH"))
                {
                    missing.Add("iotda.mobile_device_id");
                }
                if (iotda == null || string.IsNullOrWhiteSpace(iotda.mobile_device_secret) || iotda.mobile_device_secret.Contains("REPLACE_WITH"))
                {
                    missing.Add("iotda.mobile_device_secret");
                }

                if (missing.Count > 0 || iotda == null || !iotda.CanGenerateMobilePairing())
                {
                    error = "无法生成手机配对二维码，请在同级目录 cursorcast.json 中补齐以下字段后重启程序：\r\n- "
                        + string.Join("\r\n- ", missing.ToArray());
                    return false;
                }

                string normalizedWebUrl = NormalizeBaseUrl(iotda.web_url);
                if (!normalizedWebUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                    && !normalizedWebUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                {
                    error = "cursorcast.json 中的 iotda.web_url 必须以 https:// 或 http:// 开头。";
                    return false;
                }

                url = BuildIotdaPairingUrl(
                    normalizedWebUrl,
                    config.master_key,
                    iotda.endpoint,
                    iotda.mobile_device_id,
                    iotda.mobile_device_secret,
                    iotda.mobile_up_topic,
                    iotda.mobile_down_topic);
                displayHost = normalizedWebUrl;
                return true;
            }
            else
            {
                if (string.IsNullOrWhiteSpace(config.server_url) || config.server_url.Contains("REPLACE_WITH"))
                {
                    error = "Relay 模式下配置缺少有效的 server_url，请在 cursorcast.json 中补齐后再试。";
                    return false;
                }

                string normalizedServerUrl = NormalizeBaseUrl(config.server_url);
                url = BuildRelayPairingUrl(normalizedServerUrl, config.master_key);
                displayHost = normalizedServerUrl;
                return true;
            }
        }
#endif

        private static void AppendJsonEscaped(StringBuilder sb, string value)
        {
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20)
                        {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4"));
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
        }
    }
}
