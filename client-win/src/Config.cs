using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace CursorCast
{
    public sealed class IotdaAppConfig
    {
        public string endpoint { get; set; }
        public string device_id { get; set; }
        public string device_secret { get; set; }
        public string up_topic { get; set; }
        public string down_topic { get; set; }

        // Optional fields used to generate mobile pairing QR code (do not affect desktop connection)
        public string web_url { get; set; }
        public string mobile_device_id { get; set; }
        public string mobile_device_secret { get; set; }
        public string mobile_up_topic { get; set; }
        public string mobile_down_topic { get; set; }

        public bool IsConfigured()
        {
            return !string.IsNullOrWhiteSpace(endpoint)
                && !endpoint.Contains("REPLACE_WITH")
                && !string.IsNullOrWhiteSpace(device_id)
                && !device_id.Contains("REPLACE_WITH")
                && !string.IsNullOrWhiteSpace(device_secret)
                && !device_secret.Contains("REPLACE_WITH");
        }

        public bool CanGenerateMobilePairing()
        {
            return !string.IsNullOrWhiteSpace(endpoint)
                && !endpoint.Contains("REPLACE_WITH")
                && !string.IsNullOrWhiteSpace(mobile_device_id)
                && !mobile_device_id.Contains("REPLACE_WITH")
                && !string.IsNullOrWhiteSpace(mobile_device_secret)
                && !mobile_device_secret.Contains("REPLACE_WITH");
        }
    }

    public sealed class AppConfig
    {
        public string transport { get; set; }
        public string server_url { get; set; }
        public string master_key { get; set; }
        public IotdaAppConfig iotda { get; set; }
        public int poll_timeout_sec { get; set; }
        public int clipboard_fallback_length { get; set; }
        public bool protect_non_text_clip { get; set; }

        public AppConfig()
        {
            transport = "iotda";
            server_url = "";
            master_key = "REPLACE_WITH_BASE64URL_MASTER_KEY";
            iotda = new IotdaAppConfig
            {
                endpoint = "REPLACE_WITH_IOTDA_ENDPOINT.myhuaweicloud.com",
                device_id = "REPLACE_WITH_DESKTOP_DEVICE_ID",
                device_secret = "REPLACE_WITH_DESKTOP_DEVICE_SECRET",
                up_topic = "",
                down_topic = ""
            };
            poll_timeout_sec = 20;
            clipboard_fallback_length = 120;
            protect_non_text_clip = true;
        }

        public bool UseIotda()
        {
            if (string.Equals(transport, "iotda", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (string.Equals(transport, "relay", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            return iotda != null && !string.IsNullOrWhiteSpace(iotda.endpoint);
        }

        public bool IsConfigured()
        {
            if (string.IsNullOrWhiteSpace(master_key) || master_key.Contains("REPLACE_WITH"))
            {
                return false;
            }
            if (UseIotda())
            {
                return iotda != null && iotda.IsConfigured();
            }
            return !string.IsNullOrWhiteSpace(server_url)
                && !server_url.Contains("REPLACE_WITH");
        }
    }

    public static class ConfigLoader
    {
        public const string ConfigFileName = "cursorcast.json";

        public static string GetConfigDirectory()
        {
            return AppDomain.CurrentDomain.BaseDirectory;
        }

        public static string GetConfigPath()
        {
            return Path.Combine(GetConfigDirectory(), ConfigFileName);
        }

        public static AppConfig LoadOrCreateTemplate(out bool createdTemplate, out string error)
        {
            createdTemplate = false;
            error = null;
            string path = GetConfigPath();

            if (!File.Exists(path))
            {
                try
                {
                    string template = "{\r\n"
                        + "  \"transport\": \"iotda\",\r\n"
                        + "  \"master_key\": \"REPLACE_WITH_BASE64URL_MASTER_KEY\",\r\n"
                        + "  \"iotda\": {\r\n"
                        + "    \"endpoint\": \"REPLACE_WITH_IOTDA_ENDPOINT.myhuaweicloud.com\",\r\n"
                        + "    \"device_id\": \"REPLACE_WITH_DESKTOP_DEVICE_ID\",\r\n"
                        + "    \"device_secret\": \"REPLACE_WITH_DESKTOP_DEVICE_SECRET\"\r\n"
                        + "  },\r\n"
                        + "  \"clipboard_fallback_length\": 120,\r\n"
                        + "  \"protect_non_text_clip\": true\r\n"
                        + "}\r\n";
                    File.WriteAllText(path, template, new UTF8Encoding(false));
                    createdTemplate = true;
                }
                catch (Exception ex)
                {
                    error = ex.Message;
                }
                return new AppConfig();
            }

            try
            {
                string json = File.ReadAllText(path, Encoding.UTF8);
                var serializer = new JavaScriptSerializer();
                var cfg = serializer.Deserialize<AppConfig>(json) ?? new AppConfig();
                if (string.IsNullOrWhiteSpace(cfg.transport))
                {
                    cfg.transport = (cfg.iotda != null && !string.IsNullOrWhiteSpace(cfg.iotda.endpoint))
                        ? "iotda"
                        : "relay";
                }
                if (cfg.poll_timeout_sec <= 0 || cfg.poll_timeout_sec > 20)
                {
                    cfg.poll_timeout_sec = 20;
                }
                if (cfg.clipboard_fallback_length <= 0)
                {
                    cfg.clipboard_fallback_length = 120;
                }
                if (!string.IsNullOrWhiteSpace(cfg.server_url))
                {
                    cfg.server_url = cfg.server_url.Trim().TrimEnd('/');
                }
                if (!string.IsNullOrWhiteSpace(cfg.master_key))
                {
                    cfg.master_key = cfg.master_key.Trim();
                }
                return cfg;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return new AppConfig();
            }
        }
    }
}
