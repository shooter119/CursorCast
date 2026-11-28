using System;

namespace CursorCast.Input
{
    public sealed class DispatchResult
    {
        public string Status { get; set; }
        public string Detail { get; set; }
    }

    public sealed class InputDispatcher
    {
        private readonly LockMonitor _lockMonitor;
        private readonly AppConfig _config;
        private readonly Action<string, string> _notifyBalloon;
        private volatile bool _paused;

        public InputDispatcher(LockMonitor lockMonitor, AppConfig config, Action<string, string> notifyBalloon)
        {
            _lockMonitor = lockMonitor;
            _config = config;
            _notifyBalloon = notifyBalloon;
        }

        public bool IsPaused
        {
            get { return _paused; }
            set { _paused = value; }
        }

        public DispatchResult DispatchText(string text)
        {
            if (_paused)
            {
                return new DispatchResult { Status = "paused", Detail = "桌面端已暂停" };
            }
            if (_lockMonitor.IsWorkstationLocked())
            {
                return new DispatchResult { Status = "blocked_locked", Detail = "PC 已锁屏" };
            }
            if (string.IsNullOrEmpty(text))
            {
                return new DispatchResult { Status = "injected" };
            }

            bool useClipboard = text.IndexOf('\n') >= 0
                || text.IndexOf('\r') >= 0
                || text.Length >= _config.clipboard_fallback_length;

            InjectStatus st = useClipboard
                ? ClipboardInjector.InjectText(text, _config.protect_non_text_clip)
                : UnicodeInjector.InjectText(text);

            return MapStatus(st);
        }

        public DispatchResult DispatchKey(string key)
        {
            if (_paused)
            {
                return new DispatchResult { Status = "paused", Detail = "桌面端已暂停" };
            }
            if (_lockMonitor.IsWorkstationLocked())
            {
                return new DispatchResult { Status = "blocked_locked", Detail = "PC 已锁屏" };
            }
            if (!ForegroundGuard.IsSafeForRemoteControlKey())
            {
                return new DispatchResult { Status = "blocked_foreground", Detail = "前台非输入区" };
            }

            InjectStatus st;
            switch ((key ?? string.Empty).ToLowerInvariant())
            {
                case "enter":
                    st = UnicodeInjector.SendEnter();
                    break;
                case "backspace":
                    st = UnicodeInjector.SendBackspace();
                    break;
                case "undo":
                    st = UnicodeInjector.SendCtrlZ();
                    break;
                default:
                    return new DispatchResult { Status = "error", Detail = "unsupported key" };
            }

            return MapStatus(st);
        }

        private DispatchResult MapStatus(InjectStatus st)
        {
            if (st == InjectStatus.Injected)
            {
                return new DispatchResult { Status = "injected" };
            }
            if (st == InjectStatus.BlockedUipi)
            {
                if (_notifyBalloon != null)
                {
                    _notifyBalloon("CursorCast（投字）", "当前焦点为管理员提权窗口，受系统安全策略(UIPI)限制无法注入。");
                }
                return new DispatchResult { Status = "blocked_uipi", Detail = "管理员窗口受限" };
            }
            return new DispatchResult { Status = "error", Detail = "inject failed" };
        }
    }
}
