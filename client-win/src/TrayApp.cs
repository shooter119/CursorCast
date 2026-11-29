using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using CursorCast.Input;
using CursorCast.Net;

namespace CursorCast
{
    /// <summary>
    /// Silent tray-only ApplicationContext. Creates zero visible forms and never steals foreground focus.
    /// </summary>
    public sealed class TrayApp : ApplicationContext
    {
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);

        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _pauseItem;
        private readonly LockMonitor _lockMonitor;
        private readonly InputDispatcher _dispatcher;
        private readonly IMessageClient _messageClient;
        private readonly SynchronizationContext _uiSync;
        private ConnectionState _connState = ConnectionState.Reconnecting;
        private volatile bool _disposed;

        public TrayApp()
        {
            _uiSync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            _lockMonitor = new LockMonitor();

            bool createdTemplate;
            string configErr;
            AppConfig config = ConfigLoader.LoadOrCreateTemplate(out createdTemplate, out configErr);

            _statusItem = new ToolStripMenuItem("状态：初始化中…") { Enabled = false };
            _pauseItem = new ToolStripMenuItem("暂停接收", null, OnTogglePause);
            var openDirItem = new ToolStripMenuItem("打开配置目录", null, OnOpenConfigDir);
            var exitItem = new ToolStripMenuItem("退出", null, OnExit);

            var menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_pauseItem);
            menu.Items.Add(openDirItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = CreateTrayIcon(),
                ContextMenuStrip = menu,
                Visible = true,
                Text = "投字 (CursorCast) - 重连中"
            };

            _dispatcher = new InputDispatcher(_lockMonitor, config, ShowBalloonSafe);
            _lockMonitor.LockStateChanged += OnLockChanged;

            if (createdTemplate || !config.IsConfigured() || !string.IsNullOrEmpty(configErr))
            {
                _connState = ConnectionState.Unconfigured;
                UpdateStatusUi();
                string tip = createdTemplate
                    ? "已生成 cursorcast.json 配置模板，请填入华为云 IoTDA 配置与 master_key 后重启程序。"
                    : ("配置未就绪，请检查同级目录 cursorcast.json。" + (configErr ?? ""));
                ShowBalloonSafe("CursorCast（投字）", tip);
                return;
            }

            try
            {
                _messageClient = config.UseIotda()
                    ? (IMessageClient)new IotdaMqttClient(config, _lockMonitor, _dispatcher, OnConnectionStateChanged)
                    : new PollClient(config, _lockMonitor, _dispatcher, OnConnectionStateChanged);
                _messageClient.Start();
            }
            catch (Exception ex)
            {
                _connState = ConnectionState.Unconfigured;
                UpdateStatusUi();
                ShowBalloonSafe("CursorCast（投字）配置错误", ex.Message);
            }
        }

        private void OnConnectionStateChanged(ConnectionState state)
        {
            if (_disposed) return;
            _uiSync.Post(_ =>
            {
                if (_disposed) return;
                _connState = state;
                UpdateStatusUi();
            }, null);
        }

        private void OnLockChanged(bool locked)
        {
            if (_disposed) return;
            _uiSync.Post(_ =>
            {
                if (_disposed) return;
                UpdateStatusUi();
            }, null);
        }

        private void OnTogglePause(object sender, EventArgs e)
        {
            if (_disposed) return;
            _dispatcher.IsPaused = !_dispatcher.IsPaused;
            _pauseItem.Text = _dispatcher.IsPaused ? "恢复接收" : "暂停接收";
            UpdateStatusUi();
        }

        private void OnOpenConfigDir(object sender, EventArgs e)
        {
            try
            {
                Process.Start("explorer.exe", ConfigLoader.GetConfigDirectory());
            }
            catch
            {
            }
        }

        private void OnExit(object sender, EventArgs e)
        {
            ExitThread();
        }

        private void UpdateStatusUi()
        {
            if (_disposed) return;
            string label;
            if (_connState == ConnectionState.Unconfigured)
            {
                label = "未配置";
            }
            else if (_dispatcher.IsPaused)
            {
                label = "已暂停";
            }
            else if (_connState == ConnectionState.Locked || _lockMonitor.IsWorkstationLocked())
            {
                label = "已锁屏";
            }
            else if (_connState == ConnectionState.Online)
            {
                label = "在线";
            }
            else
            {
                label = "重连中";
            }

            _statusItem.Text = "状态：" + label;
            _trayIcon.Text = "投字 (CursorCast) - " + label;
        }

        private void ShowBalloonSafe(string title, string text)
        {
            if (_disposed) return;
            _uiSync.Post(_ =>
            {
                if (_disposed) return;
                try
                {
                    _trayIcon.ShowBalloonTip(3500, title, text, ToolTipIcon.Info);
                }
                catch
                {
                }
            }, null);
        }

        private static Icon CreateTrayIcon()
        {
            using (var bmp = new Bitmap(16, 16))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.FromArgb(15, 23, 42));
                using (var pen = new Pen(Color.FromArgb(16, 185, 129), 2f))
                {
                    g.DrawRectangle(pen, 2, 2, 11, 11);
                }
                using (var brush = new SolidBrush(Color.FromArgb(56, 189, 248)))
                {
                    g.FillRectangle(brush, 5, 5, 2, 6);
                    g.FillRectangle(brush, 8, 7, 4, 2);
                }
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (var rawIcon = Icon.FromHandle(hIcon))
                    {
                        return (Icon)rawIcon.Clone();
                    }
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && !_disposed)
            {
                _disposed = true;
                _lockMonitor.LockStateChanged -= OnLockChanged;
                if (_messageClient != null) _messageClient.Dispose();
                _lockMonitor.Dispose();
                _trayIcon.Visible = false;
                Icon iconToDispose = _trayIcon.Icon;
                _trayIcon.Icon = null;
                if (iconToDispose != null) iconToDispose.Dispose();
                _trayIcon.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
