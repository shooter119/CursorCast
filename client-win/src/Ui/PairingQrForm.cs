using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Windows.Forms;

namespace CursorCast.Ui
{
    public sealed class PairingQrForm : Form
    {
        private readonly string _pairingUrl;
        private readonly Button _copyButton;
        private readonly Timer _copyResetTimer;
        private Bitmap _qrBitmap;

        public PairingQrForm(string pairingUrl, string displayHost)
        {
            if (string.IsNullOrWhiteSpace(pairingUrl))
            {
                throw new ArgumentException("Pairing URL must not be empty.", nameof(pairingUrl));
            }

            _pairingUrl = pairingUrl;

            Text = "手机扫码配对 · 投字 (CursorCast)";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            ClientSize = new Size(400, 500);

            var titleLabel = new Label
            {
                Text = "手机扫码配对 · 投字 (CursorCast)",
                Font = new Font("Microsoft YaHei UI", 12f, FontStyle.Bold),
                ForeColor = Color.FromArgb(15, 23, 42),
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(20, 16),
                Size = new Size(360, 28)
            };

            bool[,] matrix = QrCode.Encode(pairingUrl, QrEccLevel.Low);
            _qrBitmap = RenderToBitmap(matrix, 320, 4);

            var qrPictureBox = new PictureBox
            {
                Location = new Point(40, 52),
                Size = new Size(320, 320),
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle,
                SizeMode = PictureBoxSizeMode.CenterImage,
                Image = _qrBitmap
            };

            var hostLabel = new Label
            {
                Text = string.IsNullOrWhiteSpace(displayHost) ? string.Empty : displayHost,
                Font = new Font("Consolas", 9.5f, FontStyle.Regular),
                ForeColor = Color.FromArgb(37, 99, 235),
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(20, 382),
                Size = new Size(360, 22),
                AutoEllipsis = true
            };

            var hintLabel = new Label
            {
                Text = "使用手机系统相机或微信扫码，自动导入配置并添加到主屏幕",
                Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular),
                ForeColor = Color.FromArgb(71, 85, 105),
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(24, 408),
                Size = new Size(352, 36)
            };

            _copyButton = new Button
            {
                Text = "复制配对链接",
                Location = new Point(78, 452),
                Size = new Size(124, 32),
                UseVisualStyleBackColor = true
            };
            _copyButton.Click += OnCopyClick;

            var closeButton = new Button
            {
                Text = "关闭",
                Location = new Point(214, 452),
                Size = new Size(108, 32),
                UseVisualStyleBackColor = true
            };
            closeButton.Click += OnCloseClick;

            _copyResetTimer = new Timer { Interval = 2000 };
            _copyResetTimer.Tick += OnCopyResetTick;

            Controls.Add(titleLabel);
            Controls.Add(qrPictureBox);
            Controls.Add(hostLabel);
            Controls.Add(hintLabel);
            Controls.Add(_copyButton);
            Controls.Add(closeButton);

            CancelButton = closeButton;
        }

        /// <summary>
        /// Renders a QR boolean matrix ([row, col]) to a crisp high-contrast Bitmap
        /// with a 4-module white Quiet Zone using NearestNeighbor interpolation.
        /// </summary>
        public static Bitmap RenderToBitmap(bool[,] matrix, int targetSizePx, int quietZoneModules = 4)
        {
            if (matrix == null)
            {
                throw new ArgumentNullException(nameof(matrix));
            }
            int modules = matrix.GetLength(0);
            int totalModules = modules + quietZoneModules * 2;

            // Build exact 1px-per-module source bitmap, then scale cleanly with NearestNeighbor
            using (var raw = new Bitmap(totalModules, totalModules, PixelFormat.Format24bppRgb))
            {
                using (var gRaw = Graphics.FromImage(raw))
                {
                    gRaw.Clear(Color.White);
                }

                for (int r = 0; r < modules; r++)
                {
                    for (int c = 0; c < modules; c++)
                    {
                        if (matrix[r, c])
                        {
                            raw.SetPixel(c + quietZoneModules, r + quietZoneModules, Color.Black);
                        }
                    }
                }

                // Prefer integer module scale that fits targetSizePx for ultra-sharp edges
                int scale = Math.Max(1, targetSizePx / totalModules);
                int drawSize = totalModules * scale;
                int offset = (targetSizePx - drawSize) / 2;

                var output = new Bitmap(targetSizePx, targetSizePx, PixelFormat.Format24bppRgb);
                using (var g = Graphics.FromImage(output))
                {
                    g.Clear(Color.White);
                    g.InterpolationMode = InterpolationMode.NearestNeighbor;
                    g.PixelOffsetMode = PixelOffsetMode.Half;
                    g.SmoothingMode = SmoothingMode.None;
                    g.DrawImage(raw, new Rectangle(offset, offset, drawSize, drawSize));
                }
                return output;
            }
        }

        private void OnCopyClick(object sender, EventArgs e)
        {
            try
            {
                Clipboard.SetText(_pairingUrl);
                _copyButton.Text = "已复制！";
                _copyResetTimer.Stop();
                _copyResetTimer.Start();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    this,
                    "无法复制到剪贴板：" + ex.Message,
                    "复制失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private void OnCopyResetTick(object sender, EventArgs e)
        {
            _copyResetTimer.Stop();
            _copyButton.Text = "复制配对链接";
        }

        private void OnCloseClick(object sender, EventArgs e)
        {
            Close();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_copyResetTimer != null)
                {
                    _copyResetTimer.Stop();
                    _copyResetTimer.Dispose();
                }
                if (_qrBitmap != null)
                {
                    _qrBitmap.Dispose();
                    _qrBitmap = null;
                }
            }
            base.Dispose(disposing);
        }
    }
}
