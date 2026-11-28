using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace CursorCast
{
    public sealed class AppConfig
    {
        public string server_url { get; set; }
        public string master_key { get; set; }
        public int poll_timeout_sec { get; set; }
        public int clipboard_fallback_length { get; set; }
        public bool protect_non_text_clip { get; set; }

        public AppConfig()
        {
            server_url = "https://input.meiyou.xyz/REPLACE_WITH_SECRET_PREFIX";
            master_key = "REPLACE_WITH_BASE64URL_MASTER_KEY";
            poll_timeout_sec = 20;
            clipboard_fallback_length = 120;
            protect_non_text_clip = true;
        }

        public bool IsConfigured()
        {
            return !string.IsNullOrWhiteSpace(server_url)
                && !server_url.Contains("REPLACE_WITH")
                && !string.IsNullOrWhiteSpace(master_key)
                && !master_key.Contains("REPLACE_WITH");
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
                        + "  \"server_url\": \"https://input.meiyou.xyz/REPLACE_WITH_SECRET_PREFIX\",\r\n"
                        + "  \"master_key\": \"REPLACE_WITH_BASE64URL_MASTER_KEY\",\r\n"
                        + "  \"poll_timeout_sec\": 20,\r\n"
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
